#!/usr/bin/env bash

# Runs the demo on a machine other people reach over the internet: the cluster of
# demo/local-demo.sh, deployed for a public domain, behind an edge proxy that publishes only the
# hosts a browser opens. demo/VM.md is the runbook. Keep this compatible with Bash 3.2.

set -u
set -o pipefail

SCRIPT_DIR=$(CDPATH= cd "$(dirname "$0")" && pwd -P)
STATE_DIR="$SCRIPT_DIR/.state"
EDGE_DIR="$STATE_DIR/edge"
EDGE_CONTAINER="dsc-demo-edge"
EDGE_IMAGE="caddy:2.11"
# where the cluster's ingress controller listens on this machine, see deploy.portAddress in pom.xml
EDGE_UPSTREAM="127.0.0.1:8443"
PROXY_URL="http://127.0.0.1:8888"
REALM="test-realm"
# how long a public certificate authority may take for the six certificates
EDGE_CERTIFICATE_TIMEOUT=180

# shellcheck source=demo/demo-settings.sh
. "$SCRIPT_DIR/demo-settings.sh"

CHECK_ERRORS=0

usage() {
  cat <<'EOF'
Usage: demo/vm-demo.sh <command> [options]

Commands:
  init DOMAIN [--tls acme|internal] [--email ADDRESS]
                      Write demo/vm.env for DOMAIN, with a generated password
                      for the demo accounts
  doctor              Check the settings, the DNS names, the edge's ports, and
                      the prerequisites of the cluster
  up                  Deploy the cluster, seed the Marketplace, provide the
                      visitor companies, start the edge proxy, and check the
                      result
  edge up|down|status|logs
                      Manage the edge proxy alone; its certificates are kept
  check               Verify what the edge publishes and what it refuses
  urls                Print what to hand to the people who try the demo
  status              Show the cluster, the edge proxy, and the URLs
  down [--purge-cache]
                      Stop the edge proxy and remove the cluster
  help                Show this help

Everything else is done with the laptop's own commands, which read the same
demo/vm.env: demo/demo-companies.sh and demo/demo-accounts.sh (add, list,
remove), demo/local-demo.sh (logs, status) and demo/marketplace-demo.sh
(check, portal-prepare --reset, portal-after).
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

fail() {
  CHECK_ERRORS=$((CHECK_ERRORS + 1))
  printf '[fail] %s\n' "$*" >&2
}

error() {
  printf '[error] %s\n' "$*" >&2
}

require_public_settings() {
  if ! demo_load_settings; then
    return 1
  fi
  if [ "$DEMO_PUBLIC" != true ]; then
    error "No public domain is configured. Run 'demo/vm-demo.sh init <domain>' first."
    return 1
  fi
}

cmd_init() {
  domain=""
  tls="acme"
  email=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --tls)
        tls=${2:-}
        shift 2 || { error "--tls needs a value"; return 2; }
        ;;
      --email)
        email=${2:-}
        shift 2 || { error "--email needs a value"; return 2; }
        ;;
      -*)
        error "Unknown option: $1"
        return 2
        ;;
      *)
        if [ -n "$domain" ]; then
          error "Usage: demo/vm-demo.sh init DOMAIN [--tls acme|internal] [--email ADDRESS]"
          return 2
        fi
        domain=$1
        shift
        ;;
    esac
  done
  if [ -z "$domain" ]; then
    error "Usage: demo/vm-demo.sh init DOMAIN [--tls acme|internal] [--email ADDRESS]"
    return 2
  fi
  if [ -e "$DEMO_SETTINGS_FILE" ]; then
    error "$DEMO_SETTINGS_FILE already exists. Edit it, or remove it to start over."
    return 1
  fi
  if ! command -v openssl >/dev/null 2>&1; then
    error "openssl is required to generate the accounts' password."
    return 1
  fi
  if ! printf '%s\n' "$email" | grep -Eq '^([^[:space:]@]+@[^[:space:]@]+)?$'; then
    error "--email is not an email address: $email"
    return 2
  fi

  # checked the way every later command checks them, before anything is written
  if ! (
    DSC_DEMO_BASE_DOMAIN=$domain
    DSC_DEMO_TLS=$tls
    DSC_DEMO_USER_PASSWORD=placeholder
    DEMO_SETTINGS_FILE=/dev/null
    demo_load_settings
  ); then
    return 2
  fi
  if [ "$domain" = "$DEMO_LAPTOP_DOMAIN" ]; then
    error "$domain is the laptop's own domain; nobody else can reach it."
    return 2
  fi

  (
    umask 077
    {
      printf '# Settings of the demo on this machine, see demo/VM.md. Read by demo/vm-demo.sh,\n'
      printf '# demo/local-demo.sh and demo/marketplace-demo.sh. Changing the domain or the password\n'
      printf '# takes a new cluster: demo/vm-demo.sh down, then up.\n'
      printf 'DSC_DEMO_BASE_DOMAIN=%s\n' "$domain"
      printf 'DSC_DEMO_USER_PASSWORD=%s\n' "$(openssl rand -hex 12)"
      printf 'DSC_DEMO_TLS=%s\n' "$tls"
      printf 'DSC_DEMO_ACME_EMAIL=%s\n' "$email"
      printf '# Visitor companies that "up" provides, one per person who tries the demo.\n'
      printf 'DSC_DEMO_COMPANIES=5\n'
    } >"$DEMO_SETTINGS_FILE"
  ) || {
    error "Could not write $DEMO_SETTINGS_FILE."
    return 1
  }
  ok "Wrote $DEMO_SETTINGS_FILE for $domain."
  info "Next: demo/vm-demo.sh doctor"
}

