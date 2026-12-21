#!/usr/bin/env bash

# Renders what the deployment needs to be reached under a public domain (demo/VM.md):
#
#   render.sh <output-dir>
#
# The settings come from the environment, as demo/demo-settings.sh exports them. The output is
#   provider.yaml, consumer.yaml          values of the two participants
#   energy-insights.yaml, browser-wallet.yaml
#                                         values of the demo's portal and browser wallet
#   infra/                                k3s/infra plus the cluster's DNS entry for the domain
#
# Only the hosts a person's browser opens are renamed. DIDs and every other host stay as they are
# on the laptop, so the seed, the policies and the trust registries need no rendering. The files
# hold the demo accounts' password; the output directory is only readable by its owner.
#
# Keep this compatible with the Bash 3.2 and the BSD sed shipped by macOS.

set -eu
set -o pipefail

SCRIPT_DIR=$(CDPATH= cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
REPO_ROOT=$(CDPATH= cd "$SCRIPT_DIR/../.." && pwd -P)
LAPTOP_DOMAIN_PATTERN='127\.0\.0\.1\.nip\.io'
LAPTOP_VERIFIER_PATTERN='verifier\.mp-operations\.org'
PUBLIC_NAMES="marketplace energy-insights browser-wallet keycloak-consumer keycloak-provider"

if [ "$#" -ne 1 ]; then
  echo "usage: $0 <output-dir>" >&2
  exit 2
fi
output_dir=$1
domain=${DSC_DEMO_BASE_DOMAIN:?DSC_DEMO_BASE_DOMAIN is not set}
password=${DSC_DEMO_USER_PASSWORD:?DSC_DEMO_USER_PASSWORD is not set}

if [ "$domain" = "127.0.0.1.nip.io" ]; then
  echo "[error] Nothing to render: DSC_DEMO_BASE_DOMAIN is the laptop's own domain." >&2
  exit 2
fi
# Maven hands the rendered files to Helm as one string of arguments, which is split at spaces.
case "$output_dir" in
  *[[:space:]]*)
    echo "[error] The output directory's path contains a space: $output_dir. Move the checkout." >&2
    exit 2
    ;;
esac

# A host name is only replaced as a whole: `marketplace.<laptop>` must not match inside
# `fancy-marketplace.<laptop>`.
boundary='(^|[^A-Za-z0-9.-])'
host_rules=""
for name in $PUBLIC_NAMES; do
  host_rules="$host_rules -e s/${boundary}${name}\\.${LAPTOP_DOMAIN_PATTERN}/\\1${name}.${domain}/g"
done
host_rules="$host_rules -e s/${boundary}${LAPTOP_VERIFIER_PATTERN}/\\1verifier.${domain}/g"

# Fails when a file still names one of the laptop's public hosts.
assert_renamed() {
  file=$1
  leftover_pattern="${boundary}(marketplace|energy-insights|browser-wallet|keycloak-consumer|keycloak-provider)\\.${LAPTOP_DOMAIN_PATTERN}|${boundary}${LAPTOP_VERIFIER_PATTERN}"
  if grep -En "$leftover_pattern" "$file" >&2; then
    echo "[error] $file still names a laptop host that should be public." >&2
    exit 1
  fi
}

render_hosts() {
  source_file=$1
  target_file=$2
  # shellcheck disable=SC2086 # the rules are separate arguments
  sed -E $host_rules "$source_file" >"$target_file"
  assert_renamed "$target_file"
}

# Replaces the fixture password of the realm's users, which the Java seed logs in with too.
render_password() {
  file=$1
  if ! grep -Eq '^[[:space:]]*"value": "test"$' "$file"; then
    echo "[error] $file has no user with the fixture password; the realm's users changed shape." >&2
    exit 1
  fi
  sed -E "s/^([[:space:]]*\"value\": )\"test\"$/\\1\"${password}\"/" "$file" >"$file.tmp"
  mv "$file.tmp" "$file"
}

umask 077
rm -rf "$output_dir"
mkdir -p "$output_dir"

for participant in provider consumer; do
  render_hosts "$REPO_ROOT/k3s/$participant.yaml" "$output_dir/$participant.yaml"
  if [ "$password" != test ]; then
    render_password "$output_dir/$participant.yaml"
  fi
done
render_hosts "$REPO_ROOT/demo/mockservice/values.yaml" "$output_dir/energy-insights.yaml"
render_hosts "$REPO_ROOT/demo/browser-wallet/values.yaml" "$output_dir/browser-wallet.yaml"

# Every public host must have ended up somewhere, or a rename above has stopped matching.
for name in $PUBLIC_NAMES verifier; do
  if ! grep -rqF "$name.$domain" "$output_dir"; then
    echo "[error] $name.$domain is in none of the rendered files." >&2
    exit 1
  fi
done

# Pods reach the public hosts the way they reach the laptop's: at the ingress controller, with the
# certificates of the demo CA. Without this entry they would leave the cluster for the public
# address and be answered by the edge proxy, if their network lets them come back in at all.
cp -R "$REPO_ROOT/k3s/infra" "$output_dir/infra"
domain_pattern=$(printf '%s' "$domain" | sed 's/\./\\./g')
cat >"$output_dir/infra/coredns/coredns-custom.yaml" <<EOF
# Rendered by demo/vm/render.sh: the public hosts of the demo, answered inside the cluster with the
# ingress controller. The Corefile of coredns-cm.yaml imports every *.override of this ConfigMap.
apiVersion: v1
kind: ConfigMap
metadata:
  name: coredns-custom
  namespace: kube-system
data:
  demo-domain.override: |
    rewrite stop {
        name regex (.+\\.)?${domain_pattern}\\.\$ traefik-loadbalancer.infra.svc.cluster.local.
        answer auto
    }
EOF

echo "Rendered the deployment for $domain into $output_dir"
