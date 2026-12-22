#!/usr/bin/env bash

# Adds, lists and removes visitor companies in the running demo, so that everybody who tries it
# has a company of their own: one that starts without any purchases, can buy, and can sell its own
# sample data. ADR 0021 explains why a company is a realm of the buyer's Keycloak. Works on the
# laptop and for a public domain (demo/VM.md). Keep this compatible with Bash 3.2.

set -u
set -o pipefail
# everything this script writes is a password, a key, a token, or a request that carries one
umask 077

SCRIPT_DIR=$(CDPATH= cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
REPO_ROOT=$(CDPATH= cd "$SCRIPT_DIR/.." && pwd -P)
STATE_DIR="$SCRIPT_DIR/.state"
# One line per company, "<number> <password>", and the last number ever given out. It outlives the
# cluster, so a company comes back with the sign-in its visitor already has.
COMPANIES_FILE="$STATE_DIR/companies"

# shellcheck source=demo/demo-settings.sh
. "$SCRIPT_DIR/demo-settings.sh"
demo_load_settings || exit 2
# shellcheck source=demo/keycloak-admin.sh
. "$SCRIPT_DIR/keycloak-admin.sh"

# Every company is made from what Fancy Marketplace has, in the same Keycloak.
TEMPLATE_REALM="test-realm"
CREDENTIAL="marketplace-user-sd"
PROVIDER_DID="did:web:mp-operations.org"
# not "admin": that role manages the whole Marketplace
ROLES='["seller", "customer", "READER"]'
MAX_COMPANIES=50
# The names below are also in demo/browser-wallet/values.yaml (address and realm) and in
# demo/mockservice/server.js (data and rules). The host exists only inside the cluster.
DID_HOST="demo-companies.test"
DID_PREFIX="did:web:$DID_HOST:visitor-"
POLICY_PREFIX="https://$DID_HOST/policy/visitor-"

TIR_URL="https://til.127.0.0.1.nip.io/issuer"
TIL_URL="https://til-provider.127.0.0.1.nip.io/issuer"
PAP_URL="https://pap-provider.127.0.0.1.nip.io/policy"
ENTITIES_URL="https://scorpio-provider.127.0.0.1.nip.io/ngsi-ld/v1/entities"
TMF_URL="https://tm-forum-api.127.0.0.1.nip.io/tmf-api"

usage() {
  cat <<'EOF'
Usage: demo/demo-companies.sh <command> [options]

Commands:
  add [COUNT]   Create COUNT new visitor companies (default 1) and print their
                sign-ins. Each can buy in the Marketplace and sell its own
                sample data; none sees the orders of another.
  list [--passwords]
                Show the companies, and whether the running demo has them
  remove COMPANY...
                Remove companies, e.g. visitor-3, with their offers, their data
                and the access rules that concern them. A number is not used
                again.
  sync [--at-least COUNT]
                Bring the saved companies back into a new cluster or after a
                reset, and add new ones until there are COUNT. Their sign-ins
                stay the same. "demo/marketplace-demo.sh ... --reset" and
                "demo/vm-demo.sh up" do this themselves.
  help          Show this help

The sign-ins are kept in demo/.state/companies.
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

is_number() {
  printf '%s\n' "$1" | grep -Eq '^[1-9][0-9]{0,3}$'
}

# ---- the saved companies

saved_numbers() {
  [ -f "$COMPANIES_FILE" ] || return 0
  awk '/^[1-9][0-9]* / { print $1 }' "$COMPANIES_FILE" | sort -n
}

saved_count() {
  saved_numbers | grep -c . || true
}

saved_password() {
  awk -v number="$1" '$1 == number { print $2; exit }' "$COMPANIES_FILE" 2>/dev/null
}

last_number() {
  { awk -F= '/^last=[0-9]+$/ { print $2 }' "$COMPANIES_FILE" 2>/dev/null; saved_numbers; echo 0; } | sort -n | tail -n 1
}

# write_companies LAST [WITHOUT-NUMBER [NUMBER PASSWORD]] replaces the file in one step.
write_companies() {
  mkdir -p "$STATE_DIR" || return 1
  {
    printf '# Visitor companies and their passwords, written by demo/demo-companies.sh\n'
    printf 'last=%s\n' "$1"
    if [ -f "$COMPANIES_FILE" ]; then
      awk -v without="${2:-}" '/^[1-9][0-9]* / && $1 != without' "$COMPANIES_FILE"
    fi
    if [ "$#" -ge 4 ]; then
      printf '%s %s\n' "$3" "$4"
    fi
  } >"$COMPANIES_FILE.new" && mv "$COMPANIES_FILE.new" "$COMPANIES_FILE"
}

# ---- the services a company is known to; all of them are reached through Squid

kube() {
  kubectl --kubeconfig "$kubeconfig" --request-timeout=30s "$@"
}

# service METHOD URL [BODY-FILE] prints the HTTP status and keeps the answer in $WORK_DIR/reply.
service() {
  service_method=$1
  service_url=$2
  set -- --silent --insecure --noproxy '' --proxy "$PROXY_URL" --connect-timeout 5 --max-time 30 \
    --request "$service_method" --output "$WORK_DIR/reply" --write-out '%{http_code}' ${3:+--data-binary "@$3"}
  if [ "$service_method" != GET ] && [ "$service_method" != DELETE ]; then
    set -- "$@" --header 'Content-Type: application/json'
  fi
  : >"$WORK_DIR/reply"
  curl "$@" "$service_url" 2>/dev/null || true
}

# expect WHAT STATUS ALLOWED... reports a status that is not among the allowed ones.
expect() {
  expect_what=$1
  expect_status=$2
  shift 2
  for allowed in "$@"; do
    if [ "$expect_status" = "$allowed" ]; then
      return 0
    fi
  done
  error "$expect_what: HTTP ${expect_status:-none}"
  return 1
}

open_keycloak() {
  COMPANY_NAMESPACE=consumer
  COMPANY_HOST=$DEMO_KEYCLOAK_CONSUMER_HOST
  COMPANY_TITLE="Fancy Marketplace"
  KC_BASE="https://$COMPANY_HOST/admin/realms"
  kc_login
}

# ---- a company

# The parts of Fancy Marketplace's realm that a company gets a copy of. Its secrets and its
# revocation list stay behind.
read_template() {
  if ! kc GET "/$TEMPLATE_REALM/client-scopes" |
    jq -e --arg name "$CREDENTIAL" '.[] | select(.name == $name) | del(.id)
      | .protocolMappers |= map(select(.protocolMapper | contains("status-list") | not) | del(.id))' >"$WORK_DIR/scope" ||
    ! kc GET "/$TEMPLATE_REALM/clients?clientId=browser-wallet" |
    jq -e '.[0] | del(.id, .secret)' >"$WORK_DIR/wallet-client" ||
    ! kc GET "/$TEMPLATE_REALM/clients?clientId=$(uri_encode "$PROVIDER_DID")" |
    jq -e '.[0] | del(.id, .secret) | .defaultClientScopes = [] | .optionalClientScopes = []' >"$WORK_DIR/provider-client"; then
    error "Could not read the setup of Fancy Marketplace, which the companies are made from."
    return 1
  fi
}

# Keycloak signs credentials only with a certified key, so the cluster's certificate manager issues
# one per company. The key must outlive a renewal: it is the company's identity.
request_identities() {
  for number in "$@"; do
    cat <<EOF
---
apiVersion: cert-manager.io/v1
kind: Certificate
metadata:
  name: visitor-$number-identity
  namespace: consumer
spec:
  secretName: visitor-$number-identity
  commonName: visitor-$number.$DID_HOST
  dnsNames: [visitor-$number.$DID_HOST]
  duration: 8760h
  privateKey: {algorithm: ECDSA, size: 256, encoding: PKCS8, rotationPolicy: Never}
  issuerRef: {name: selfsigned-issuer, kind: ClusterIssuer}
EOF
  done >"$WORK_DIR/identities.yaml"
  if ! kube apply -f "$WORK_DIR/identities.yaml" >/dev/null; then
    error "Could not request the companies' keys from the cluster."
    return 1
  fi
}

# Puts the company's key into $WORK_DIR as the bare base64 that Keycloak's key component takes.
fetch_identity() {
  if ! kube -n consumer wait --for=condition=Ready "certificate/visitor-$1-identity" --timeout=60s >/dev/null 2>&1 ||
    ! kube -n consumer get secret "visitor-$1-identity" -o json >"$WORK_DIR/identity" 2>/dev/null; then
    error "The cluster did not issue a key for visitor-$1."
    return 1
  fi
  jq -r '.data["tls.key"] | @base64d' "$WORK_DIR/identity" >"$WORK_DIR/key.pem" &&
    jq -r '.data["tls.crt"] | @base64d' "$WORK_DIR/identity" >"$WORK_DIR/chain.pem" &&
    sed '/-----/d' "$WORK_DIR/key.pem" | tr -d '\n' >"$WORK_DIR/key" &&
    openssl pkey -in "$WORK_DIR/key.pem" -pubout 2>/dev/null | sed '/-----/d' | tr -d '\n' >"$WORK_DIR/public-key" &&
    awk '/BEGIN CERTIFICATE/ { n++ } n == 1 && !/-----/' "$WORK_DIR/chain.pem" | tr -d '\n' >"$WORK_DIR/certificate" &&
    [ -s "$WORK_DIR/key" ] && [ -s "$WORK_DIR/public-key" ] && [ -s "$WORK_DIR/certificate" ]
}

# build_realm NUMBER PASSWORD does the steps of create_realm; any of them may fail.
build_realm() {
  realm="visitor-$1"
  did="$DID_PREFIX$1"
  email="tester@$realm.test"

  # Without the explicit "false", the revocation plugin contacts a public server for a new realm.
  jq -n --arg realm "$realm" --arg name "Visitor company $1" --arg did "$did" --arg url "https://$COMPANY_HOST" '{
    realm: $realm, displayName: $name, enabled: true, sslRequired: "external", bruteForceProtected: true,
    verifiableCredentialsEnabled: true,
    attributes: {frontendUrl: $url, issuerDid: $did, "status-list-enabled": "false"}
  }' >"$WORK_DIR/body" || return 1
  kc POST "" "$WORK_DIR/body" >/dev/null || return 1

  realm_id=$(kc GET "/$realm" | jq -er .id) || return 1
  jq -n --arg parent "$realm_id" --rawfile key "$WORK_DIR/key" --rawfile public "$WORK_DIR/public-key" \
    --rawfile certificate "$WORK_DIR/certificate" '{
      name: "signing-key", providerId: "ecdsa-generated", providerType: "org.keycloak.keys.KeyProvider", parentId: $parent,
      config: {
        priority: ["100"], enabled: ["true"], active: ["true"], ecdsaEllipticCurveKey: ["P-256"], ecGenerateCertificate: ["true"],
        ecdsaPrivateKey: [$key], ecdsaPublicKey: [$public], certificate: [$certificate]
      }
    }' >"$WORK_DIR/body" || return 1
  kc POST "/$realm/components" "$WORK_DIR/body" >/dev/null || return 1
  rm -f "$WORK_DIR/body"
  # Given a key it does not like, Keycloak quietly makes one of its own.
  key_id=$(kc GET "/$realm/keys" | jq -er --rawfile public "$WORK_DIR/public-key" \
    '.active.ES256 as $id | .keys[] | select(.kid == $id and .publicKey == $public) | .kid') || return 1

  jq --arg did "$did" --arg key "$key_id" \
    '.attributes += {"vc.issuer_did": $did, "vc.signing_key_id": $key}' "$WORK_DIR/scope" >"$WORK_DIR/body" || return 1
  kc POST "/$realm/client-scopes" "$WORK_DIR/body" >/dev/null || return 1
  kc POST "/$realm/clients" "$WORK_DIR/wallet-client" >/dev/null || return 1
  kc POST "/$realm/clients" "$WORK_DIR/provider-client" >/dev/null || return 1

  client_id=$(kc GET "/$realm/clients?clientId=$(uri_encode "$PROVIDER_DID")" | jq -er '.[0].id') || return 1
  for role in $(printf '%s' "$ROLES" | jq -r '.[]'); do
    jq -n --arg name "$role" '{name: $name}' >"$WORK_DIR/body" || return 1
    kc POST "/$realm/clients/$client_id/roles" "$WORK_DIR/body" >/dev/null || return 1
  done

  # the password reaches jq through its environment, which a process list does not show
  ACCOUNT_PASSWORD=$2 jq -n --arg email "$email" --arg number "$1" '{
    username: $email, email: $email, firstName: "Tester", lastName: "Company \($number)", enabled: true, emailVerified: true,
    credentials: [{type: "password", value: env.ACCOUNT_PASSWORD, temporary: false}]
  }' >"$WORK_DIR/body" || return 1
  kc POST "/$realm/users" "$WORK_DIR/body" >/dev/null || return 1
  rm -f "$WORK_DIR/body"
  user_id=$(kc GET "/$realm/users?exact=true&username=$(uri_encode "$email")" | jq -er '.[0].id') || return 1
  kc GET "/$realm/clients/$client_id/roles" | jq -e --argjson roles "$ROLES" 'map(select(.name | IN($roles[])))' >"$WORK_DIR/body" || return 1
  kc POST "/$realm/users/$user_id/role-mappings/clients/$client_id" "$WORK_DIR/body" >/dev/null || return 1
  jq -n --arg scope "$CREDENTIAL" '{credentialScopeName: $scope}' >"$WORK_DIR/body" || return 1
  kc POST "/$realm/users/$user_id/vc/credentials" "$WORK_DIR/body" >/dev/null || return 1

  # What the verifier reads. It also shows whether this cluster has the service that publishes it.
  if [ "$(service GET "https://$DID_HOST/$realm/did.json")" != 200 ] ||
    ! jq -e --arg id "$did#$key_id" 'any(.verificationMethod[]; .id == $id)' "$WORK_DIR/reply" >/dev/null 2>&1; then
    error "The identity of $realm is not published. Was this cluster created before demo/company-dids was added?"
    return 1
  fi
}

