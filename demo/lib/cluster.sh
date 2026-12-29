# What the connector expects to find in a cluster: a web server, certificates and database operators.
# shellcheck shell=bash

# chart RELEASE NAMESPACE CHART [HELM-OPTIONS...] installs a chart, or brings it up to date.
chart() {
  local release=$1 namespace=$2 name=$3 output
  shift 3
  output=$(helm upgrade "$release" "$name" --install --namespace "$namespace" --create-namespace "$@" 2>&1) ||
    fail "Helm could not install $release: $output"
}

install_cluster_services() {
  step "Setting up the cluster"
  info "web server and names"
  fill "$HERE/cluster/traefik.yaml" | kubectl apply -f - >/dev/null
  if fill "$HERE/cluster/dns.yaml" | kubectl apply -f - | grep -qv unchanged; then
    # by itself, the DNS server would take a minute or two to notice
    kubectl -n kube-system rollout restart deployment/coredns >/dev/null
    kubectl -n kube-system rollout status deployment/coredns --timeout=10m >/dev/null
  fi

  info "certificates"
  chart cert-manager cert-manager oci://quay.io/jetstack/charts/cert-manager --version "$CERT_MANAGER_VERSION" \
    --set crds.enabled=true --wait --timeout 10m
  fill "$HERE/cluster/keys.yaml" | kubectl apply -f - >/dev/null
  if [ "$DEMO_CERTIFICATES" = private ]; then
    chart trust-manager cert-manager oci://quay.io/jetstack/charts/trust-manager --version "$TRUST_MANAGER_VERSION" \
      --wait --timeout 10m
  fi
  fill "$HERE/cluster/certificates-$DEMO_CERTIFICATES.yaml" | kubectl apply -f - >/dev/null
  kubectl wait --for=condition=Ready clusterissuer/demo-keys clusterissuer/demo-tls --timeout=2m >/dev/null

  info "database operators"
  # A first setup downloads the databases while the operator waits for them. It would give up after
  # ten minutes, and try again only after half an hour.
  chart postgres-operator operators postgres-operator --version "$POSTGRES_OPERATOR_VERSION" \
    --repo https://opensource.zalando.com/postgres-operator/charts/postgres-operator --wait --timeout 10m \
    --set configTimeouts.pod_label_wait_timeout=1h --set configTimeouts.resource_check_timeout=1h
  chart mongo-operator operators community-operator --version "$MONGODB_OPERATOR_VERSION" \
    --repo https://mongodb.github.io/helm-charts --set operator.watchNamespace='*' --wait --timeout 10m
}