# Prints the addresses a name resolves to, on one line.
resolve_host() {
  if command -v getent >/dev/null 2>&1; then
    getent ahosts "$1" 2>/dev/null | awk '{ print $1 }' | sort -u | tr '\n' ' '
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c '
import socket, sys
try:
    print(" ".join(sorted({info[4][0] for info in socket.getaddrinfo(sys.argv[1], 443)})))
except OSError:
    pass' "$1" 2>/dev/null
  fi
}

port_listener() {
  if command -v ss >/dev/null 2>&1; then
    ss -ltnH 2>/dev/null | awk -v suffix=":$1" '$4 ~ (suffix "$") { print $4; exit }'
  elif command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"$1" -sTCP:LISTEN 2>/dev/null | awk 'NR == 2 { print $1; exit }'
  fi
}

edge_is_running() {
  [ "$(docker inspect -f '{{.State.Running}}' "$EDGE_CONTAINER" 2>/dev/null || true)" = true ]
}

cmd_doctor() {
  require_public_settings || return 1
  CHECK_ERRORS=0
  info "Public domain: $DSC_DEMO_BASE_DOMAIN, certificates: $DSC_DEMO_TLS"

  if [ "$DSC_DEMO_USER_PASSWORD" = "$DEMO_LAPTOP_PASSWORD" ]; then
    fail "DSC_DEMO_USER_PASSWORD is the laptop's well-known password; anybody could sign in as the demo accounts."
  else
    ok "The demo accounts have a password of their own"
  fi

  if ! command -v docker >/dev/null 2>&1 || ! docker info >/dev/null 2>&1; then
    fail "Docker is not reachable; the edge proxy and the cluster both need it."
  fi

  for port in 80 443; do
    listener=$(port_listener "$port")
    if [ -z "$listener" ] || edge_is_running; then
      ok "TCP port $port is available to the edge proxy"
    else
      fail "TCP port $port is in use ($listener); the edge proxy needs it."
    fi
  done

  # One wildcard record is enough: every public host is a single label below the domain.
  addresses=""
  for host in $DEMO_PUBLIC_HOSTS; do
    resolved=$(resolve_host "$host")
    if [ -z "$resolved" ]; then
      if [ "$DSC_DEMO_TLS" = acme ]; then
        fail "$host does not resolve; create a DNS record *.$DSC_DEMO_BASE_DOMAIN for this machine's public address."
      else
        warn "$host does not resolve here; browsers need it to."
      fi
    else
      ok "$host resolves to $resolved"
      addresses="$addresses$resolved
"
    fi
  done
  if [ "$(printf '%s' "$addresses" | sort -u | grep -c .)" -gt 1 ]; then
    warn "The public hosts resolve to different addresses; all of them have to reach this machine."
  fi

  if [ "$CHECK_ERRORS" -gt 0 ]; then
    error "$CHECK_ERRORS problem(s) with the public setup."
    return 1
  fi
  # the cluster's own doctor is for the time before a run: it wants the ports and the name free
  if [ -n "$(docker ps -q -f name='^k3s-maven-plugin$' 2>/dev/null)" ]; then
    info "The cluster is running; skipping the checks that need its ports to be free."
    return 0
  fi
  "$SCRIPT_DIR/local-demo.sh" doctor
}

