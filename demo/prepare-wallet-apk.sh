#!/usr/bin/env bash

# Build a CA-aware variant of the pinned EUDI development Wallet APK for the
# currently running local demo cluster. Keep this compatible with Bash 3.2.

set -u
set -o pipefail

SCRIPT_DIR=$(CDPATH= cd "$(dirname "$0")" && pwd -P)
REPO_ROOT=$(CDPATH= cd "$SCRIPT_DIR/.." && pwd -P)
STATE_DIR="$SCRIPT_DIR/.state/wallet"
CACHE_DIR="$STATE_DIR/cache"
OUTPUT_APK="$STATE_DIR/EUDI-wallet-FIWARE-local.apk"
OUTPUT_CA="$STATE_DIR/fiware-demo-ca.crt"
IT_KUBECONFIG="$REPO_ROOT/it/target/k3s.yaml"
LOCAL_KUBECONFIG="$REPO_ROOT/target/k3s.yaml"
# k3s/operators.yaml creates the demo CA next to cert-manager, in this namespace.
CA_NAMESPACE="operators"

WALLET_VERSION="26.6.3"
WALLET_URL="https://github.com/Mortega5/eudi-app-android-wallet-ui/releases/download/keycloak-26.6.3/EUDI-wallet-debug-26.6.3.apk"
WALLET_SHA256="bbfc0945342e129237da8b1c4542e8b28989274170cc3f551ef5bf6820b96d6c"
APKTOOL_VERSION="3.0.2"
APKTOOL_URL="https://github.com/iBotPeaches/Apktool/releases/download/v3.0.2/apktool_3.0.2.jar"
APKTOOL_SHA256="eee4669a704a14e0623407e6701b0b91887e61e1e4049cb7a82833e14ae8b5fd"
SIGNER_VERSION="1.3.0"
SIGNER_URL="https://github.com/patrickfav/uber-apk-signer/releases/download/v1.3.0/uber-apk-signer-1.3.0.jar"
SIGNER_SHA256="e1299fd6fcf4da527dd53735b56127e8ea922a321128123b9c32d619bba1d835"

BUILD_DIR=""

usage() {
  cat <<'EOF'
Usage: demo/prepare-wallet-apk.sh [build|help]

Commands:
  build   Patch the pinned EUDI debug Wallet with the running cluster's CA
          and sign it with a stable development key (default)
  help    Show this help

The output is demo/.state/wallet/EUDI-wallet-FIWARE-local.apk. The first run
downloads about 505 MB and needs roughly 2 GiB of temporary free disk space.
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

cleanup() {
  case "$BUILD_DIR" in
    "$STATE_DIR"/build.*)
      rm -rf "$BUILD_DIR"
      ;;
  esac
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

require_command() {
  if ! command -v "$1" >/dev/null 2>&1; then
    error "Required command not found: $1"
    return 1
  fi
}

sha256_file() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{ print $1 }'
  else
    sha256sum "$1" | awk '{ print $1 }'
  fi
}

verify_sha256() {
  actual_sha=$(sha256_file "$1" 2>/dev/null || true)
  [ "$actual_sha" = "$2" ]
}

download_verified() {
  url=$1
  destination=$2
  expected_sha=$3
  label=$4

  if [ -s "$destination" ] && verify_sha256 "$destination" "$expected_sha"; then
    ok "Using cached $label"
    return 0
  fi

  if [ -e "$destination" ]; then
    warn "Replacing cached $label because its SHA-256 does not match."
  fi
  download_temp="$destination.download.$$"
  rm -f "$download_temp"
  info "Downloading $label ..."
  if ! curl --fail --location --retry 3 --progress-bar "$url" -o "$download_temp"; then
    rm -f "$download_temp"
    error "Could not download $label."
    return 1
  fi
  if ! verify_sha256 "$download_temp" "$expected_sha"; then
    rm -f "$download_temp"
    error "Downloaded $label has an unexpected SHA-256; refusing to use it."
    return 1
  fi
  mv "$download_temp" "$destination"
  ok "Verified $label"
}

write_network_security_config() {
  destination=$1
  printf '%s\n' \
    '<?xml version="1.0" encoding="utf-8"?>' \
    '<network-security-config>' \
    '    <base-config cleartextTrafficPermitted="false">' \
    '        <trust-anchors>' \
    '            <certificates src="system" />' \
    '        </trust-anchors>' \
    '    </base-config>' \
    '    <debug-overrides>' \
    '        <trust-anchors>' \
    '            <certificates src="@raw/fiware_demo_ca" />' \
    '        </trust-anchors>' \
    '    </debug-overrides>' \
    '</network-security-config>' >"$destination"
}

