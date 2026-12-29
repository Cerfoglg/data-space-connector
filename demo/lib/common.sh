# Messages, settings and placeholders. Used by all other parts of demo.sh.
# shellcheck shell=bash

export KUBECONFIG=/etc/rancher/k3s/k3s.yaml
# where k3s and Helm are installed, which sudo leaves out on some systems
export PATH=$PATH:/usr/local/bin

if [ -t 1 ]; then
  BOLD=$'\e[1m' RESET=$'\e[0m'
else
  BOLD='' RESET=''
fi

step() { printf '\n%s%s%s\n' "$BOLD" "$*" "$RESET"; }
info() { printf '  %s\n' "$*"; }
warn() { printf '  Warning: %s\n' "$*" >&2; }
fail() {
  printf '\nError: %s\n' "$*" >&2
  exit 1
}

confirm() {
  printf '%s\nContinue? [y/N] ' "$1"
  local answer
  read -r answer || answer=
  [ "$answer" = y ] || [ "$answer" = Y ] || fail "Stopped. Nothing was changed."
}

load_settings() {
  [ -f "$HERE/demo.env" ] || fail "There is no demo.env yet. Copy demo.env.example to demo.env and enter your domain."
  # shellcheck source=/dev/null
  . "$HERE/versions.env"
  # shellcheck source=/dev/null
  . "$HERE/demo.env"

  : "${DEMO_DOMAIN:=}" "${DEMO_EMAIL:=}" "${DEMO_CERTIFICATES:=letsencrypt}"
  printf '%s' "$DEMO_DOMAIN" | grep -Eq '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$' ||
    fail "DEMO_DOMAIN in demo.env must be a domain name in lower case, such as demo.example.org."
  # the longest name of the demo goes into a certificate, where 64 characters are the limit
  [ ${#DEMO_DOMAIN} -le 40 ] || fail "DEMO_DOMAIN in demo.env is too long. Use at most 40 characters."
  case "$DEMO_CERTIFICATES" in
    letsencrypt)
      case "$DEMO_DOMAIN" in
        *example.org | *example.com) fail "Enter your own domain in demo.env." ;;
      esac
      case "$DEMO_EMAIL" in
        '' | *@example.org | *@example.com) fail "Enter your email address in demo.env. Let's Encrypt asks for one." ;;
        *@*.*) ;;
        *) fail "DEMO_EMAIL in demo.env is not an email address." ;;
      esac
      ;;
    private) ;;
    *) fail "DEMO_CERTIFICATES in demo.env must be letsencrypt or private." ;;
  esac
}

# The public names of the demo.
hosts() {
  local name
  echo "$DEMO_DOMAIN"
  for name in wallet marketplace marketplace-verifier companies provider provider-verifier provider-data provider-contracts trust-anchor; do
    echo "$name.$DEMO_DOMAIN"
  done
}

# fill FILE prints a file with the settings in place of its <placeholders>.
fill() {
  local filled
  filled=$(sed -e "s|<domain>|$DEMO_DOMAIN|g" -e "s|<domain-as-regex>|${DEMO_DOMAIN//./\\\\.}|g" -e "s|<email>|$DEMO_EMAIL|g" "$1")
  if printf '%s\n' "$filled" | grep -vE '^ *#' | grep -E '<[a-z-]+>' >&2; then
    fail "$1 has a placeholder that nobody filled in, see above."
  fi
  printf '%s\n' "$filled"
}
