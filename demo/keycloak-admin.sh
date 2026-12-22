# The Keycloak admin API of the running demo, for the scripts that add people and companies
# (demo-accounts.sh, demo-companies.sh). Sourced after demo-settings.sh by a script that sets
# REPO_ROOT and defines error(). Keep it compatible with the Bash 3.2 shipped by macOS.

IT_KUBECONFIG="$REPO_ROOT/it/target/k3s.yaml"
LOCAL_KUBECONFIG="$REPO_ROOT/target/k3s.yaml"
# The admin API is reached through Squid: the public edge does not publish it.
PROXY_URL="http://127.0.0.1:8888"

WORK_DIR=""
KC_BASE=""
COMPANY_NAMESPACE=""
COMPANY_HOST=""
COMPANY_TITLE=""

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