build_wallet() {
  for command_name in java curl kubectl openssl base64 awk sed grep mktemp; do
    require_command "$command_name" || return 1
  done
  if ! command -v shasum >/dev/null 2>&1 && ! command -v sha256sum >/dev/null 2>&1; then
    error "Required SHA-256 tool not found (shasum or sha256sum)."
    return 1
  fi

  kubeconfig=$(find_kubeconfig) || {
    error "No generated kubeconfig found. Start the local demo first."
    return 1
  }

  mkdir -p "$CACHE_DIR" || return 1
  chmod 700 "$STATE_DIR" "$CACHE_DIR" 2>/dev/null || true

  wallet_apk="$CACHE_DIR/EUDI-wallet-debug-$WALLET_VERSION.apk"
  apktool_jar="$CACHE_DIR/apktool-$APKTOOL_VERSION.jar"
  signer_jar="$CACHE_DIR/uber-apk-signer-$SIGNER_VERSION.jar"

  download_verified "$WALLET_URL" "$wallet_apk" "$WALLET_SHA256" "EUDI Wallet $WALLET_VERSION APK" || return 1
  download_verified "$APKTOOL_URL" "$apktool_jar" "$APKTOOL_SHA256" "Apktool $APKTOOL_VERSION" || return 1
  download_verified "$SIGNER_URL" "$signer_jar" "$SIGNER_SHA256" "Uber APK Signer $SIGNER_VERSION" || return 1

  BUILD_DIR=$(mktemp -d "$STATE_DIR/build.XXXXXX") || {
    error "Could not create the temporary Wallet build directory."
    return 1
  }
  decoded_dir="$BUILD_DIR/decoded"
  framework_dir="$BUILD_DIR/framework"
  ca_file="$BUILD_DIR/fiware-demo-ca.crt"
  unsigned_apk="$BUILD_DIR/EUDI-wallet-FIWARE-unsigned.apk"

  info "Reading the public CA from the running cluster ..."
  if ! kubectl --kubeconfig "$kubeconfig" --request-timeout=20s \
    -n "$CA_NAMESPACE" get secret ca-secret \
    -o 'jsonpath={.data.tls\.crt}' 2>/dev/null | base64 -d >"$ca_file"; then
    error "Could not extract $CA_NAMESPACE/ca-secret from the local cluster."
    return 1
  fi
  if ! openssl x509 -in "$ca_file" -noout -checkend 0 >/dev/null 2>&1; then
    error "The extracted demo CA is missing, invalid, or expired."
    return 1
  fi
  ca_fingerprint=$(openssl x509 -in "$ca_file" -noout -fingerprint -sha256 | sed 's/^.*=//')
  ok "Using local demo CA $ca_fingerprint"

  info "Decoding the pinned Wallet APK (this can take a minute) ..."
  if ! java -Xmx2g -jar "$apktool_jar" d --force --no-src \
    --frame-path "$framework_dir" --output "$decoded_dir" "$wallet_apk"; then
    error "Apktool could not decode the Wallet APK."
    return 1
  fi
  if ! grep -q 'android:debuggable="true"' "$decoded_dir/AndroidManifest.xml"; then
    error "The pinned APK is not debuggable; refusing to add a debug trust anchor."
    return 1
  fi
  if [ ! -f "$decoded_dir/res/xml/network_security_config.xml" ]; then
    error "The pinned APK has no expected network security configuration."
    return 1
  fi

  mkdir -p "$decoded_dir/res/raw" || return 1
  cp "$ca_file" "$decoded_dir/res/raw/fiware_demo_ca.cer" || return 1
  write_network_security_config "$decoded_dir/res/xml/network_security_config.xml" || return 1

  # The pinned APK's native libraries are aligned for both 4 KiB and 16 KiB
  # Android pages. The standalone development signer bundles an older
  # zipalign that preserves only 4 KiB alignment, so have Android extract the
  # already-compatible libraries instead of loading them directly from the
  # rebuilt APK. This avoids a launch failure on 16 KiB-page devices.
  if grep -q 'android:extractNativeLibs="false"' "$decoded_dir/AndroidManifest.xml"; then
    sed -i.bak 's/android:extractNativeLibs="false"/android:extractNativeLibs="true"/' \
      "$decoded_dir/AndroidManifest.xml" || return 1
    rm -f "$decoded_dir/AndroidManifest.xml.bak"
  fi

  info "Rebuilding the Wallet with the CA restricted to its debug configuration ..."
  if ! java -Xmx2g -jar "$apktool_jar" b --frame-path "$framework_dir" \
    --output "$unsigned_apk" "$decoded_dir"; then
    error "Apktool could not rebuild the Wallet APK."
    return 1
  fi

  info "Signing and verifying the patched APK with the stable development key ..."
  if ! java -jar "$signer_jar" --apks "$unsigned_apk" --allowResign --overwrite; then
    error "The patched Wallet APK could not be signed and verified."
    return 1
  fi
  if [ ! -s "$unsigned_apk" ]; then
    error "The signer did not produce the expected APK."
    return 1
  fi

  output_temp="$OUTPUT_APK.tmp.$$"
  ca_temp="$OUTPUT_CA.tmp.$$"
  mv "$unsigned_apk" "$output_temp" || return 1
  cp "$ca_file" "$ca_temp" || return 1
  mv "$output_temp" "$OUTPUT_APK" || return 1
  mv "$ca_temp" "$OUTPUT_CA" || return 1
  chmod 600 "$OUTPUT_APK" "$OUTPUT_CA" 2>/dev/null || true

  output_sha=$(sha256_file "$OUTPUT_APK")
  ok "Created $OUTPUT_APK"
  printf '     APK SHA-256: %s\n' "$output_sha"
  printf '     Demo CA:     %s\n' "$ca_fingerprint"
  printf '\nTransfer that APK to the Android phone. Uninstall the upstream EUDI Wallet\n'
  printf 'before the first patched install because the signatures differ. Future APKs\n'
  printf 'from this helper use the same development signing key and can be installed as\n'
  printf 'updates after the local cluster CA changes.\n'
}

trap cleanup EXIT HUP INT TERM

command_name=${1:-build}
case "$command_name" in
  build)
    if [ "$#" -gt 1 ]; then
      usage >&2
      exit 2
    fi
    build_wallet
    ;;
  help|-h|--help)
    usage
    ;;
  *)
    error "Unknown command: $command_name"
    usage >&2
    exit 2
    ;;
esac
