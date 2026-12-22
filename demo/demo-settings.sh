# Where the demo is reached: on the laptop that runs it (the default) or under a public domain, for
# people who open it from their own machine (demo/VM.md). Sourced by the demo scripts, so keep it
# compatible with the Bash 3.2 shipped by macOS.
#
# Settings come from the environment first, then from demo/vm.env, then from the laptop defaults:
#   DSC_DEMO_BASE_DOMAIN    the domain the public hosts live under, e.g. marketplace.<domain>
#   DSC_DEMO_USER_PASSWORD  password of the demo accounts in both Keycloaks
#   DSC_DEMO_TLS            certificates of the public edge: acme or internal
#   DSC_DEMO_ACME_EMAIL     contact address for the certificate authority (optional)
#   DSC_DEMO_COMPANIES      how many visitor companies "vm-demo.sh up" provides, 0 to 50

DEMO_SETTINGS_DIR=$(CDPATH= cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
DEMO_SETTINGS_FILE="${DSC_DEMO_SETTINGS_FILE:-$DEMO_SETTINGS_DIR/vm.env}"
DEMO_LAPTOP_DOMAIN="127.0.0.1.nip.io"
DEMO_LAPTOP_PASSWORD="test"

# Takes a setting from demo/vm.env unless the environment already has it.
demo_setting_from_file() {
  setting_name=$1
  setting_value=$2
  case "$setting_name" in
    DSC_DEMO_BASE_DOMAIN) [ -n "${DSC_DEMO_BASE_DOMAIN+x}" ] || DSC_DEMO_BASE_DOMAIN=$setting_value ;;
    DSC_DEMO_USER_PASSWORD) [ -n "${DSC_DEMO_USER_PASSWORD+x}" ] || DSC_DEMO_USER_PASSWORD=$setting_value ;;
    DSC_DEMO_TLS) [ -n "${DSC_DEMO_TLS+x}" ] || DSC_DEMO_TLS=$setting_value ;;
    DSC_DEMO_ACME_EMAIL) [ -n "${DSC_DEMO_ACME_EMAIL+x}" ] || DSC_DEMO_ACME_EMAIL=$setting_value ;;
    DSC_DEMO_COMPANIES) [ -n "${DSC_DEMO_COMPANIES+x}" ] || DSC_DEMO_COMPANIES=$setting_value ;;
    *) printf '[warn] %s: unknown setting %s\n' "$DEMO_SETTINGS_FILE" "$setting_name" >&2 ;;
  esac
}

# Loads the settings, checks them, and derives the host names. Returns 1 on a setting that the
# deployment cannot be rendered with.
demo_load_settings() {
  if [ -f "$DEMO_SETTINGS_FILE" ]; then
    while IFS= read -r setting_line || [ -n "$setting_line" ]; do
      case "$setting_line" in
        ''|'#'*) continue ;;
        *=*) demo_setting_from_file "${setting_line%%=*}" "${setting_line#*=}" ;;
        *) printf '[warn] %s: ignoring line without "=": %s\n' "$DEMO_SETTINGS_FILE" "$setting_line" >&2 ;;
      esac
    done <"$DEMO_SETTINGS_FILE"
  fi

  : "${DSC_DEMO_BASE_DOMAIN:=$DEMO_LAPTOP_DOMAIN}"
  : "${DSC_DEMO_USER_PASSWORD:=$DEMO_LAPTOP_PASSWORD}"
  : "${DSC_DEMO_TLS:=acme}"
  : "${DSC_DEMO_ACME_EMAIL:=}"
  : "${DSC_DEMO_COMPANIES:=5}"

  # The domain ends up in YAML, JSON, sed expressions and a CoreDNS regex, and the password in
  # JSON inside YAML. Both are held to characters that mean nothing in any of them.
  if ! printf '%s\n' "$DSC_DEMO_BASE_DOMAIN" |
    grep -Eq '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$'; then
    printf '[error] DSC_DEMO_BASE_DOMAIN must be a lower-case DNS name such as demo.example.com, not "%s".\n' \
      "$DSC_DEMO_BASE_DOMAIN" >&2
    return 1
  fi
  if ! printf '%s\n' "$DSC_DEMO_USER_PASSWORD" | grep -Eq '^[A-Za-z0-9._-]+$'; then
    printf '[error] DSC_DEMO_USER_PASSWORD may only contain letters, digits, ".", "_" and "-".\n' >&2
    return 1
  fi
  case "$DSC_DEMO_TLS" in
    acme|internal) ;;
    *)
      printf '[error] DSC_DEMO_TLS must be "acme" or "internal", not "%s".\n' "$DSC_DEMO_TLS" >&2
      return 1
      ;;
  esac

  if ! printf '%s\n' "$DSC_DEMO_COMPANIES" | grep -Eq '^([0-9]|[1-4][0-9]|50)$'; then
    printf '[error] DSC_DEMO_COMPANIES must be a number from 0 to 50, not "%s".\n' "$DSC_DEMO_COMPANIES" >&2
    return 1
  fi

  # The Java seed reads the first two, demo/vm/render.sh the first four.
  export DSC_DEMO_BASE_DOMAIN DSC_DEMO_USER_PASSWORD DSC_DEMO_TLS DSC_DEMO_ACME_EMAIL

  # The six hosts a person's browser opens. On the laptop the verifier keeps its made-up name,
  # which only resolves through Squid; under a public domain it gets a real one.
  DEMO_MARKETPLACE_HOST="marketplace.$DSC_DEMO_BASE_DOMAIN"
  DEMO_PORTAL_HOST="energy-insights.$DSC_DEMO_BASE_DOMAIN"
  DEMO_WALLET_HOST="browser-wallet.$DSC_DEMO_BASE_DOMAIN"
  DEMO_KEYCLOAK_CONSUMER_HOST="keycloak-consumer.$DSC_DEMO_BASE_DOMAIN"
  DEMO_KEYCLOAK_PROVIDER_HOST="keycloak-provider.$DSC_DEMO_BASE_DOMAIN"
  if [ "$DSC_DEMO_BASE_DOMAIN" = "$DEMO_LAPTOP_DOMAIN" ]; then
    DEMO_PUBLIC=false
    DEMO_VERIFIER_HOST="verifier.mp-operations.org"
  else
    DEMO_PUBLIC=true
    DEMO_VERIFIER_HOST="verifier.$DSC_DEMO_BASE_DOMAIN"
  fi
  DEMO_PUBLIC_HOSTS="$DEMO_MARKETPLACE_HOST $DEMO_PORTAL_HOST $DEMO_WALLET_HOST $DEMO_VERIFIER_HOST $DEMO_KEYCLOAK_CONSUMER_HOST $DEMO_KEYCLOAK_PROVIDER_HOST"
}