# The edge is the only thing that listens on a public interface. It serves the six hosts of
# DEMO_PUBLIC_HOSTS and nothing else: host routing in the cluster's own ingress controller is not
# access control, and behind it are the policy, trust, catalogue and management APIs without any.
write_caddyfile() {
  mkdir -p "$EDGE_DIR/data" "$EDGE_DIR/config" || return 1
  # the certificates' keys and the certificate authority account end up in here
  chmod 700 "$EDGE_DIR" || return 1
  {
    printf '# Written by demo/vm-demo.sh; changes are lost with the next "edge up".\n'
    printf '{\n\tadmin off\n'
    if [ -n "$DSC_DEMO_ACME_EMAIL" ]; then
      printf '\temail %s\n' "$DSC_DEMO_ACME_EMAIL"
    fi
    if [ "$DSC_DEMO_TLS" = internal ]; then
      printf '\tlocal_certs\n'
    fi
    printf '}\n\n'
    # The ingress controller picks the service by host name and presents a certificate of the
    # demo CA, which nothing outside the cluster trusts; the hop never leaves this machine.
    printf '(cluster) {\n'
    printf '\treverse_proxy https://%s {\n' "$EDGE_UPSTREAM"
    printf '\t\theader_up Host {host}\n'
    printf '\t\ttransport http {\n'
    printf '\t\t\ttls_insecure_skip_verify\n'
    printf '\t\t\ttls_server_name {host}\n'
    printf '\t\t}\n\t}\n}\n\n'
    printf '%s, %s, %s, %s {\n\timport cluster\n}\n\n' \
      "$DEMO_MARKETPLACE_HOST" "$DEMO_PORTAL_HOST" "$DEMO_WALLET_HOST" "$DEMO_VERIFIER_HOST"
    # Of the Keycloaks only the pages a person signs in and out on, and their static files. The
    # realm's token and credential endpoints stay inside: the realm values in this repository
    # carry the secrets of service accounts, and only the cluster's own services call them. No
    # admin console, admin API, account pages or master realm either.
    printf '%s, %s {\n' "$DEMO_KEYCLOAK_CONSUMER_HOST" "$DEMO_KEYCLOAK_PROVIDER_HOST"
    # Caddy decodes and tidies a path before it compares it, and forwards it as it was typed. Keycloak
    # reads "/realms/master/account/..%2f..%2f<allowed path>" as an account page, so a path that
    # would read differently after tidying is refused; none of the pages has one.
    plain='not vars_regexp {http.request.orig_uri} ^[^?]*(%|;|//|/\.)'
    printf '\t@signin {\n\t\tpath /realms/%s/protocol/openid-connect/auth /realms/%s/protocol/openid-connect/logout /realms/%s/protocol/openid-connect/logout/* /realms/%s/login-actions/* /resources/*\n\t\t%s\n\t}\n' \
      "$REALM" "$REALM" "$REALM" "$REALM" "$plain"
    printf '\thandle @signin {\n\t\timport cluster\n\t}\n'
    # The same pages of the visitor companies (demo/demo-companies.sh), which come and go while the
    # edge runs. The number and the page names leave no room for another path.
    printf '\t@visitor {\n\t\tpath_regexp %s\n\t\t%s\n\t}\n' \
      '^/realms/visitor-[1-9][0-9]{0,3}/(protocol/openid-connect/(auth|logout|logout/[a-z-]+)|login-actions/[a-z-]+)$' "$plain"
    printf '\thandle @visitor {\n\t\timport cluster\n\t}\n'
    printf '\thandle {\n\t\trespond "This page of the sign-in service is not published. Accounts for this demo are handed out by its operators." 404\n\t}\n}\n'
  } >"$EDGE_DIR/Caddyfile"
}

