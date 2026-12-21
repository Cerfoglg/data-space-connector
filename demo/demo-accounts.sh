#!/usr/bin/env bash

# Adds, lists and removes the people who can sign in to the running demo. A new account is made
# the way the company's stock "employee" is: same roles, groups and verifiable credentials, so it
# works wherever that one does. Nobody can register an account themselves. Works on the laptop and
# for a public domain (demo/VM.md). Keep this compatible with Bash 3.2.

set -u
set -o pipefail
# everything this script writes is a password, a token, or a request that carries one
umask 077

SCRIPT_DIR=$(CDPATH= cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
REPO_ROOT=$(CDPATH= cd "$SCRIPT_DIR/.." && pwd -P)
IT_KUBECONFIG="$REPO_ROOT/it/target/k3s.yaml"
LOCAL_KUBECONFIG="$REPO_ROOT/target/k3s.yaml"
# The admin API is reached through Squid: the public edge does not publish it.
PROXY_URL="http://127.0.0.1:8888"
REALM="test-realm"
TEMPLATE_USER="employee"

# shellcheck source=demo/demo-settings.sh
. "$SCRIPT_DIR/demo-settings.sh"
demo_load_settings || exit 2

WORK_DIR=""
KC_BASE=""
COMPANY_NAMESPACE=""
COMPANY_HOST=""
COMPANY_TITLE=""

usage() {
  cat <<'EOF'
Usage: demo/demo-accounts.sh <command> [options]

Commands:
  add EMAIL [--first NAME] [--last NAME] [--password PASSWORD]
                Create an account. The address decides the company:
                  ...@consumer.org  buys, at Fancy Marketplace
                  ...@provider.org  sells, at M&P Operations
                It gets the roles, groups and verifiable credentials of that
                company's "employee". Without --password one is generated and
                printed once.
  list          Show the accounts of both companies
  remove EMAIL  Delete an account that "add" created
  help          Show this help

People of one company share what any of them bought, see demo/README.md.
EOF
}

info() {
  printf '[info] %s\n' "$*"
}

ok() {
  printf '[ ok ] %s\n' "$*"
}

warn() {
  printf '[warn] %s\n' "$*" >&2
}

error() {
  printf '[error] %s\n' "$*" >&2
}

cleanup() {
  if [ -n "$WORK_DIR" ]; then
    rm -rf "$WORK_DIR"
  fi
}
trap cleanup EXIT

require_tools() {
  for command_name in curl jq kubectl; do
    if ! command -v "$command_name" >/dev/null 2>&1; then
      error "$command_name is required."
      return 1
    fi
  done
  if [ -z "$WORK_DIR" ]; then
    WORK_DIR=$(mktemp -d 2>/dev/null) || {
      error "Could not create a temporary directory."
      return 1
    }
  fi
}

find_kubeconfig() {
  if [ -s "$IT_KUBECONFIG" ]; then
    printf '%s\n' "$IT_KUBECONFIG"
  elif [ -s "$LOCAL_KUBECONFIG" ]; then
    printf '%s\n' "$LOCAL_KUBECONFIG"
  else
    return 1
  fi
}

# The companies are the ones the browser wallet knows by email domain, see config.issuers in
# demo/browser-wallet/values.yaml.
select_company() {
  case "$1" in
    consumer.org)
      COMPANY_NAMESPACE=consumer
      COMPANY_HOST=$DEMO_KEYCLOAK_CONSUMER_HOST
      COMPANY_TITLE="Fancy Marketplace"
      ;;
    provider.org)
      COMPANY_NAMESPACE=provider
      COMPANY_HOST=$DEMO_KEYCLOAK_PROVIDER_HOST
      COMPANY_TITLE="M&P Operations"
      ;;
    *)
      return 1
      ;;
  esac
  KC_BASE="https://$COMPANY_HOST/admin/realms/$REALM"
}

check_email() {
  if ! printf '%s\n' "$1" | grep -Eq '^[a-z0-9][a-z0-9._+-]*@(consumer|provider)\.org$'; then
    error "Not an address of one of the demo's companies: $1"
    error "Use lower case and end it in @consumer.org (buyer) or @provider.org (seller)."
    return 2
  fi
  select_company "${1#*@}"
}

