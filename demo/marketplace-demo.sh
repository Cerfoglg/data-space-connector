#!/usr/bin/env bash

# Readiness checks and repeatable examples for the Marketplace installed by
# demo/local-demo.sh. Keep this compatible with the Bash 3.2 shipped by macOS.

set -u
set -o pipefail

SCRIPT_DIR=$(CDPATH= cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
REPO_ROOT=$(CDPATH= cd "$SCRIPT_DIR/.." && pwd -P)
LOG_DIR="$SCRIPT_DIR/logs"
LOCAL_MARKETPLACE_FEATURE="$REPO_ROOT/it/src/test/resources/it/local_marketplace.feature"
IT_KUBECONFIG="$REPO_ROOT/it/target/k3s.yaml"
LOCAL_KUBECONFIG="$REPO_ROOT/target/k3s.yaml"
PROXY_URL="http://127.0.0.1:8888"

# The hosts a browser opens move with the demo's domain (demo/vm.env); the others never do.
# Every check below still goes through Squid, which reaches all of them under either name.
# shellcheck source=demo/demo-settings.sh
. "$SCRIPT_DIR/demo-settings.sh"
demo_load_settings || exit 2
MARKETPLACE_URL="https://$DEMO_MARKETPLACE_HOST"
VERIFIER_URL="https://$DEMO_VERIFIER_HOST"
PORTAL_URL="https://$DEMO_PORTAL_HOST"
BROWSER_WALLET_URL="https://$DEMO_WALLET_HOST"
TIL_URL="https://til-provider.127.0.0.1.nip.io"
PAP_URL="https://pap-provider.127.0.0.1.nip.io"
PROVIDER_DATA_URL="https://mp-data-service.127.0.0.1.nip.io"
PROVIDER_SCORPIO_URL="https://scorpio-provider.127.0.0.1.nip.io"
ENERGY_REPORT_ID="urn:ngsi-ld:EnergyReport:fms-1"
ENERGY_OFFERING_NAME="M&P Energy Insights Portal Access"
ENERGY_POLICY_ID="https://mp-operation.org/policy/common/energy-insights-portal"
EXPECTED_CLIENT_ID="did:web:mp-operations.org"
PROVIDER_DID="did:web:mp-operations.org"
CONSUMER_DID="did:web:fancy-marketplace.biz"
EXPECTED_REGISTER_URL="https://$DEMO_KEYCLOAK_CONSUMER_HOST/realms/test-realm/account/verifiable-credentials"

CHECK_ERRORS=0
SELECTED_JAVA_HOME=""
SELECTED_JAVA_VERSION=""

usage() {
  cat <<'EOF'
Usage: demo/marketplace-demo.sh [command] [options]

Commands:
  check                 Verify Marketplace workloads, routing, public config,
                        credential issuers, Wallet scopes, verifier request,
                        and the browser wallet's sign-in
                        (default; non-destructive)
  seed --reset          Reset Marketplace test data and create three launched
                        offerings: two K8S plans and the Energy Insights portal
  test --reset          Reset Marketplace test data and run the complete portal
                        purchase/entitlement example with an in-memory wallet
  prepare --reset       Run test, then seed three clean offerings for the UI
  portal-prepare --reset
                        Reset and seed the Energy Insights portal, verify its
                        fixture, and prove its purchase policy is absent
  portal-before         Re-run the non-destructive pre-purchase checks
  portal-after          Wait for a completed Marketplace order, then verify
                        policy propagation and print the refresh instructions
  api-prepare/api-before/api-after
                        Compatibility aliases for the corresponding portal command
  help                  Show this help

The reset commands replace connector-side demo fixtures (selected TMForum,
PAP, TIL, agreement, and example entity state). They do not remove the cluster
or clear the Marketplace's Mongo-backed browser accounts, carts, or sessions.
Use ./demo/local-demo.sh down, then ./demo/local-demo.sh, for completely fresh
UI state.
EOF
}

info() {
  printf '[info] %s\n' "$*"
}

ok() {
  printf '[ ok ] %s\n' "$*"
}

fail() {
  CHECK_ERRORS=$((CHECK_ERRORS + 1))
  printf '[fail] %s\n' "$*" >&2
}

error() {
  printf '[error] %s\n' "$*" >&2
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

kube() {
  kubeconfig=$1
  shift
  kubectl --kubeconfig "$kubeconfig" --request-timeout=20s "$@"
}

proxy_get() {
  curl --fail --silent --show-error --location \
    --connect-timeout 5 --max-time 30 --insecure \
    --noproxy '' --proxy "$PROXY_URL" "$1"
}

# Prints where a URL redirects to, without following it.
proxy_redirect() {
  curl --silent --output /dev/null --write-out '%{redirect_url}' \
    --connect-timeout 5 --max-time 30 --insecure \
    --noproxy '' --proxy "$PROXY_URL" "$1" 2>/dev/null || true
}

check_workload() {
  kubeconfig=$1
  namespace=$2
  resource=$3
  kind=${resource%%/*}

  case "$kind" in
    deployment)
      desired=$(kube "$kubeconfig" -n "$namespace" get "$resource" \
        -o 'jsonpath={.spec.replicas}' 2>/dev/null || true)
      ready=$(kube "$kubeconfig" -n "$namespace" get "$resource" \
        -o 'jsonpath={.status.availableReplicas}' 2>/dev/null || true)
      ;;
    statefulset)
      desired=$(kube "$kubeconfig" -n "$namespace" get "$resource" \
        -o 'jsonpath={.spec.replicas}' 2>/dev/null || true)
      ready=$(kube "$kubeconfig" -n "$namespace" get "$resource" \
        -o 'jsonpath={.status.readyReplicas}' 2>/dev/null || true)
      ;;
    *)
      fail "Unsupported workload kind in check: $resource"
      return
      ;;
  esac

  desired=${desired:-0}
  ready=${ready:-0}
  if [ "$desired" -gt 0 ] 2>/dev/null && [ "$ready" -eq "$desired" ] 2>/dev/null; then
    ok "$namespace/$resource is ready ($ready/$desired)"
  else
    fail "$namespace/$resource is not ready ($ready/$desired)"
  fi
}

assert_json() {
  json=$1
  expression=$2
  description=$3

  if printf '%s\n' "$json" | jq -e "$expression" >/dev/null 2>&1; then
    ok "$description"
  else
    # Do not echo the complete public configuration on failure: some BAE
    # versions include unrelated API configuration in the same response.
    fail "$description"
  fi
}

decode_jwt_payload() {
  jwt=$1
  segment=$(printf '%s' "$jwt" | awk -F. '{ print $2 }')
  if [ -z "$segment" ]; then
    return 1
  fi

  case $((${#segment} % 4)) in
    0) padded=$segment ;;
    2) padded="${segment}==" ;;
    3) padded="${segment}=" ;;
    *) return 1 ;;
  esac
  printf '%s' "$padded" | tr '_-' '/+' | openssl base64 -d -A 2>/dev/null
}

protected_energy_unauthenticated_status() {
  curl --silent --show-error --insecure \
    --connect-timeout 5 --max-time 30 \
    --noproxy '' --proxy "$PROXY_URL" \
    --output /dev/null --write-out '%{http_code}' \
    --header 'Accept: application/json' \
    "$PROVIDER_DATA_URL/ngsi-ld/v1/entities/$ENERGY_REPORT_ID"
}

require_portal_tools() {
  for command_name in kubectl curl jq; do
    if ! command -v "$command_name" >/dev/null 2>&1; then
      error "$command_name is required by the Energy Insights portal demonstration."
      return 1
    fi
  done
}

# Whether Fancy Marketplace bought the portal. A visitor company (demo/demo-companies.sh) that did
# has a rule of its own, which names it instead.
energy_policy_is_installed() {
  proxy_get "$PAP_URL/policy?pageSize=1000" 2>/dev/null |
    jq -e --arg policy "$ENERGY_POLICY_ID" --arg buyer "\"$CONSUMER_DID\"" \
      'any(.[]; (.odrl | tostring) as $rule | ($rule | contains($policy)) and ($rule | contains($buyer)))' >/dev/null 2>&1
}

check_portal_health() {
  health=$(proxy_get "$PORTAL_URL/health" 2>/dev/null || true)
  if printf '%s\n' "$health" | jq -e '.status == "ok"' >/dev/null 2>&1; then
    ok "Energy Insights portal health endpoint is ready"
  else
    error "Energy Insights portal is not healthy at $PORTAL_URL/health."
    return 1
  fi
}

check_portal_internal_data_route() {
  kubeconfig=$(find_kubeconfig 2>/dev/null || true)
  if [ -z "$kubeconfig" ]; then
    error "No demo kubeconfig was found for the portal data-route check."
    return 1
  fi

  internal_status=$(kube "$kubeconfig" -n provider exec deployment/energy-insights-portal -- \
    node --input-type=module -e \
    'import("/app/server.js").then(async ({createConfig,loadProtectedReport}) => { const response = await loadProtectedReport(createConfig(), "invalid-readiness-token"); process.stdout.write(String(response.status)); }).catch(() => process.exit(1));' \
    2>/dev/null || true)

  if [ "$internal_status" = 401 ]; then
    ok "Energy Insights portal reaches the protected APISIX virtual host"
  else
    error "The portal internal protected-data route returned ${internal_status:-no status}; expected HTTP 401 for the invalid readiness token."
    return 1
  fi
}

check_energy_fixture() {
  report=$(proxy_get "$PROVIDER_SCORPIO_URL/ngsi-ld/v1/entities/$ENERGY_REPORT_ID" 2>/dev/null || true)
  if printf '%s\n' "$report" | jq -e --arg id "$ENERGY_REPORT_ID" '
    .id == $id
    and .type == "EnergyReport"
    and .name.value == "Orchestra Cities Headquarters"
    and ((.consumption.value | tostring) == "94")
    and .unit.value == "kWh"
    and .period.value == "2026-07-15"
    and ((.renewableShare.value | tostring) == "62")' >/dev/null 2>&1; then
    ok "EnergyReport fixture is available to the portal data plane"
  else
    error "The EnergyReport fixture is missing or does not match the portal demo."
    return 1
  fi
}

# Reads a verifier login page and prints the decoded request_uri of its
# "open in wallet" link, which is also the content of the QR.
wallet_request_uri() {
  encoded_uri=$(sed -n 's/.*href="openid4vp:\/\/[^"]*[?&;]request_uri=\([^"&]*\).*/\1/p' | sed -n '1p')
  printf '%b' "$(printf '%s' "$encoded_uri" | sed 's/%\([0-9A-Fa-f][0-9A-Fa-f]\)/\\x\1/g')"
}

# The parameters the Marketplace puts on the login page's address.
marketplace_login_query() {
  printf 'state=marketplace-check-%s-%s&client_id=did%%3Aweb%%3Amp-operations.org&response_type=code&request_uri=https%%3A%%2F%%2F%s%%2Fauth%%2Fvc%%2Frequest.jwt&scope=openid%%20learcredential&nonce=marketplace-check-nonce-%s' \
    "$(date '+%s')" "$$" "$DEMO_MARKETPLACE_HOST" "$$"
}

check_verifier_request() {
  qr_url="$VERIFIER_URL/api/v2/loginQR?$(marketplace_login_query)"

  if ! qr_page=$(proxy_get "$qr_url"); then
    fail "Verifier could not generate the Marketplace login QR through Squid"
    return
  fi
  ok "Verifier generated the Marketplace login QR through Squid"

  # The verifier keeps the login under a session ID of its own, not under our
  # state. Follow the request_uri that the page hands to the wallet.
  request_uri=$(printf '%s\n' "$qr_page" | wallet_request_uri)
  if [ -z "$request_uri" ]; then
    fail "Verifier login page has no openid4vp link with a request_uri for the wallet"
    return
  fi

  request_jwt=$(proxy_get "$request_uri" 2>/dev/null || true)
  request_payload=$(decode_jwt_payload "$request_jwt" 2>/dev/null || true)
  if [ -z "$request_payload" ] || ! printf '%s\n' "$request_payload" | jq -e . >/dev/null 2>&1; then
    fail "Verifier request JWT could not be retrieved or decoded"
    return
  fi

  if printf '%s\n' "$request_payload" | jq -e \
    '.dcql_query.credentials[] | select(.format == "dc+sd-jwt") | .meta.vct_values[] | select(. == "LegalPersonCredential")' \
    >/dev/null 2>&1; then
    ok "Verifier requests a dc+sd-jwt LegalPersonCredential from the wallet"
  else
    fail "Verifier login request has no LegalPersonCredential DCQL query (check verifier service ID $EXPECTED_CLIENT_ID)"
  fi
}

check_credential_issuer() {
  participant=$1
  credential_name=user-sd
  if [ "$participant" = consumer ]; then
    credential_name=marketplace-user-sd
  fi
  metadata_url="https://keycloak-$participant.$DSC_DEMO_BASE_DOMAIN/realms/test-realm/.well-known/openid-credential-issuer"
  metadata=$(proxy_get "$metadata_url" 2>/dev/null || true)
  if printf '%s\n' "$metadata" | jq -e \
    ".credential_configurations_supported[\"$credential_name\"] as \$credential
      | \$credential.format == \"dc+sd-jwt\"
        and (\$credential.cryptographic_binding_methods_supported | index(\"jwk\") != null)
        and (\$credential.proof_types_supported.jwt.proof_signing_alg_values_supported | index(\"ES256\") != null)" \
    >/dev/null 2>&1; then
    ok "$participant Keycloak advertises the holder-bound $credential_name dc+sd-jwt credential"
  else
    fail "$participant Keycloak does not advertise the required $credential_name credential with JWK/ES256 holder proof"
  fi
}

check_wallet_authorization_scope() {
  participant=$1
  credential_name=user-sd
  if [ "$participant" = consumer ]; then
    credential_name=marketplace-user-sd
  fi

  authorization_metadata_url="https://keycloak-$participant.$DSC_DEMO_BASE_DOMAIN/realms/test-realm/.well-known/openid-configuration"
  authorization_metadata=$(proxy_get "$authorization_metadata_url" 2>/dev/null || true)
  par_url=$(printf '%s\n' "$authorization_metadata" | jq -r \
    '.pushed_authorization_request_endpoint // empty' 2>/dev/null || true)
  if [ -z "$par_url" ]; then
    fail "$participant Keycloak does not advertise a pushed authorization endpoint"
    return
  fi

  state="marketplace-scope-check-$(date '+%s')-$$"
  par_response=$(curl --fail --silent --show-error \
    --connect-timeout 5 --max-time 30 --insecure \
    --noproxy '' --proxy "$PROXY_URL" \
    --request POST "$par_url" \
    --data-urlencode 'client_id=wallet-dev' \
    --data-urlencode 'response_type=code' \
    --data-urlencode 'redirect_uri=eu.europa.ec.euidi://authorization' \
    --data-urlencode "scope=openid $credential_name" \
    --data-urlencode "state=$state" \
    --data-urlencode "nonce=$state" \
    --data-urlencode 'code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM' \
    --data-urlencode 'code_challenge_method=S256' \
    2>/dev/null || true)

  if printf '%s\n' "$par_response" | jq -e \
    '.request_uri | startswith("urn:ietf:params:oauth:request_uri:")' \
    >/dev/null 2>&1; then
    ok "$participant wallet-dev client accepts the $credential_name authorization scope"
  else
    fail "$participant wallet-dev client cannot request $credential_name (check its optional client scopes)"
  fi
}

# The login page gets its "Continue in this browser" button from an init container
# that edits the page of its own verifier image, so both images have to match.
check_browser_wallet_button() {
  kubeconfig=$1
  # shellcheck disable=SC2016
  images=$(kube "$kubeconfig" -n provider get deployment/verifier -o json 2>/dev/null | jq -r '
    .spec.template.spec
    | [(.initContainers[]? | select(.name == "add-browser-wallet-button") | .image), .containers[0].image]
    | @tsv' 2>/dev/null || true)
  button_image=$(printf '%s' "$images" | cut -f1)
  verifier_image=$(printf '%s' "$images" | cut -f2)
  if [ -n "$verifier_image" ] && [ "$button_image" = "$verifier_image" ]; then
    ok "Login page is taken from the running verifier version"
  else
    fail "Login page comes from ${button_image:-no image} but the verifier runs ${verifier_image:-no image}; align add-browser-wallet-button in k3s/provider.yaml"
  fi
}

# Follows the button for one app's own login parameters: the login page shows it,
# the browser wallet knows the app, and the verifier answers with a same-device login.
check_browser_wallet_app() {
  app=$1
  query=$2

  if proxy_get "$VERIFIER_URL/api/v2/loginQR?$query" 2>/dev/null | grep -q "href=\"$BROWSER_WALLET_URL/login\""; then
    ok "$app login page offers the browser wallet"
  else
    fail "$app login page has no browser wallet button"
  fi

  wallet_target=$(proxy_redirect "$BROWSER_WALLET_URL/login?$query")
  case "$wallet_target" in
    "$BROWSER_WALLET_URL/share?request="*) ok "Browser wallet accepts logins for $app" ;;
    *) fail "Browser wallet refuses logins for $app (check relyingParties in demo/browser-wallet/values.yaml)" ;;
  esac

  verifier_target=$(proxy_redirect "$VERIFIER_URL/api/v1/authorization?$query")
  case "$verifier_target" in
    openid4vp://*) ok "Verifier starts a same-device login for $app" ;;
    *) fail "Verifier does not start a same-device login for $app (its service needs authorizationType DEEPLINK)" ;;
  esac
}

# Opens the sign-in from inside the wallet's pod, which covers its name resolution, its
# trust in the demo CA, and its Keycloak clients: Keycloak shows a form only to a client,
# redirect URI and scope it knows.
check_browser_wallet_sign_in() {
  kubeconfig=$1
  issuers=$(kube "$kubeconfig" -n provider exec deployment/browser-wallet -- \
    node --input-type=module -e '
      import { readFileSync } from "node:fs";
      const { createConfig, issuerFor } = await import("/app/server.js");
      const { createWallet } = await import("/app/wallet.js");
      const config = createConfig(JSON.parse(readFileSync(process.env.CONFIG_FILE, "utf8")));
      for (const email of ["employee@consumer.org", "employee@provider.org"]) {
        const issuer = issuerFor(config, email);
        const { url } = await createWallet({ config }).startSignIn(issuer, email, { withCredential: true });
        const response = await fetch(url, { redirect: "manual" });
        if (response.status !== 200) throw new Error(`${issuer.id}: HTTP ${response.status}`);
        if (!(await response.text()).includes(`value="${email}"`)) throw new Error(`${issuer.id}: email not filled in`);
        console.log(issuer.id);
      }' 2>/dev/null | tr '\n' ' ' || true)
  if [ "$issuers" = "buyer seller " ]; then
    ok "Browser wallet opens the buyer and seller password pages from their email addresses"
  else
    fail "Browser wallet cannot open both password pages (reached: ${issuers:-none})"
  fi
}

check_trusted_issuer() {
  did=$1
  issuer=$(proxy_get "$TIL_URL/issuer/$did" 2>/dev/null || true)
  if printf '%s\n' "$issuer" | jq -e ".did == \"$did\"" >/dev/null 2>&1; then
    ok "Provider Trusted Issuers List contains $did"
  else
    fail "Provider Trusted Issuers List does not contain $did"
  fi
}

check_seeded_offerings() {
  offerings=$(proxy_get "$MARKETPLACE_URL/catalog/productOffering?lifecycleStatus=Launched&limit=999" \
    2>/dev/null || true)
  if printf '%s\n' "$offerings" | jq -e \
    'type == "array"
      and length == 3
      and all(.[]; .lifecycleStatus == "Launched")
      and all(.[];
        (.productOfferingPrice // []) == [])
      and any(.[]; .name == "M&P K8S Offering")
      and any(.[]; .name == "M&P K8S Offering Small")
      and any(.[]; .name == "M&P Energy Insights Portal Access")' \
    >/dev/null 2>&1; then
    ok "Storefront lists both K8S offerings and the Energy Insights portal"
  else
    error "The seed ran, but the storefront offerings are missing, not launched, or are not free."
    return 1
  fi
}

check_energy_portal_offering() {
  offerings=$(proxy_get "$MARKETPLACE_URL/catalog/productOffering?lifecycleStatus=Launched&limit=999" \
    2>/dev/null || true)
  if printf '%s\n' "$offerings" | jq -e --arg name "$ENERGY_OFFERING_NAME" \
    'type == "array"
      and any(.[]; .name == $name and .lifecycleStatus == "Launched")' \
    >/dev/null 2>&1; then
    ok "Storefront lists the launched Energy Insights portal offering"
  else
    error "The storefront does not list the launched Energy Insights portal offering."
    return 1
  fi
}

cmd_check() {
  if [ "$#" -ne 0 ]; then
    error "Usage: demo/marketplace-demo.sh check"
    return 2
  fi

  CHECK_ERRORS=0
  for command_name in kubectl curl jq openssl; do
    if ! command -v "$command_name" >/dev/null 2>&1; then
      fail "$command_name is required by the Marketplace readiness check"
    fi
  done
  if [ "$CHECK_ERRORS" -gt 0 ]; then
    return 1
  fi

  kubeconfig=$(find_kubeconfig 2>/dev/null || true)
  if [ -z "$kubeconfig" ]; then
    fail "No demo kubeconfig found; run demo/local-demo.sh first"
    return 1
  fi
  if ! kube "$kubeconfig" get --raw=/readyz >/dev/null 2>&1; then
    fail "The local demo cluster is not reachable through $kubeconfig"
    return 1
  fi
  ok "Local demo Kubernetes API is reachable"

  check_workload "$kubeconfig" infra deployment/squid-proxy
  check_workload "$kubeconfig" provider deployment/verifier
  check_workload "$kubeconfig" provider deployment/trusted-issuers-list
  check_workload "$kubeconfig" provider deployment/contract-management
  check_workload "$kubeconfig" provider deployment/energy-insights-portal
  check_workload "$kubeconfig" provider deployment/browser-wallet
  check_workload "$kubeconfig" provider deployment/provider-tm-forum-api-all-in-one
  check_workload "$kubeconfig" provider deployment/provider-biz-ecosystem-charging-backend
  check_workload "$kubeconfig" provider statefulset/provider-biz-ecosystem-logic-proxy
  check_workload "$kubeconfig" provider statefulset/provider-keycloak
  check_workload "$kubeconfig" provider statefulset/mongodb
  check_workload "$kubeconfig" consumer statefulset/consumer-keycloak
  check_workload "$kubeconfig" consumer deployment/company-dids

  if proxy_get "$MARKETPLACE_URL/" >/dev/null 2>&1; then
    ok "Portless Marketplace UI is reachable through Squid"
  else
    fail "Portless Marketplace UI is not reachable through Squid at $PROXY_URL"
  fi

  if ! check_portal_health; then
    CHECK_ERRORS=$((CHECK_ERRORS + 1))
  fi
  if ! check_portal_internal_data_route; then
    CHECK_ERRORS=$((CHECK_ERRORS + 1))
  fi

  public_config=$(proxy_get "$MARKETPLACE_URL/config" 2>/dev/null || true)
  assert_json "$public_config" '.siop.enabled == true' "Marketplace wallet login is enabled"
  assert_json "$public_config" ".siop.clientID == \"$EXPECTED_CLIENT_ID\"" "Marketplace uses client ID $EXPECTED_CLIENT_ID"
  assert_json "$public_config" ".siop.verifierHost == \"$VERIFIER_URL\"" "Marketplace uses the verifier at $DEMO_VERIFIER_HOST"
  assert_json "$public_config" ".siop.callbackURL == \"$MARKETPLACE_URL/auth/vc/callback\"" "Marketplace callback is its portless URL"
  assert_json "$public_config" '.purchaseEnabled == true' "Marketplace purchase flow is enabled"
  assert_json "$public_config" '.dataSpaceEnabled == true' "Marketplace Data Space mode is enabled"
  assert_json "$public_config" ".domeRegister == \"$EXPECTED_REGISTER_URL\"" "Register points to local buyer credential onboarding"

  check_credential_issuer provider
  check_credential_issuer consumer
  check_wallet_authorization_scope provider
  check_wallet_authorization_scope consumer
  check_trusted_issuer "$PROVIDER_DID"
  check_trusted_issuer "$CONSUMER_DID"
  check_verifier_request
  check_browser_wallet_button "$kubeconfig"
  check_browser_wallet_app Marketplace "$(marketplace_login_query)"
  # the portal starts its logins itself, so its own redirect has the parameters
  portal_login=$(proxy_redirect "$PORTAL_URL/login")
  check_browser_wallet_app "Energy Insights" "${portal_login#*\?}"
  check_browser_wallet_sign_in "$kubeconfig"

  if [ "$CHECK_ERRORS" -gt 0 ]; then
    error "Marketplace readiness failed with $CHECK_ERRORS error(s)."
    return 1
  fi

  ok "Marketplace is ready for the documented wallet demonstration."
  if [ "$DEMO_PUBLIC" = true ]; then
    printf '\nDeployed for %s. With the edge proxy running (demo/vm-demo.sh edge up):\n' "$DSC_DEMO_BASE_DOMAIN"
    printf '  %s/\n  %s/\n' "$MARKETPLACE_URL" "$PORTAL_URL"
    printf 'Sign in with "Continue in this browser" below the login QR:\n'
    printf '  buyer  employee@consumer.org\n  seller employee@provider.org\n'
    printf 'Their password is DSC_DEMO_USER_PASSWORD in demo/vm.env. Runbook:\n  demo/VM.md\n'
    return 0
  fi
  printf '\nInteractive browser URL (proxy must be enabled):\n  %s/\n' "$MARKETPLACE_URL"
  printf 'Energy Insights portal (same browser proxy):\n  %s/\n' "$PORTAL_URL"
  printf 'Browser HTTP proxy:\n  127.0.0.1:8888\n'
  printf 'Manual walkthrough:\n  doc/MARKETPLACE_INTEGRATION.md\n'
  printf 'Start-to-finish MacBook + Android runbook:\n  demo/MARKETPLACE_RUNBOOK.md\n'
  printf 'Without a wallet app:\n  choose "Continue in this browser" below the login QR\n'
  printf 'Seller issuer:\n  provider Keycloak -> employee@provider.org / test -> user-sd\n'
  printf 'Buyer issuer:\n  consumer Keycloak -> employee@consumer.org / test -> marketplace-user-sd\n'
}

java_version_at_home() {
  "$1/bin/java" -version 2>&1 | awk '
    match($0, /[0-9][0-9]*([.][0-9][0-9]*)*/) {
      print substr($0, RSTART, RLENGTH)
      exit
    }'
}

try_java_17() {
  candidate=$1
  if [ -n "$SELECTED_JAVA_HOME" ] || [ ! -x "$candidate/bin/java" ]; then
    return
  fi
  candidate_version=$(java_version_at_home "$candidate" 2>/dev/null || true)
  if [ "${candidate_version%%.*}" = 17 ]; then
    SELECTED_JAVA_HOME=$candidate
    SELECTED_JAVA_VERSION=$candidate_version
  fi
}

select_java() {
  SELECTED_JAVA_HOME=""
  SELECTED_JAVA_VERSION=""
  if [ -n "${DSC_DEMO_JAVA_HOME:-}" ]; then
    try_java_17 "$DSC_DEMO_JAVA_HOME"
  fi
  if [ -n "${JAVA_HOME:-}" ]; then
    try_java_17 "$JAVA_HOME"
  fi
  if [ "$(uname -s 2>/dev/null || true)" = Darwin ]; then
    if [ -x /usr/libexec/java_home ]; then
      candidate=$(/usr/libexec/java_home -v 17 2>/dev/null || true)
      if [ -n "$candidate" ]; then
        try_java_17 "$candidate"
      fi
    fi
    try_java_17 /opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home
    try_java_17 /usr/local/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home
  else
    try_java_17 /usr/lib/jvm/java-17-openjdk-amd64
    try_java_17 /usr/lib/jvm/java-17-openjdk
    try_java_17 /usr/lib/jvm/java-17
    # Debian and Ubuntu name the directory after the architecture, e.g. java-17-openjdk-arm64
    for candidate in /usr/lib/jvm/java-17-* /usr/lib/jvm/jdk-17*; do
      try_java_17 "$candidate"
    done
  fi
  [ -n "$SELECTED_JAVA_HOME" ]
}

require_reset() {
  if [ "$#" -ne 1 ] || [ "$1" != --reset ]; then
    error "This command replaces local Marketplace demo state. Re-run it with --reset to confirm."
    return 2
  fi
}

run_feature() {
  label=$1
  feature=$2

  if ! command -v mvn >/dev/null 2>&1; then
    error "Maven is required. Run demo/local-demo.sh doctor for prerequisites."
    return 1
  fi
  if ! select_java; then
    error "JDK 17 was not found. Install it or set DSC_DEMO_JAVA_HOME."
    return 1
  fi

  stamp=$(date '+%Y%m%d-%H%M%S')
  log_file="$LOG_DIR/$label-$stamp-$$.log"
  mkdir -p "$LOG_DIR"
  info "Using Java $SELECTED_JAVA_VERSION from $SELECTED_JAVA_HOME"
  info "Running $feature against the existing cluster."
  info "This replaces connector-side TMForum, PAP, TIL, agreement, and example entity fixture state."
  info "Live Maven output follows; log: ${log_file#"$REPO_ROOT"/}"

  (
    cd "$REPO_ROOT" || exit 1
    env JAVA_HOME="$SELECTED_JAVA_HOME" PATH="$SELECTED_JAVA_HOME/bin:$PATH" \
      mvn -pl it resources:testResources -Ptest
    resource_status=$?
    if [ "$resource_status" -ne 0 ]; then
      exit "$resource_status"
    fi
    env JAVA_HOME="$SELECTED_JAVA_HOME" PATH="$SELECTED_JAVA_HOME/bin:$PATH" \
      mvn -pl it integration-test -Plocal-test \
      -Dcucumber.features="$feature"
  ) 2>&1 | tee "$log_file"
  feature_status=${PIPESTATUS[0]}

  if [ "$feature_status" -ne 0 ]; then
    error "$label failed with Maven exit code $feature_status. See ${log_file#"$REPO_ROOT"/}."
    return "$feature_status"
  fi
  ok "$label passed. Log: ${log_file#"$REPO_ROOT"/}"

  # The reset also took the trust in the visitor companies, their data and their rules.
  "$SCRIPT_DIR/demo-companies.sh" sync || {
    error "The visitor companies are not back yet. Run 'demo/demo-companies.sh sync'."
    return 1
  }
}

run_seed_feature() {
  label=$1
  scenario_line=$(awk '
    /^  Scenario: Provider creates product offerings with credential and policy configuration[.]$/ {
      print NR
      exit
    }' "$LOCAL_MARKETPLACE_FEATURE")
  if [ -z "$scenario_line" ]; then
    error "Could not find the Marketplace seed scenario in $LOCAL_MARKETPLACE_FEATURE."
    return 1
  fi
  run_feature "$label" "file:$LOCAL_MARKETPLACE_FEATURE:$scenario_line"
}

cmd_seed() {
  require_reset "$@" || return $?
  cmd_check || return $?
  run_seed_feature marketplace-seed || return $?
  check_seeded_offerings || return $?
  ok "Two K8S offerings and the Energy Insights portal now seed the Marketplace UI."
}

cmd_test() {
  require_reset "$@" || return $?
  cmd_check || return $?
  run_feature marketplace-test "file:$LOCAL_MARKETPLACE_FEATURE"
}

cmd_prepare() {
  require_reset "$@" || return $?
  cmd_check || return $?
  run_feature marketplace-test "file:$LOCAL_MARKETPLACE_FEATURE" || return $?
  run_seed_feature marketplace-seed || return $?
  check_seeded_offerings || return $?
  ok "Backend purchase/entitlement examples passed and three clean offerings now seed the UI."
}

portal_before_impl() {
  require_portal_tools || return $?
  check_energy_portal_offering || return $?
  check_portal_health || return $?
  check_portal_internal_data_route || return $?
  check_energy_fixture || return $?

  info "Checking the Energy Insights portal before purchase."
  if energy_policy_is_installed; then
    error "The portal purchase policy is already installed. Run portal-prepare --reset before starting a new purchase demonstration."
    return 1
  fi
  ok "Provider PAP does not yet contain the Energy Insights portal policy"

  unauthenticated_status=$(protected_energy_unauthenticated_status) || return 1
  if [ "$unauthenticated_status" != 401 ]; then
    error "Expected the protected data endpoint to reject an unauthenticated request with HTTP 401, got $unauthenticated_status."
    return 1
  fi
  ok "Protected EnergyReport rejects an unauthenticated request with HTTP 401"

  printf '\nPre-purchase result: PURCHASE POLICY ABSENT (expected)\n'
  printf 'Portal:      %s/\n' "$PORTAL_URL"
  printf 'Marketplace: %s/\n' "$MARKETPLACE_URL"
  printf 'Open %s/ in the proxied browser, choose Sign in,\n' "$PORTAL_URL"
  printf 'and share marketplace-user-sd. The portal should show the purchase-required page.\n'
}

cmd_portal_prepare() {
  require_reset "$@" || return $?
  cmd_check || return $?
  run_seed_feature energy-portal-seed || return $?
  check_seeded_offerings || return $?
  portal_before_impl || return $?

  printf '\nEnergy Insights portal purchase demonstration is ready.\n'
  printf '  1. Log in to %s/ with marketplace-user-sd and show the denied page.\n' "$PORTAL_URL"
  printf '  2. In the Marketplace, buy "%s" as that consumer.\n' "$ENERGY_OFFERING_NAME"
  printf '  3. As the provider, advance that order to completed.\n'
  printf '  4. Run: ./demo/marketplace-demo.sh portal-after\n'
  printf '  5. Refresh the portal dashboard in the existing browser session.\n'
  printf '\nDo not run a reset command between the purchase and portal-after.\n'
}

cmd_portal_before() {
  if [ "$#" -ne 0 ]; then
    error "Usage: demo/marketplace-demo.sh portal-before"
    return 2
  fi
  portal_before_impl
}

cmd_portal_after() {
  if [ "$#" -ne 0 ]; then
    error "Usage: demo/marketplace-demo.sh portal-after"
    return 2
  fi

  require_portal_tools || return $?
  check_energy_portal_offering || return $?
  check_portal_health || return $?
  check_portal_internal_data_route || return $?
  check_energy_fixture || return $?

  info "Waiting up to 60 seconds for Marketplace order policy propagation."
  deadline=$(( $(date '+%s') + 60 ))
  while [ "$(date '+%s')" -le "$deadline" ]; do
    if energy_policy_is_installed; then
      ok "Provider PAP contains the Energy Insights portal policy"
      printf '\nPost-purchase result: PURCHASE POLICY INSTALLED\n'
      printf 'Refresh %s/dashboard in the same browser session.\n' "$PORTAL_URL"
      printf 'The protected Energy Insights dashboard should now replace the denied page.\n'
      printf 'If the portal pod restarted or you logged out, sign in again with the same marketplace-user-sd credential.\n'
      return 0
    fi

    if [ "$(date '+%s')" -le "$deadline" ]; then
      sleep 3
    fi
  done

  error "The Energy Insights portal policy did not appear within 60 seconds."
  error "Confirm that the provider moved the '$ENERGY_OFFERING_NAME' order to completed, then run portal-after again."
  return 1
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  command_name=${1:-check}
  if [ "$#" -gt 0 ]; then
    shift
  fi

  case "$command_name" in
    check) cmd_check "$@" ;;
    seed) cmd_seed "$@" ;;
    test) cmd_test "$@" ;;
    prepare) cmd_prepare "$@" ;;
    portal-prepare|api-prepare) cmd_portal_prepare "$@" ;;
    portal-before|api-before) cmd_portal_before "$@" ;;
    portal-after|api-after) cmd_portal_after "$@" ;;
    help|-h|--help) usage ;;
    *)
      error "Unknown command: $command_name"
      usage >&2
      exit 2
      ;;
  esac
fi