edge_up() {
  if ! command -v docker >/dev/null 2>&1; then
    error "Docker is required for the edge proxy."
    return 1
  fi
  write_caddyfile || {
    error "Could not write $EDGE_DIR/Caddyfile."
    return 1
  }
  if ! docker run --rm -v "$EDGE_DIR/Caddyfile:/etc/caddy/Caddyfile:ro" "$EDGE_IMAGE" \
    caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1; then
    error "The edge proxy rejects its configuration: $EDGE_DIR/Caddyfile"
    return 1
  fi
  docker rm -f "$EDGE_CONTAINER" >/dev/null 2>&1 || true
  # Host networking: the proxy listens on this machine's ports 80 and 443 and reaches the cluster
  # on the loopback interface. Certificates and the ACME account live in the state directory, so
  # a new cluster does not ask the certificate authority again.
  if ! docker run --detach --name "$EDGE_CONTAINER" --restart unless-stopped --network host \
    --user "$(id -u):$(id -g)" \
    -v "$EDGE_DIR/Caddyfile:/etc/caddy/Caddyfile:ro" \
    -v "$EDGE_DIR/data:/data" -v "$EDGE_DIR/config:/config" \
    "$EDGE_IMAGE" >/dev/null; then
    error "Could not start the edge proxy."
    return 1
  fi
  sleep 2
  if ! edge_is_running; then
    error "The edge proxy stopped right away:"
    docker logs --tail 20 "$EDGE_CONTAINER" >&2 || true
    return 1
  fi
  edge_wait || return 1
  ok "Edge proxy is running for $DSC_DEMO_BASE_DOMAIN ($DSC_DEMO_TLS certificates)."
}

edge_down() {
  if docker rm -f "$EDGE_CONTAINER" >/dev/null 2>&1; then
    ok "Edge proxy removed; its certificates stay in $EDGE_DIR/data."
  else
    info "No edge proxy to remove."
  fi
}

edge_status() {
  if edge_is_running; then
    ok "Edge proxy is running ($(docker inspect -f '{{.Config.Image}}, up since {{.State.StartedAt}}' "$EDGE_CONTAINER" 2>/dev/null))"
  else
    warn "Edge proxy is not running; nobody outside this machine reaches the demo."
    return 1
  fi
}

cmd_edge() {
  require_public_settings || return 1
  case "${1:-}" in
    up) edge_up ;;
    down) edge_down ;;
    status) edge_status ;;
    logs) docker logs --tail "${2:-100}" "$EDGE_CONTAINER" ;;
    *)
      error "Usage: demo/vm-demo.sh edge up|down|status|logs"
      return 2
      ;;
  esac
}