create_realm() {
  fetch_identity "$1" || return 1
  if build_realm "$1" "$2"; then
    rm -f "$WORK_DIR/key" "$WORK_DIR/key.pem" "$WORK_DIR/identity" "$WORK_DIR/body"
    return 0
  fi
  # half a company signs in and then fails somewhere else, which nobody can tell apart
  kc DELETE "/visitor-$1" >/dev/null 2>&1 || true
  error "Could not set up the login of visitor-$1; it was removed again."
  return 1
}

# The trust anchor knows who takes part, the provider whose credentials it accepts for what.
register_trust() {
  jq -n --arg did "$DID_PREFIX$1" '{did: $did, credentials: []}' >"$WORK_DIR/body" &&
    expect "Trust anchor, visitor-$1" "$(service POST "$TIR_URL" "$WORK_DIR/body")" 201 409 || return 1
  jq -n --arg did "$DID_PREFIX$1" '{did: $did, credentials: [{credentialsType: "LegalPersonCredential", claims: []}]}' >"$WORK_DIR/body" &&
    expect "Trusted issuers of the provider, visitor-$1" "$(service POST "$TIL_URL" "$WORK_DIR/body")" 201 409
}

# The company's own data, and the rule that lets the company itself read it.
publish_data() {
  entity="urn:ngsi-ld:Visitor$1Report:sample"
  if [ "$(service GET "$ENTITIES_URL/$entity")" != 200 ]; then
    jq -n --arg id "$entity" --arg type "Visitor$1Report" --arg number "$1" '
      def property($value): {type: "Property", value: $value};
      {
        id: $id, type: $type, name: property("Sample report of visitor company \($number)"), topic: property("Water consumption"),
        period: property("2026-11"), value: property("\(100 + 7 * ($number | tonumber))"), unit: property("m³")
      }' >"$WORK_DIR/body" &&
      expect "Sample data, visitor-$1" "$(service POST "$ENTITIES_URL" "$WORK_DIR/body")" 201 || return 1
  fi
  # The PAP documents that it overwrites a policy, but answers a second attempt with HTTP 500.
  if [ "$(service GET "$PAP_URL/visitor_$1_own_data")" = 200 ]; then
    return 0
  fi
  jq -n --arg uid "$POLICY_PREFIX$1-own-data" --arg did "$DID_PREFIX$1" --arg type "Visitor$1Report" '{
    "@context": {odrl: "http://www.w3.org/ns/odrl/2/"}, "@id": $uid, "odrl:uid": $uid, "@type": "odrl:Policy",
    "odrl:permission": {
      "odrl:assigner": $did,
      "odrl:target": {
        "@type": "odrl:AssetCollection", "odrl:source": "urn:asset",
        "odrl:refinement": [{"@type": "odrl:Constraint", "odrl:leftOperand": "ngsi-ld:entityType", "odrl:operator": "odrl:eq", "odrl:rightOperand": $type}]
      },
      "odrl:assignee": {
        "@type": "odrl:PartyCollection", "odrl:source": "urn:user",
        "odrl:refinement": {"@type": "odrl:Constraint", "odrl:leftOperand": "vc:currentParty", "odrl:operator": "odrl:eq", "odrl:rightOperand": $did}
      },
      "odrl:action": "odrl:read"
    }
  }' >"$WORK_DIR/body" &&
    expect "Access rule for its own data, visitor-$1" "$(service PUT "$PAP_URL/visitor_$1_own_data" "$WORK_DIR/body")" 200 201
}