# Signs in to the selected company's admin API. The token is kept in a file that curl reads, so
# neither it nor the admin password shows up in a process list.
kc_login() {
  kubeconfig=$(find_kubeconfig 2>/dev/null || true)
  if [ -z "$kubeconfig" ]; then
    error "No demo kubeconfig found; start the demo first (demo/local-demo.sh status)."
    return 1
  fi
  if ! kubectl --kubeconfig "$kubeconfig" --request-timeout=20s -n "$COMPANY_NAMESPACE" \
    get secret issuance-secret -o go-template='{{index .data "keycloak-admin" | base64decode}}' \
    >"$WORK_DIR/admin" 2>/dev/null || [ ! -s "$WORK_DIR/admin" ]; then
    error "Could not read the Keycloak admin password of $COMPANY_TITLE from the cluster."
    return 1
  fi
  token=$(curl --silent --insecure --noproxy '' --proxy "$PROXY_URL" --connect-timeout 5 --max-time 30 \
    --data grant_type=password --data client_id=admin-cli --data username=keycloak-admin \
    --data-urlencode "password@$WORK_DIR/admin" \
    "https://$COMPANY_HOST/realms/master/protocol/openid-connect/token" 2>/dev/null |
    jq -r '.access_token // empty' 2>/dev/null || true)
  rm -f "$WORK_DIR/admin"
  if [ -z "$token" ]; then
    error "Could not sign in to the Keycloak of $COMPANY_TITLE through Squid at $PROXY_URL; is the demo running?"
    return 1
  fi
  printf 'Authorization: Bearer %s\n' "$token" >"$WORK_DIR/auth"
  token=""
}

kc_request() {
  kc_method=$1
  kc_path=$2
  kc_body=$3
  shift 3
  set -- "$@" --silent --insecure --noproxy '' --proxy "$PROXY_URL" \
    --connect-timeout 5 --max-time 30 --request "$kc_method" --header "@$WORK_DIR/auth"
  if [ -n "$kc_body" ]; then
    set -- "$@" --header 'Content-Type: application/json' --data-binary "@$kc_body"
  fi
  curl "$@" "$KC_BASE$kc_path"
}

# kc METHOD PATH [BODY-FILE] prints the answer and fails on an HTTP error.
kc() {
  kc_request "$1" "$2" "${3:-}" --show-error --fail
}

# The same, for a request whose refusal is worth reading: prints the HTTP status and keeps the
# answer in $WORK_DIR/answer.
kc_status() {
  kc_request "$1" "$2" "${3:-}" --output "$WORK_DIR/answer" --write-out '%{http_code}' 2>/dev/null || true
}

uri_encode() {
  jq -rn --arg value "$1" '$value | @uri'
}

# Prints the ID of the user with exactly this username, or nothing.
user_id_by_username() {
  kc GET "/users?exact=true&username=$(uri_encode "$1")" 2>/dev/null | jq -r '.[0].id // empty' 2>/dev/null || true
}

# Gives the new account what the template has. Client roles go client by client, the API takes
# them no other way.
copy_access() {
  template_id=$1
  user_id=$2

  kc GET "/users/$template_id/role-mappings" >"$WORK_DIR/roles" || return 1
  jq -c '.realmMappings // []' "$WORK_DIR/roles" >"$WORK_DIR/body" || return 1
  if [ "$(jq 'length' "$WORK_DIR/body")" -gt 0 ]; then
    kc POST "/users/$user_id/role-mappings/realm" "$WORK_DIR/body" >/dev/null || return 1
  fi
  jq -r '(.clientMappings // {})[] | .id' "$WORK_DIR/roles" >"$WORK_DIR/clients" || return 1
  while IFS= read -r client_id; do
    jq -c --arg id "$client_id" '[.clientMappings[] | select(.id == $id) | .mappings[]]' \
      "$WORK_DIR/roles" >"$WORK_DIR/body" || return 1
    kc POST "/users/$user_id/role-mappings/clients/$client_id" "$WORK_DIR/body" >/dev/null || return 1
  done <"$WORK_DIR/clients"

  # Without an entry here the password works, but no wallet gets a credential for the account.
  kc GET "/users/$template_id/vc/credentials" >"$WORK_DIR/credentials" || return 1
  jq -r '.[].credentialScopeName' "$WORK_DIR/credentials" >"$WORK_DIR/scopes" || return 1
  while IFS= read -r scope; do
    jq -n --arg scope "$scope" '{credentialScopeName: $scope}' >"$WORK_DIR/body" || return 1
    kc POST "/users/$user_id/vc/credentials" "$WORK_DIR/body" >/dev/null || return 1
  done <"$WORK_DIR/scopes"
}