# Asks the edge on this machine, whatever the public DNS says: the answer does not depend on the
# record having spread, or on this network letting a machine reach its own public address. The
# path is sent as written, so that a check can try one that a browser would tidy up first.
edge_status_code() {
  edge_host=$1
  edge_path=$2
  set -- --silent --output /dev/null --write-out '%{http_code}' --connect-timeout 5 --max-time 30 \
    --noproxy '*' --path-as-is --resolve "$edge_host:443:127.0.0.1"
  if [ "$DSC_DEMO_TLS" = internal ]; then
    set -- "$@" --insecure
  fi
  curl "$@" "https://$edge_host$edge_path" 2>/dev/null || true
}

# A public certificate authority takes some seconds per host, and until a host has its certificate
# a connection to it fails. Waits until all six accept one.
edge_wait() {
  announced=false
  deadline=$(($(date '+%s') + EDGE_CERTIFICATE_TIMEOUT))
  while :; do
    pending=""
    for host in $DEMO_PUBLIC_HOSTS; do
      case "$(edge_status_code "$host" /)" in
        ''|000) pending="$pending $host" ;;
      esac
    done
    if [ -z "$pending" ]; then
      return 0
    fi
    if [ "$(date '+%s')" -ge "$deadline" ]; then
      break
    fi
    if [ "$announced" = false ]; then
      info "Waiting up to $EDGE_CERTIFICATE_TIMEOUT seconds for the edge proxy's certificates."
      announced=true
    fi
    sleep 5
  done
  error "The edge proxy has no certificate for:$pending"
  error "Usually the DNS record does not point at this machine yet, or TCP 80 and 443 are closed. Its last lines:"
  docker logs --tail 15 "$EDGE_CONTAINER" >&2 || true
  return 1
}

# Fails unless the edge refuses the path: neither a page nor a redirect to one.
expect_refused() {
  description=$1
  actual=$(edge_status_code "$2" "$3")
  case "$actual" in
    4??) ok "$description" ;;
    *) fail "$description (HTTP ${actual:-none} from https://$2$3)" ;;
  esac
}

expect_status() {
  description=$1
  expected=$2
  actual=$(edge_status_code "$3" "$4")
  if [ "$actual" = "$expected" ]; then
    ok "$description"
  else
    fail "$description (HTTP ${actual:-none} from https://$3$4, expected $expected)"
  fi
}