realm_exists() {
  [ "$(kc_status GET "/visitor-$1")" = 200 ]
}

# ensure_companies NUMBER... gives the running demo whatever it lacks of these saved companies.
ensure_companies() {
  open_keycloak || return 1
  missing=""
  for number in "$@"; do
    if ! realm_exists "$number"; then
      missing="$missing $number"
    fi
  done
  if [ -n "$missing" ]; then
    read_template || return 1
    # shellcheck disable=SC2086 # one argument per company
    request_identities $missing || return 1
  fi
  for number in "$@"; do
    case " $missing " in
      *" $number "*)
        # the admin token lives for a minute, less than a large pool takes
        open_keycloak && create_realm "$number" "$(saved_password "$number")" || return 1
        ;;
    esac
    register_trust "$number" && publish_data "$number" || return 1
    ok "visitor-$number is ready"
  done
}

print_sign_ins() {
  printf '\n  %-14s %-28s %s\n' "Company" "Sign in as" "Password"
  for number in "$@"; do
    printf '  %-14s %-28s %s\n' "visitor-$number" "tester@visitor-$number.test" "$(saved_password "$number")"
  done
  cat <<EOF

  Marketplace   https://$DEMO_MARKETPLACE_HOST/
  Their data    https://$DEMO_PORTAL_HOST/data/<number>
  How to sell   https://$DEMO_PORTAL_HOST/data/<number>/sell

Keep the passwords to the people they are for. "list --passwords" shows them again.
EOF
}

