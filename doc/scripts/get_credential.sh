#!/usr/bin/env bash
# Gets a credential from the Keycloak of the local environment: get_credential.sh <keycloak url>
# <credential configuration id> <user> [format]. It logs in with the password grant, which the k3s
# profiles turn on for the account-console client and the chart leaves off.

set -u
set -o pipefail

if [ "$#" -lt 3 ] || [ "$#" -gt 4 ]; then
  echo "Usage: $0 <keycloak-url> <credential-configuration-id> <username> [format]" >&2
  exit 2
fi

keycloak_url=$1
credential_configuration_id=$2
username=$3
proxy_url=${DSC_DEMO_PROXY_URL:-http://127.0.0.1:8888}

demo_curl() {
  curl -sS -k --connect-timeout 5 --max-time 30 \
    --noproxy '' --proxy "$proxy_url" "$@"
}

access_token=$(demo_curl -X POST \
  "$keycloak_url/realms/test-realm/protocol/openid-connect/token" \
  --header 'Accept: */*' \
  --header 'Content-Type: application/x-www-form-urlencoded' \
  --data grant_type=password \
  --data client_id=account-console \
  --data-urlencode "username=$username" \
  --data scope=openid \
  --data password=test | jq -r '.access_token // empty')

if [ -z "$access_token" ]; then
  echo "Could not authenticate $username at the credential issuer." >&2
  exit 1
fi

offer_uri=$(demo_curl -X GET \
  "$keycloak_url/realms/test-realm/protocol/oid4vc/create-credential-offer?credential_configuration_id=$credential_configuration_id&pre_authorized=true" \
  --header "Authorization: Bearer $access_token" \
  | jq -r 'select(.issuer and .nonce) | "\(.issuer)/\(.nonce)"')

if [ -z "$offer_uri" ]; then
  echo "The issuer did not create a credential offer for $credential_configuration_id." >&2
  exit 1
fi

pre_authorized_code=$(demo_curl -X GET "$offer_uri" \
  --header "Authorization: Bearer $access_token" \
  | jq -r '.grants."urn:ietf:params:oauth:grant-type:pre-authorized_code"."pre-authorized_code" // empty')

if [ -z "$pre_authorized_code" ]; then
  echo "The credential offer did not contain a pre-authorized code." >&2
  exit 1
fi

token_response=$(demo_curl -X POST \
  "$keycloak_url/realms/test-realm/protocol/openid-connect/token" \
  --header 'Accept: */*' \
  --header 'Content-Type: application/x-www-form-urlencoded' \
  --data grant_type=urn:ietf:params:oauth:grant-type:pre-authorized_code \
  --data-urlencode "pre-authorized_code=$pre_authorized_code")

credential_access_token=$(printf '%s\n' "$token_response" | jq -r '.access_token // empty')

if [ -z "$credential_access_token" ]; then
  echo "The issuer did not return a credential access token." >&2
  exit 1
fi

# KC 26.7.0 (keycloak/keycloak#47404) returns authorization_details
# with credential_identifiers — use credential_identifier when available, fall back
# to credential_configuration_id for older Keycloaks.
credential_identifier=$(printf '%s\n' "$token_response" | jq -r '
  .authorization_details[]? |
  select(.credential_identifiers != null and (.credential_identifiers | length) > 0) |
  .credential_identifiers[0]' | head -n 1)

if [ -n "$credential_identifier" ] && [ "$credential_identifier" != "null" ]; then
  credential_request_body="{\"credential_identifier\":\"$credential_identifier\"}"
else
  credential_request_body="{\"credential_configuration_id\":\"$credential_configuration_id\"}"
fi

credential=$(demo_curl -X POST \
  "$keycloak_url/realms/test-realm/protocol/oid4vc/credential" \
  --header 'Accept: */*' \
  --header 'Content-Type: application/json' \
  --header "Authorization: Bearer $credential_access_token" \
  --data "$credential_request_body" | jq -r '.credentials[0].credential // empty')

if [ -z "$credential" ]; then
  echo "The issuer did not return $credential_configuration_id." >&2
  exit 1
fi

printf '%s\n' "$credential"
