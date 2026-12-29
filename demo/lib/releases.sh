# The data space itself: one Helm release for every role in it, and one for the demo's own services.
# Each release has a namespace of the same name.
# shellcheck shell=bash

RELEASES=(trust-anchor companies marketplace provider demo)

namespaces() {
  local name
  for name in "${RELEASES[@]}"; do
    printf -- '---\napiVersion: v1\nkind: Namespace\nmetadata:\n  name: %s\n' "$name"
    # tells cluster/certificates-private.yaml where the authority of a rehearsal has to be known
    [ "$DEMO_CERTIFICATES" != private ] || printf '  labels:\n    data-space-demo/rehearsal: "true"\n'
  done
}

# secret NAMESPACE NAME KEY [MORE...] creates a random password, unless it is already there.
secret() {
  local namespace=$1 name=$2 key=$3
  shift 3
  kubectl -n "$namespace" get secret "$name" >/dev/null 2>&1 ||
    kubectl -n "$namespace" create secret generic "$name" --from-literal="$key=$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')" "$@" >/dev/null
}

# release NAME CHART [HELM-OPTIONS...] installs a part of the data space, or brings it up to date.
release() {
  local name=$1 before
  before=$(manifest "$name")
  chart "$name" "$@"
  if [ -n "$before" ] && [ "$before" != "$(manifest "$name")" ]; then
    # several programs read their settings only when they start, and their charts do not restart them
    kubectl -n "$name" get deployments,statefulsets -o jsonpath='{range .items[?(@.metadata.annotations.meta\.helm\.sh/release-name)]}{.kind}/{.metadata.name}{"\n"}{end}' |
      xargs kubectl -n "$name" rollout restart >/dev/null
  fi
}

manifest() { helm get manifest "$1" --namespace "$1" 2>/dev/null </dev/null || true; }

install_releases() {
  step "Installing the data space (the first time, this takes a few minutes)"
  namespaces | kubectl apply -f - >/dev/null
  secret marketplace keystore-password password
  secret marketplace contract-management-client client_secret --from-literal=client_id=contract-management
  secret marketplace mongodb-admin-password password
  secret marketplace mongodb-charging-password password
  secret marketplace mongodb-belp-password password

  info "trust anchor"
  fill "$HERE/values/trust-anchor.yaml" | release trust-anchor "$TRUST_ANCHOR_CHART" --version "$TRUST_ANCHOR_VERSION" -f -
  local role
  for role in companies marketplace provider; do
    info "$role"
    fill "$HERE/values/$role.yaml" | release "$role" "$CONNECTOR_CHART" --version "$CONNECTOR_VERSION" -f -
  done
  info "wallet, guide and company manager"
  release demo "$HERE/apps" --set-string domain="$DEMO_DOMAIN"

  wait_for_certificates
  wait_for_pods
}

# The names with a public certificate. Its status counts only if it is about the current settings.
certified() {
  local ready='{.status.conditions[?(@.type=="Ready")]'
  kubectl get certificates -A -o jsonpath="{range .items[*]}{.metadata.generation} $ready.observedGeneration} $ready.status} {.spec.issuerRef.name} {.spec.dnsNames}{\"\\n\"}{end}" |
    awk '$1 == $2 && $3 == "True" && $4 == "demo-tls"'
}

# The public certificates that were refused, as "NAMESPACE NAME".
refused() {
  kubectl get certificates -A -o jsonpath='{range .items[*]}{.metadata.namespace} {.metadata.name} {.spec.issuerRef.name} {.status.failedIssuanceAttempts}{"\n"}{end}' |
    awk '$3 == "demo-tls" && $4 > 0 { print $1, $2 }'
}

# Names what is missing, because this is the step that depends on the world outside.
wait_for_certificates() {
  step "Waiting for the certificates"
  local namespace name host missing ready _
  # After a refusal, cert-manager waits for an hour or more. Whoever runs setup again has probably
  # solved the problem, so these are requested again at once: their Ingress brings them back.
  refused | while read -r namespace name; do
    kubectl -n "$namespace" delete certificate "$name" >/dev/null
  done
  for _ in $(seq 60); do
    ready=$(certified)
    missing=
    for host in $(hosts); do
      case "$ready" in *"\"$host\""*) ;; *) missing="$missing $host" ;; esac
    done
    [ -n "$missing" ] || return 0
    [ -z "$(refused)" ] || break
    sleep 5
  done
  kubectl get challenges -A -o jsonpath='{range .items[*]}  {.spec.dnsName}: {.status.reason}{"\n"}{end}' >&2 || true
  fail "No certificate for:$missing. Can this machine be reached from the internet on ports 80 and 443? When it can, run setup again."
}