add_companies() {
  if [ $(($(saved_count) + $1)) -gt "$MAX_COMPANIES" ]; then
    error "The demo holds at most $MAX_COMPANIES visitor companies; there are $(saved_count). Remove some first."
    return 1
  fi
  # checked before a number is spent
  open_keycloak || return 1
  added=""
  count=$1
  while [ "$count" -gt 0 ]; do
    number=$(($(last_number) + 1))
    if realm_exists "$number"; then
      # made by a checkout whose saved companies are gone; nobody knows its password
      warn "visitor-$number exists in the demo but is not saved here; skipping that number."
      write_companies "$number" || return 1
      continue
    fi
    password=$(openssl rand -hex 8) && write_companies "$number" "" "$number" "$password" || {
      error "Could not write $COMPANIES_FILE."
      return 1
    }
    added="$added $number"
    count=$((count - 1))
  done
  # shellcheck disable=SC2086 # one argument per company
  if ! ensure_companies $added; then
    error "Not every company is ready. Run 'demo/demo-companies.sh sync' to finish, or remove it."
    return 1
  fi
  # shellcheck disable=SC2086
  print_sign_ins $added
}

require_company_tools() {
  require_tools || return 1
  if ! command -v openssl >/dev/null 2>&1; then
    error "openssl is required."
    return 1
  fi
}