cmd_check() {
  require_public_settings || return 1
  CHECK_ERRORS=0
  for command_name in curl jq; do
    if ! command -v "$command_name" >/dev/null 2>&1; then
      error "$command_name is required by the check."
      return 1
    fi
  done
  edge_status || return 1
  edge_wait || return 1

  expect_status "Marketplace is published" 200 "$DEMO_MARKETPLACE_HOST" /
  expect_status "Energy Insights portal is published" 200 "$DEMO_PORTAL_HOST" /health
  expect_status "Browser wallet is published" 200 "$DEMO_WALLET_HOST" /health
  expect_status "Verifier is published" 200 "$DEMO_VERIFIER_HOST" /health
  # A visitor company's login is a realm of the buyer's Keycloak. One stands for all of them: the
  # edge knows them by the pattern of their name.
  visitor_realm=$("$SCRIPT_DIR/demo-companies.sh" list 2>/dev/null | awk '/ in the demo/ { print $1; exit }')
  if [ -z "$visitor_realm" ]; then
    info "There are no visitor companies; their sign-in pages are not checked."
  fi
  for page in "$DEMO_KEYCLOAK_CONSUMER_HOST $REALM" "$DEMO_KEYCLOAK_PROVIDER_HOST $REALM" \
    ${visitor_realm:+"$DEMO_KEYCLOAK_CONSUMER_HOST $visitor_realm"}; do
    keycloak=${page% *}
    realm=${page#* }
    # the request the browser wallet sends a person's browser to Keycloak with
    sign_in="/realms/$realm/protocol/openid-connect/auth?client_id=browser-wallet&response_type=code&scope=openid&redirect_uri=https%3A%2F%2F$DEMO_WALLET_HOST%2Fcallback&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256"
    expect_status "$keycloak shows the sign-in page of $realm" 200 "$keycloak" "$sign_in"
    expect_refused "$keycloak hides its admin console" "$keycloak" /admin/master/console/
    expect_refused "$keycloak hides its master realm" "$keycloak" /realms/master/.well-known/openid-configuration
    expect_refused "$keycloak hides the description of $realm" "$keycloak" "/realms/$realm/.well-known/openid-configuration"
    expect_refused "$keycloak hides the token endpoint of $realm" "$keycloak" "/realms/$realm/protocol/openid-connect/token"
    expect_refused "$keycloak hides the account pages of $realm" "$keycloak" "/realms/$realm/account/"
    # The allowlist is by path, so a path that reads as allowed and means something else must not
    # get through either.
    for detour in \
      "/resources/../admin/master/console/" \
      "/resources/%2e%2e/admin/master/console/" \
      "/resources/..%2fadmin/master/console/" \
      "/resources/..;/admin/master/console/" \
      "//admin/master/console/" \
      "/realms/$realm/login-actions/../../master/.well-known/openid-configuration" \
      "/realms/$realm/login-actions/%2e%2e/protocol/openid-connect/token" \
      "/realms/$realm/login-actions/..;/protocol/openid-connect/certs" \
      "/realms/master/account/..%2f..%2f$realm/login-actions/authenticate" \
      "/realms/master/account/..%2f..%2f..%2fresources/x" \
      "/admin/master/console/..%2f..%2f..%2frealms/$realm/protocol/openid-connect/auth" \
      "/realms/visitor-1/../master/protocol/openid-connect/auth" \
      "/realms/visitor-1%2f..%2fmaster/protocol/openid-connect/auth" \
      "/realms/visitor-1;/protocol/openid-connect/auth" \
      "/realms/visitor-x/protocol/openid-connect/auth" \
      "/realms/visitor-1/login-actions/authenticate%2f..%2f..%2faccount"; do
      expect_refused "$keycloak refuses the detour $detour" "$keycloak" "$detour"
    done
  done

  # A sign-in only works when Keycloak names itself the way the browser reaches it. Its own
  # description of itself is not published, so this one question goes through Squid.
  issuer=$(curl --silent --insecure --connect-timeout 5 --max-time 30 --noproxy '' --proxy "$PROXY_URL" \
    "https://$DEMO_KEYCLOAK_CONSUMER_HOST/realms/$REALM/.well-known/openid-configuration" 2>/dev/null |
    jq -r '.issuer // empty' 2>/dev/null || true)
  if [ "$issuer" = "https://$DEMO_KEYCLOAK_CONSUMER_HOST/realms/$REALM" ]; then
    ok "Keycloak names itself by its public address"
  else
    fail "Keycloak names itself ${issuer:-nothing}, not https://$DEMO_KEYCLOAK_CONSUMER_HOST/realms/$REALM (was the cluster deployed for another domain?)"
  fi

  # The rest of the cluster must stay out of reach: asked for by name, and asked for through a
  # published host's connection.
  internal_host="pap-provider.$DEMO_LAPTOP_DOMAIN"
  if [ -z "$(curl --silent --insecure --output /dev/null --write-out '%{http_code}' --connect-timeout 5 --max-time 15 \
    --noproxy '*' --resolve "$internal_host:443:127.0.0.1" "https://$internal_host/policy" 2>/dev/null | grep -v '^000$')" ]; then
    ok "The edge refuses hosts it does not publish"
  else
    fail "The edge answers for $internal_host, which must not be public"
  fi
  set -- --silent --insecure --connect-timeout 5 --max-time 15 --noproxy '*' \
    --resolve "$DEMO_MARKETPLACE_HOST:443:127.0.0.1" --header "Host: $internal_host"
  smuggled=$(curl "$@" "https://$DEMO_MARKETPLACE_HOST/policy" 2>/dev/null || true)
  if [ -z "$smuggled" ]; then
    ok "The edge does not forward another host's name over a published connection"
  else
    fail "The edge forwarded a request for $internal_host to the cluster"
  fi

  # The cluster's own ports must not listen on a public interface.
  for port in 8080 8443 8888; do
    binding=$(docker port k3s-maven-plugin "$port/tcp" 2>/dev/null | tr '\n' ' ')
    case "$binding" in
      "127.0.0.1:$port ") ok "Cluster port $port is published on the loopback interface only" ;;
      "") warn "Cluster port $port: no cluster container found" ;;
      *) fail "Cluster port $port is published on $binding; redeploy with the public domain configured" ;;
    esac
  done

  if [ "$CHECK_ERRORS" -gt 0 ]; then
    error "$CHECK_ERRORS check(s) failed."
    return 1
  fi
  ok "The edge publishes the demo's six hosts, the sign-in pages of the Keycloaks, and nothing else."
}

