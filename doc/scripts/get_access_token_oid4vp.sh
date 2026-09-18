#!/usr/bin/env bash

set -u
set -o pipefail

if [ "$#" -ne 3 ]; then
  echo "Usage: $0 <service-url> <verifiable-credential> <scope>" >&2
  exit 2
fi

service_url=$1
verifiable_credential=$2
scope=$3
proxy_url=${DSC_DEMO_PROXY_URL:-http://127.0.0.1:8888}
did_file=${OID4VP_DID_FILE:-cert/did.json}
private_key_file=${OID4VP_PRIVATE_KEY_FILE:-cert/private-key.pem}

demo_curl() {
  curl -sS -k --connect-timeout 5 --max-time 30 \
    --noproxy '' --proxy "$proxy_url" "$@"
}

if [ ! -r "$did_file" ] || [ ! -r "$private_key_file" ]; then
  echo "OID4VP holder material is missing: $did_file and $private_key_file are required." >&2
  exit 1
fi

token_endpoint=$(demo_curl -X GET \
  "$service_url/.well-known/openid-configuration" | jq -r '.token_endpoint // empty')
holder_did=$(jq -r '.id // empty' "$did_file")

if [ -z "$token_endpoint" ] || [ -z "$holder_did" ]; then
  echo "Could not load the service token endpoint or holder DID." >&2
  exit 1
fi

verifiable_presentation="{
  \"@context\": [\"https://www.w3.org/2018/credentials/v1\"],
  \"type\": [\"VerifiablePresentation\"],
  \"verifiableCredential\": [
      \"$verifiable_credential\"
  ],
  \"holder\": \"$holder_did\"
}"

header="{\"alg\":\"ES256\", \"typ\":\"JWT\", \"kid\":\"$holder_did\"}"
payload="{\"iss\": \"$holder_did\", \"sub\": \"$holder_did\", \"iat\": $(date '+%s'), \"vp\": $verifiable_presentation}"

base64url_encode() {
  openssl base64 -A | tr '+/' '-_' | tr -d '='
}

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/convert_ec.sh"

header_b64=$(printf '%s' "$header" | base64url_encode)
payload_b64=$(printf '%s' "$payload" | base64url_encode)
signing_input="${header_b64}.${payload_b64}"

if ! signature_b64=$(printf '%s' "$signing_input" \
  | openssl dgst -sha256 -binary -sign "$private_key_file" 2>/dev/null \
  | convert_ec \
  | base64url_encode); then
  echo "Could not sign the OID4VP presentation with the holder key." >&2
  exit 1
fi
if [ -z "$signature_b64" ]; then
  echo "The OID4VP presentation signature is empty." >&2
  exit 1
fi

# VCVerifier's vp_token grant consumes the base64url representation of the
# complete compact JWS, matching the in-memory Wallet used by the integration tests.
jwt="${signing_input}.${signature_b64}"
vp_token=$(printf '%s' "$jwt" | base64url_encode)

response_file=$(mktemp "${TMPDIR:-/tmp}/dsc-oid4vp-token.XXXXXX") || exit 1
cleanup_token_response() {
  rm -f "$response_file"
}
trap cleanup_token_response EXIT
token_status=$(demo_curl -X POST "$token_endpoint" \
  --output "$response_file" --write-out '%{http_code}' \
  --header 'Accept: */*' \
  --header 'Content-Type: application/x-www-form-urlencoded' \
  --data grant_type=vp_token \
  --data-urlencode "vp_token=$vp_token" \
  --data-urlencode "scope=$scope")
curl_status=$?

if [ "$curl_status" -ne 0 ]; then
  rm -f "$response_file"
  echo "The OID4VP token request failed at the network layer." >&2
  exit 1
fi

case "$token_status" in
  200)
    access_token=$(jq -r '.access_token // empty' "$response_file" 2>/dev/null || true)
    rm -f "$response_file"
    if [ -z "$access_token" ]; then
      echo "The OID4VP token endpoint returned HTTP 200 without an access token." >&2
      exit 1
    fi
    printf '%s\n' "$access_token"
    ;;
  400|401|403)
    # A verifier rejection is the expected result for the pre-purchase check.
    rm -f "$response_file"
    printf '\n'
    ;;
  *)
    rm -f "$response_file"
    echo "The OID4VP token endpoint returned unexpected HTTP $token_status." >&2
    exit 1
    ;;
esac