cmd_add() {
  if [ "$#" -gt 1 ] || ! is_number "${1:-1}"; then
    error "Usage: demo/demo-companies.sh add [COUNT]"
    return 2
  fi
  require_company_tools || return 1
  add_companies "${1:-1}"
}

cmd_sync() {
  at_least=0
  if [ "$#" -eq 2 ] && [ "$1" = --at-least ] && { [ "$2" = 0 ] || is_number "$2"; }; then
    at_least=$2
  elif [ "$#" -ne 0 ]; then
    error "Usage: demo/demo-companies.sh sync [--at-least COUNT]"
    return 2
  fi
  numbers=$(saved_numbers | tr '\n' ' ')
  if [ -z "$numbers" ] && [ "$at_least" -eq 0 ]; then
    info "No visitor companies are saved."
    return 0
  fi
  require_company_tools || return 1
  if [ -n "$numbers" ]; then
    # shellcheck disable=SC2086 # one argument per company
    ensure_companies $numbers || return 1
  fi
  lacking=$((at_least - $(saved_count)))
  if [ "$lacking" -gt 0 ]; then
    add_companies "$lacking"
  fi
}

cmd_list() {
  passwords=false
  if [ "${1:-}" = --passwords ] && [ "$#" -eq 1 ]; then
    passwords=true
  elif [ "$#" -ne 0 ]; then
    error "Usage: demo/demo-companies.sh list [--passwords]"
    return 2
  fi
  numbers=$(saved_numbers)
  if [ -z "$numbers" ]; then
    info "No visitor companies. Add some: demo/demo-companies.sh add 5"
    return 0
  fi
  require_tools || return 1
  running=true
  if ! open_keycloak 2>/dev/null; then
    running=false
    warn "The demo is not reachable; showing what is saved."
  fi
  for number in $numbers; do
    state="saved"
    if [ "$running" = true ]; then
      if realm_exists "$number"; then state="in the demo"; else state="missing, run sync"; fi
    fi
    shown=""
    if [ "$passwords" = true ]; then shown=$(saved_password "$number"); fi
    printf '  %-14s %-28s %-18s %s\n' "visitor-$number" "tester@visitor-$number.test" "$state" "$shown"
  done
}