wait_for_pods() {
  step "Waiting for the services to start (the first time, they are downloaded first)"
  # The marketplace's Keycloak issues a credential, the vc-operator fetches it, and only then can
  # contract-management start. Those two look for what they need ever less often, after a slow
  # download only every 16 minutes. As soon as it is there, they are therefore replaced.
  kubectl -n marketplace rollout status statefulset/marketplace-keycloak --timeout=30m >/dev/null ||
    stop_waiting "The marketplace's Keycloak has not started."
  if ! kubectl -n marketplace get secret vc-marketplace-credential >/dev/null 2>&1; then
    kubectl -n marketplace delete pods --selector app.kubernetes.io/name=vc-operator >/dev/null
    kubectl -n marketplace wait secret/vc-marketplace-credential --for=create --timeout=10m >/dev/null ||
      stop_waiting "The marketplace has not started: it waits for its credential, which deployment/marketplace-vc-operator fetches."
  fi
  kubectl -n marketplace delete pods --selector app.kubernetes.io/name=contract-management --field-selector status.phase=Pending >/dev/null

  local release workload
  for release in "${RELEASES[@]}"; do
    info "$release"
    for workload in $(kubectl -n "$release" get deployments,statefulsets -o name); do
      # the database operators replace pods themselves, which "rollout status" cannot follow
      if [ "$(kubectl -n "$release" get "$workload" -o jsonpath='{.spec.updateStrategy.type}')" = OnDelete ]; then
        kubectl -n "$release" wait "$workload" --for=jsonpath='{.status.readyReplicas}'=1 --timeout=15m >/dev/null
      else
        kubectl -n "$release" rollout status "$workload" --timeout=15m >/dev/null
      fi || stop_waiting "$workload in the namespace $release has not started."
    done
  done
}

# stop_waiting WHAT names everything that does not run, and stops.
stop_waiting() {
  echo >&2
  list_releases >&2 || true
  fail "$1 ContainerCreating and PodInitializing usually mean that a program is still being downloaded. In this case, run setup again a little later, and it continues from here."
}

# manager ARGUMENTS... runs a command of the company manager, apps/src/manager/cli.js.
manager() { kubectl -n demo exec deployment/company-manager -- node /app/manager/cli.js "$@"; }

prepare_data_space() {
  step "Filling the data space"
  manager prepare
  manager ready-made
  # the marketplace's first page counts the offers when it starts, and then once a day
  if kubectl -n demo exec deployment/company-manager -- wget -qO- http://marketplace-biz-ecosystem-logic-proxy.marketplace:8004/stats | grep -q '"services":\[\]'; then
    kubectl -n marketplace rollout restart statefulset/marketplace-biz-ecosystem-logic-proxy >/dev/null
    # by itself, it would take half a minute to stop
    kubectl -n marketplace delete pod marketplace-biz-ecosystem-logic-proxy-0 --grace-period=1 >/dev/null
    kubectl -n marketplace rollout status statefulset/marketplace-biz-ecosystem-logic-proxy --timeout=5m >/dev/null
  fi
}

# Names the pods of a release that do not run, and why. Right after a reboot, the cluster still
# repeats what it knew before, so a program counts only if it has started since then.
not_running() {
  local columns=NAME:.metadata.name,PHASE:.status.phase
  columns+=',READY:.status.containerStatuses[*].ready'
  columns+=',STARTED:.status.containerStatuses[*].state.running.startedAt'
  columns+=',REASON:.status.containerStatuses[*].state.waiting.reason'
  kubectl -n "$1" get pods --no-headers -o "custom-columns=$columns" 2>/dev/null |
    awk -v booted="$(date -u -d "$(ps -o etimes= -p 1) seconds ago" +%FT%TZ)" '
      $2 == "Succeeded" { next }
      { count = split($4, started, ","); old = 0; for (i = 1; i <= count; i++) if (started[i] < booted) old = 1 }
      old || $3 !~ /^true(,true)*$/ { print $1 " (" ($5 == "<none>" ? "starting" : $5) ")" }'
}

# Prints for each release whether it runs, and fails if one does not.
list_releases() {
  local release waiting bad=0
  for release in "${RELEASES[@]}"; do
    waiting=$(not_running "$release")
    if [ -z "$(kubectl -n "$release" get pods --no-headers 2>/dev/null)" ]; then
      info "$release: not installed"
      bad=1
    elif [ -n "$waiting" ]; then
      info "$release: not ready: $(echo "$waiting" | paste -sd ' ')"
      bad=1
    else
      info "$release: running"
    fi
  done
  return $bad
}

show_status() {
  kubectl get --raw /readyz >/dev/null 2>&1 || fail "k3s does not answer. After a reboot it takes a moment. Otherwise, look at: systemctl status k3s"
  local bad=0
  list_releases || bad=1
  cat <<TEXT

  Guide for visitors   https://$DEMO_DOMAIN
  Marketplace          https://marketplace.$DEMO_DOMAIN

  Add a test company with: ./demo.sh company add "Acme Energy"
TEXT
  return $bad
}

# Deletes the data space with all its data, but keeps the keys and certificates of the releases, of
# which Let's Encrypt issues only a few per week.
remove_releases() {
  step "Removing the data space"
  local release
  # The databases stop first. Their operator would stop them too, but it sometimes misses that one has
  # stopped, and then does nothing else for ten minutes.
  for release in "${RELEASES[@]}"; do
    kubectl -n "$release" delete statefulsets,pods --selector application=spilo --grace-period=1 >/dev/null
  done
  for release in "${RELEASES[@]}"; do
    info "$release"
    helm uninstall "$release" --namespace "$release" --ignore-not-found >/dev/null
  done
  info "data and passwords"
  # what the company manager made, which belongs to no release
  kubectl -n companies delete ingresses,certificates,secrets --selector data-space-demo/company >/dev/null
  for release in "${RELEASES[@]}"; do
    kubectl -n "$release" delete statefulsets --all --wait=false >/dev/null
    # nobody needs to close files in good order that are deleted next
    kubectl -n "$release" delete pods --all --grace-period=1 >/dev/null
    kubectl -n "$release" delete persistentvolumeclaims --all --timeout=3m >/dev/null
    kubectl -n "$release" delete secrets --field-selector type!=kubernetes.io/tls >/dev/null
  done
}