cmd_urls() {
  require_public_settings || return 1
  cat <<EOF

For the people who try the demo:
  Marketplace       https://$DEMO_MARKETPLACE_HOST/
  Energy Insights   https://$DEMO_PORTAL_HOST/
  Sign in with "Continue in this browser" on any login page.
  A company per person, which buys and sells on its own:
    demo/demo-companies.sh list --passwords
    demo/demo-companies.sh add
  The two stock companies, which share what their people buy and sell:
    buyer   employee@consumer.org
    seller  employee@provider.org, an administrator of the Marketplace
  Their password is DSC_DEMO_USER_PASSWORD in demo/vm.env. Another person in
  one of them: demo/demo-accounts.sh add <name>@consumer.org

For operators, from their own machine:
  ssh -L 8888:127.0.0.1:8888 <user>@<this machine>
  then a browser with the HTTP proxy 127.0.0.1:8888 reaches every host of the
  demo, the unpublished ones too, e.g. the Keycloak admin consoles:
    https://$DEMO_KEYCLOAK_CONSUMER_HOST/admin/master/console/
    https://$DEMO_KEYCLOAK_PROVIDER_HOST/admin/master/console/
EOF
}

cmd_up() {
  if [ "$#" -ne 0 ]; then
    error "Usage: demo/vm-demo.sh up"
    return 2
  fi
  require_public_settings || return 1
  if [ "$DSC_DEMO_USER_PASSWORD" = "$DEMO_LAPTOP_PASSWORD" ]; then
    error "DSC_DEMO_USER_PASSWORD is the laptop's well-known password. Set another one in $DEMO_SETTINGS_FILE."
    return 1
  fi
  "$SCRIPT_DIR/local-demo.sh" run || return $?
  "$SCRIPT_DIR/marketplace-demo.sh" portal-prepare --reset || return $?
  "$SCRIPT_DIR/demo-companies.sh" sync --at-least "$DSC_DEMO_COMPANIES" || return $?
  edge_up || return $?
  cmd_check || return $?
  cmd_urls
}

cmd_status() {
  require_public_settings || return 1
  "$SCRIPT_DIR/local-demo.sh" status
  edge_status
  cmd_urls
}

cmd_down() {
  require_public_settings || return 1
  edge_down
  "$SCRIPT_DIR/local-demo.sh" down "$@"
}

command_name=${1:-help}
if [ "$#" -gt 0 ]; then
  shift
fi

case "$command_name" in
  init) cmd_init "$@" ;;
  doctor) cmd_doctor "$@" ;;
  up) cmd_up "$@" ;;
  edge) cmd_edge "$@" ;;
  check) cmd_check "$@" ;;
  urls) cmd_urls "$@" ;;
  status) cmd_status "$@" ;;
  down) cmd_down "$@" ;;
  help|-h|--help) usage ;;
  *)
    error "Unknown command: $command_name"
    usage >&2
    exit 2
    ;;
esac