# Prints the IDs in the reply that a jq filter selects.
reply_ids() {
  jq -r "$@" "$WORK_DIR/reply" 2>/dev/null || true
}

delete_all() {
  delete_url=$1
  while IFS= read -r id; do
    [ -z "$id" ] || expect "Deleting $id" "$(service DELETE "$delete_url/$id")" 200 204 404 || return 1
  done
}

# Everything the company put up for sale. Its orders stay: they are the other side's history too.
remove_offers() {
  catalogue="$TMF_URL/productCatalogManagement/v4"
  expect "Marketplace companies" "$(service GET "$TMF_URL/party/v4/organization?limit=1000")" 200 || return 1
  party=$(reply_ids --arg did "$DID_PREFIX$1" 'first(.[] | select(any(.externalReference[]?; .name == $did)) | .id)')
  [ -n "$party" ] || return 0
  owned='.[] | select(any(.relatedParty[]?; .id == $party)) | .id'
  expect "Marketplace products" "$(service GET "$catalogue/productSpecification?limit=1000")" 200 || return 1
  reply_ids --arg party "$party" "$owned" >"$WORK_DIR/specifications"
  expect "Marketplace offers" "$(service GET "$catalogue/productOffering?limit=1000")" 200 || return 1
  reply_ids --rawfile products "$WORK_DIR/specifications" \
    '($products | split("\n")) as $mine | .[] | select(.productSpecification.id | IN($mine[])) | .id' >"$WORK_DIR/offers"
  delete_all "$catalogue/productOffering" <"$WORK_DIR/offers" || return 1
  delete_all "$catalogue/productSpecification" <"$WORK_DIR/specifications" || return 1
  for kind in catalog category; do
    expect "Marketplace, $kind" "$(service GET "$catalogue/$kind?limit=1000")" 200 || return 1
    reply_ids --arg party "$party" "$owned" >"$WORK_DIR/owned"
    delete_all "$catalogue/$kind" <"$WORK_DIR/owned" || return 1
  done
}