cmd_add() {
  email=""
  first=""
  last=""
  password=""
  generated=false
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --first)
        first=${2:-}
        shift 2 || { error "--first needs a value"; return 2; }
        ;;
      --last)
        last=${2:-}
        shift 2 || { error "--last needs a value"; return 2; }
        ;;
      --password)
        password=${2:-}
        shift 2 || { error "--password needs a value"; return 2; }
        ;;
      -*)
        error "Unknown option: $1"
        return 2
        ;;
      *)
        if [ -n "$email" ]; then
          error "Usage: demo/demo-accounts.sh add EMAIL [--first NAME] [--last NAME] [--password PASSWORD]"
          return 2
        fi
        email=$1
        shift
        ;;
    esac
  done
  if [ -z "$email" ]; then
    error "Usage: demo/demo-accounts.sh add EMAIL [--first NAME] [--last NAME] [--password PASSWORD]"
    return 2
  fi
  check_email "$email" || return 2
  if [ "$DEMO_PUBLIC" = true ] && [ "$password" = "$DEMO_LAPTOP_PASSWORD" ]; then
    error "That is the laptop demo's well-known password; this demo is reachable from the internet."
    return 2
  fi
  require_tools || return 1
  if [ -z "$password" ]; then
    if ! command -v openssl >/dev/null 2>&1; then
      error "openssl is required to generate a password; or pass one with --password."
      return 1
    fi
    password=$(openssl rand -hex 8)
    generated=true
  fi
  # the credential carries both names, so neither may be empty
  if [ -z "$first" ]; then
    first=${email%%@*}
  fi
  if [ -z "$last" ]; then
    last=Guest
  fi

  kc_login || return 1
  template_id=$(user_id_by_username "$TEMPLATE_USER")
  if [ -z "$template_id" ]; then
    error "$COMPANY_TITLE has no account \"$TEMPLATE_USER\" to copy the access from."
    return 1
  fi
  if [ -n "$(user_id_by_username "$email")" ] ||
    [ "$(kc GET "/users?exact=true&email=$(uri_encode "$email")" 2>/dev/null | jq 'length' 2>/dev/null || true)" != 0 ]; then
    error "$email already has an account at $COMPANY_TITLE. Remove it first to make it anew."
    return 1
  fi

  if ! kc GET "/users/$template_id/groups" >"$WORK_DIR/groups"; then
    error "Could not read the groups of \"$TEMPLATE_USER\"."
    return 1
  fi
  # the password reaches jq through its environment, which a process list does not show
  if ! ACCOUNT_PASSWORD=$password jq -n --arg email "$email" --arg first "$first" --arg last "$last" \
    --slurpfile groups "$WORK_DIR/groups" '{
      username: $email, email: $email, firstName: $first, lastName: $last,
      enabled: true, emailVerified: true,
      groups: [$groups[0][].path],
      credentials: [{type: "password", value: env.ACCOUNT_PASSWORD, temporary: false}]
    }' >"$WORK_DIR/body"; then
    error "Could not put the account together."
    return 1
  fi
  status=$(kc_status POST /users "$WORK_DIR/body")
  if [ "$status" != 201 ]; then
    reason=$(jq -r '[.field, .errorMessage] | map(select(. != null)) | join(": ")' "$WORK_DIR/answer" 2>/dev/null || true)
    error "Keycloak did not create $email (HTTP ${status:-none})${reason:+: $reason}"
    return 1
  fi
  user_id=$(user_id_by_username "$email")
  if [ -z "$user_id" ]; then
    error "Keycloak created $email but does not find it."
    return 1
  fi
  if ! copy_access "$template_id" "$user_id"; then
    # half an account signs in and then fails somewhere else, which nobody can tell apart
    kc DELETE "/users/$user_id" >/dev/null 2>&1 || true
    error "Could not give $email the access of \"$TEMPLATE_USER\"; the account was removed again."
    return 1
  fi

  credentials=$(jq 'length' "$WORK_DIR/credentials")
  if [ "$credentials" -eq 0 ]; then
    warn "\"$TEMPLATE_USER\" has no verifiable credentials, so $email has none: the password works, a wallet gets nothing."
  fi
  ok "$email can sign in at $COMPANY_TITLE, with the roles and $credentials credential(s) of \"$TEMPLATE_USER\"."
  if [ "$generated" = true ]; then
    printf 'Password, shown this once: %s\n' "$password"
  fi
}

cmd_list() {
  if [ "$#" -ne 0 ]; then
    error "Usage: demo/demo-accounts.sh list"
    return 2
  fi
  require_tools || return 1
  for domain in consumer.org provider.org; do
    select_company "$domain"
    kc_login || return 1
    printf '\n%s (%s)\n' "$COMPANY_TITLE" "$domain"
    if ! kc GET '/users?max=1000' | jq -r 'sort_by(.username)[] |
      "  \(.email // "-")\t\(.firstName // "") \(.lastName // "")\(if .enabled then "" else "\t(disabled)" end)"'; then
      error "Could not list the accounts of $COMPANY_TITLE."
      return 1
    fi
  done
}

cmd_remove() {
  if [ "$#" -ne 1 ]; then
    error "Usage: demo/demo-accounts.sh remove EMAIL"
    return 2
  fi
  check_email "$1" || return 2
  require_tools || return 1
  kc_login || return 1
  # "add" names an account by its address; the stock ones, which the tests need, have short names
  user_id=$(user_id_by_username "$1")
  if [ -z "$user_id" ]; then
    error "$COMPANY_TITLE has no account that \"add\" created for $1."
    return 1
  fi
  if ! kc DELETE "/users/$user_id" >/dev/null; then
    error "Keycloak did not remove $1."
    return 1
  fi
  ok "$1 can no longer sign in at $COMPANY_TITLE. A session that is already open lasts until it expires."
}

command_name=${1:-help}
if [ "$#" -gt 0 ]; then
  shift
fi

case "$command_name" in
  add) cmd_add "$@" ;;
  list) cmd_list "$@" ;;
  remove) cmd_remove "$@" ;;
  help|-h|--help) usage ;;
  *)
    error "Unknown command: $command_name"
    usage >&2
    exit 2
    ;;
esac