# Rules on its data, and rules on other data that name it as the buyer.
remove_rules() {
  expect "Access rules" "$(service GET "$PAP_URL?pageSize=1000")" 200 404 || return 1
  reply_ids --arg did "\"$DID_PREFIX$1\"" --arg type "\"Visitor$1Report\"" \
    '.[]? | select((.odrl | tostring) as $rule | ($rule | contains($did)) or ($rule | contains($type))) | .id' >"$WORK_DIR/rules"
  delete_all "$PAP_URL" <"$WORK_DIR/rules"
}

remove_company() {
  open_keycloak || return 1
  # the login goes first: nobody can act for the company while the rest is taken apart
  expect "Login of visitor-$1" "$(kc_status DELETE "/visitor-$1")" 204 404 &&
    remove_rules "$1" && remove_offers "$1" &&
    expect "Trusted issuers of the provider" "$(service DELETE "$TIL_URL/$DID_PREFIX$1")" 200 204 404 &&
    expect "Trust anchor" "$(service DELETE "$TIR_URL/$DID_PREFIX$1")" 200 204 404 &&
    expect "Sample data" "$(service DELETE "$ENTITIES_URL/urn:ngsi-ld:Visitor$1Report:sample")" 200 204 404 &&
    kube -n consumer delete certificate,secret "visitor-$1-identity" --ignore-not-found >/dev/null &&
    write_companies "$(last_number)" "$1"
}

cmd_remove() {
  if [ "$#" -eq 0 ]; then
    error "Usage: demo/demo-companies.sh remove COMPANY..."
    return 2
  fi
  for company in "$@"; do
    if ! is_number "${company#visitor-}" || [ -z "$(saved_password "${company#visitor-}")" ]; then
      error "$company is not a saved visitor company, see demo/demo-companies.sh list."
      return 2
    fi
  done
  require_company_tools || return 1
  for company in "$@"; do
    if ! remove_company "${company#visitor-}"; then
      error "$company was not removed completely; run the command again."
      return 1
    fi
    ok "visitor-${company#visitor-} is gone. A session that is already open lasts until it expires."
  done
}

command_name=${1:-help}
if [ "$#" -gt 0 ]; then
  shift
fi

case "$command_name" in
  add) cmd_add "$@" ;;
  list) cmd_list "$@" ;;
  remove) cmd_remove "$@" ;;
  sync) cmd_sync "$@" ;;
  help|-h|--help) usage ;;
  *)
    error "Unknown command: $command_name"
    usage >&2
    exit 2
    ;;
esac
