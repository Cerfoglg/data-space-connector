#!/usr/bin/env bash

# A laptop-friendly wrapper around the repository's canonical local integration
# test. Keep this script compatible with the Bash 3.2 shipped by macOS.

set -u
set -o pipefail

SCRIPT_DIR=$(CDPATH= cd "$(dirname "$0")" && pwd -P)
REPO_ROOT=$(CDPATH= cd "$SCRIPT_DIR/.." && pwd -P)
LOG_DIR="$SCRIPT_DIR/logs"
STATE_DIR="$SCRIPT_DIR/.state"
CHECKOUT_ID_FILE="$STATE_DIR/checkout-id"
CHECKOUT_FS_ID_FILE="$STATE_DIR/checkout-fs-id"
CONTAINER_ID_FILE="$STATE_DIR/container-id"
CACHE_PROFILE_FILE="$STATE_DIR/cache-profile"
GLOBAL_LOCK_DIR="/tmp/fiware-dsc-k3s-maven-plugin-$UID.lock"
IT_KUBECONFIG="$REPO_ROOT/it/target/k3s.yaml"
LOCAL_KUBECONFIG="$REPO_ROOT/target/k3s.yaml"
K3S_CONTAINER="k3s-maven-plugin"
CONTAINER_OWNER_PATH="/tmp/fiware-dsc-demo-owner"
HELM_VERSION="3.17.3"
RENDER_DIR="$STATE_DIR/render"

# shellcheck source=demo/demo-settings.sh
. "$SCRIPT_DIR/demo-settings.sh"

DOCTOR_ERRORS=0
DOCTOR_WARNINGS=0
PORT_CHECK_DETAIL=""
SELECTED_JAVA_HOME=""
SELECTED_JAVA_VERSION=""
JAVA_SELECTION_SOURCE=""
JAVA_SELECTION_ERROR=""
ACTIVE_TEMP_LOG=""
ACTIVE_FINAL_LOG=""
RUN_MAY_CLAIM_CONTAINER=false
GLOBAL_LOCK_HELD=false

usage() {
  cat <<'EOF'
Usage: demo/local-demo.sh [command] [options]

Commands:
  run                 Preflight, deploy, and run the focused local demo (default)
  doctor              Check laptop prerequisites without changing anything
  status              Show the demo cluster's nodes and pods
  logs                Collect status, pod descriptions, and Kubernetes events
  logs --all          Also collect the last 200 lines from every pod
  logs NAMESPACE      Also collect logs from every pod in NAMESPACE
  logs NAMESPACE REF  Also collect logs for a pod or resource such as deployment/api
  down                Remove this repository's Maven-managed k3s container
  down --purge-cache  Remove the owned container and its cache together
  help                Show this help

Environment:
  DSC_DEMO_JAVA_HOME  Explicit JDK home for Maven. JDK 17 is auto-selected when found.

A deployment for other people, under a public domain, is configured in demo/vm.env
and driven by demo/vm-demo.sh; see demo/VM.md.
EOF
}

info() {
  printf '[info] %s\n' "$*"
}

ok() {
  printf '[ ok ] %s\n' "$*"
}

warn() {
  DOCTOR_WARNINGS=$((DOCTOR_WARNINGS + 1))
  printf '[warn] %s\n' "$*" >&2
}

doctor_error() {
  DOCTOR_ERRORS=$((DOCTOR_ERRORS + 1))
  printf '[error] %s\n' "$*" >&2
}

error() {
  printf '[error] %s\n' "$*" >&2
}

display_path() {
  case "$1" in
    "$REPO_ROOT"/*) printf '%s\n' "${1#"$REPO_ROOT"/}" ;;
    *) printf '%s\n' "$1" ;;
  esac
}

read_state_value() {
  if [ -s "$1" ]; then
    sed -n '1p' "$1"
  fi
}

write_state_value() {
  state_file=$1
  state_value=$2
  mkdir -p "$STATE_DIR" || return 1
  chmod 700 "$STATE_DIR" 2>/dev/null || true
  state_temp="$state_file.tmp.$$"
  (umask 077; printf '%s\n' "$state_value" >"$state_temp") || return 1
  mv "$state_temp" "$state_file"
}

ensure_checkout_id() {
  checkout_id=$(read_state_value "$CHECKOUT_ID_FILE")
  checkout_fs_id=$(checkout_filesystem_identity)
  recorded_fs_id=$(read_state_value "$CHECKOUT_FS_ID_FILE")

  if [ -n "$checkout_id" ] && [ -n "$recorded_fs_id" ] && [ "$recorded_fs_id" = "$checkout_fs_id" ]; then
    printf '%s\n' "$checkout_id"
    return 0
  fi

  if [ -n "$checkout_id" ]; then
    printf '[warn] Unbound or copied checkout state detected; generating a new local demo identity.\n' >&2
    rm -f "$CONTAINER_ID_FILE" "$CACHE_PROFILE_FILE"
  fi

  if command -v uuidgen >/dev/null 2>&1; then
    checkout_id=$(uuidgen | tr '[:upper:]' '[:lower:]')
  else
    path_checksum=$(printf '%s\n' "$REPO_ROOT" | cksum | awk '{ print $1 }')
    checkout_id="dsc-$(date '+%s')-$$-$path_checksum"
  fi
  write_state_value "$CHECKOUT_ID_FILE" "$checkout_id" || return 1
  write_state_value "$CHECKOUT_FS_ID_FILE" "$checkout_fs_id" || return 1
  printf '%s\n' "$checkout_id"
}

checkout_filesystem_identity() {
  if [ "$(uname -s 2>/dev/null || true)" = Darwin ]; then
    stat -f '%d:%i' "$REPO_ROOT/.git" 2>/dev/null || printf 'path:%s\n' "$REPO_ROOT"
  else
    stat -c '%d:%i' "$REPO_ROOT/.git" 2>/dev/null || printf 'path:%s\n' "$REPO_ROOT"
  fi
}

acquire_global_lock() {
  checkout_id=$(ensure_checkout_id) || return 1
  if (umask 077; mkdir "$GLOBAL_LOCK_DIR") 2>/dev/null; then
    (umask 077
      printf '%s\n' "$$" >"$GLOBAL_LOCK_DIR/pid"
      printf '%s\n' "$checkout_id" >"$GLOBAL_LOCK_DIR/checkout-id"
      printf '%s\n' "$REPO_ROOT" >"$GLOBAL_LOCK_DIR/repository") || {
        rm -f "$GLOBAL_LOCK_DIR/pid" "$GLOBAL_LOCK_DIR/checkout-id" "$GLOBAL_LOCK_DIR/repository"
        rmdir "$GLOBAL_LOCK_DIR" 2>/dev/null || true
        return 1
      }
    GLOBAL_LOCK_HELD=true
    return 0
  fi

  lock_pid=$(read_state_value "$GLOBAL_LOCK_DIR/pid")
  lock_repository=$(read_state_value "$GLOBAL_LOCK_DIR/repository")
  case "$lock_pid" in
    ''|*[!0-9]*)
      error "The global k3s demo lock exists but its owner metadata is incomplete; refusing to break a possibly initializing lock."
      return 1
      ;;
    *)
      if kill -0 "$lock_pid" 2>/dev/null; then
        lock_is_live=true
      else
        lock_is_live=false
      fi
      ;;
  esac
  if [ "$lock_is_live" = true ]; then
    error "Another local demo operation is active (pid $lock_pid${lock_repository:+, repository $lock_repository})."
    return 1
  fi

  # A process that was killed cannot release its directory. Remove only the
  # three known lock files, then retry the atomic mkdir once.
  rm -f "$GLOBAL_LOCK_DIR/pid" "$GLOBAL_LOCK_DIR/checkout-id" "$GLOBAL_LOCK_DIR/repository"
  if ! rmdir "$GLOBAL_LOCK_DIR" 2>/dev/null || ! (umask 077; mkdir "$GLOBAL_LOCK_DIR") 2>/dev/null; then
    error "Could not acquire the global k3s demo lock at $GLOBAL_LOCK_DIR."
    return 1
  fi
  (umask 077
    printf '%s\n' "$$" >"$GLOBAL_LOCK_DIR/pid"
    printf '%s\n' "$checkout_id" >"$GLOBAL_LOCK_DIR/checkout-id"
    printf '%s\n' "$REPO_ROOT" >"$GLOBAL_LOCK_DIR/repository") || {
    rm -f "$GLOBAL_LOCK_DIR/pid" "$GLOBAL_LOCK_DIR/checkout-id" "$GLOBAL_LOCK_DIR/repository"
    rmdir "$GLOBAL_LOCK_DIR" 2>/dev/null || true
    return 1
  }
  GLOBAL_LOCK_HELD=true
  return 0
}

release_global_lock() {
  if [ "$GLOBAL_LOCK_HELD" != true ]; then
    return
  fi
  lock_pid=$(read_state_value "$GLOBAL_LOCK_DIR/pid")
  if [ "$lock_pid" = "$$" ]; then
    rm -f "$GLOBAL_LOCK_DIR/pid" "$GLOBAL_LOCK_DIR/checkout-id" "$GLOBAL_LOCK_DIR/repository"
    rmdir "$GLOBAL_LOCK_DIR" 2>/dev/null || true
  fi
  GLOBAL_LOCK_HELD=false
}

current_container_id() {
  docker container inspect --format '{{.Id}}' "$K3S_CONTAINER" 2>/dev/null || true
}

container_is_running() {
  [ "$(docker container inspect --format '{{.State.Running}}' "$K3S_CONTAINER" 2>/dev/null || true)" = "true" ]
}

embedded_container_owner() {
  if ! container_is_running; then
    return
  fi
  docker exec "$K3S_CONTAINER" sh -c "cat '$CONTAINER_OWNER_PATH' 2>/dev/null" 2>/dev/null |
    sed -n '1p'
}

container_is_owned_by_checkout() {
  inspected_id=$1
  checkout_id=$(read_state_value "$CHECKOUT_ID_FILE")
  existing_owner=$(embedded_container_owner)
  if [ -n "$existing_owner" ]; then
    [ -n "$checkout_id" ] && [ "$existing_owner" = "$checkout_id" ]
    return
  fi

  recorded_id=$(read_state_value "$CONTAINER_ID_FILE")
  if [ -n "$recorded_id" ] && [ "$recorded_id" = "$inspected_id" ]; then
    return 0
  fi
  return 1
}

record_container_ownership() {
  inspected_id=$1
  deployment_profile=$2
  checkout_id=$(ensure_checkout_id) || {
    error "Could not create checkout ownership state in $(display_path "$STATE_DIR")."
    return 1
  }

  existing_owner=$(embedded_container_owner)
  if [ -n "$existing_owner" ] && [ "$existing_owner" != "$checkout_id" ]; then
    error "The k3s container is marked as owned by another checkout; refusing to overwrite its marker."
    return 1
  fi

  # The container-side marker prevents another clone with a stale kubeconfig
  # from silently claiming this globally named Maven container. Docker cp also
  # works while the container is stopped, which matters after partial startup.
  if ! docker cp "$CHECKOUT_ID_FILE" "$K3S_CONTAINER:$CONTAINER_OWNER_PATH" >/dev/null 2>&1; then
    warn "Could not write the checkout marker inside the k3s container; the exact container ID is still recorded locally."
  fi
  write_state_value "$CONTAINER_ID_FILE" "$inspected_id" || return 1
  write_state_value "$CACHE_PROFILE_FILE" "$deployment_profile" || return 1
  return 0
}

capture_run_container_ownership() {
  if [ "$RUN_MAY_CLAIM_CONTAINER" != true ]; then
    return
  fi
  if ! command -v docker >/dev/null 2>&1; then
    return
  fi

  inspected_id=$(current_container_id)
  if [ -z "$inspected_id" ]; then
    return
  fi
  if record_container_ownership "$inspected_id" test; then
    info "Recorded ownership of k3s container ${inspected_id%${inspected_id#????????????}} for safe cleanup."
    RUN_MAY_CLAIM_CONTAINER=false
  fi
}

first_version() {
  awk '
    {
      if (match($0, /[0-9][0-9]*([.][0-9][0-9]*)*/)) {
        print substr($0, RSTART, RLENGTH)
        exit
      }
    }
  '
}

version_at_least() {
  awk -v have="$1" -v need="$2" 'BEGIN {
    split(have, h, ".")
    split(need, n, ".")
    for (i = 1; i <= 3; i++) {
      hv = (h[i] == "" ? 0 : h[i] + 0)
      nv = (n[i] == "" ? 0 : n[i] + 0)
      if (hv > nv) exit 0
      if (hv < nv) exit 1
    }
    exit 0
  }'
}

java_version_at_home() {
  if [ ! -x "$1/bin/java" ]; then
    return 1
  fi
  "$1/bin/java" -version 2>&1 | first_version
}

try_java_17_home() {
  candidate=$1
  source_name=$2

  if [ -n "$SELECTED_JAVA_HOME" ] || [ ! -x "$candidate/bin/java" ]; then
    return
  fi

  candidate_version=$(java_version_at_home "$candidate" 2>/dev/null || true)
  if [ "${candidate_version%%.*}" = "17" ]; then
    SELECTED_JAVA_HOME=$candidate
    SELECTED_JAVA_VERSION=$candidate_version
    JAVA_SELECTION_SOURCE=$source_name
  fi
}

select_java_runtime() {
  SELECTED_JAVA_HOME=""
  SELECTED_JAVA_VERSION=""
  JAVA_SELECTION_SOURCE=""
  JAVA_SELECTION_ERROR=""

  if [ -n "${DSC_DEMO_JAVA_HOME:-}" ]; then
    if [ ! -x "$DSC_DEMO_JAVA_HOME/bin/java" ]; then
      JAVA_SELECTION_ERROR="DSC_DEMO_JAVA_HOME does not contain an executable bin/java: $DSC_DEMO_JAVA_HOME"
      return 1
    fi
    SELECTED_JAVA_HOME=$DSC_DEMO_JAVA_HOME
    SELECTED_JAVA_VERSION=$(java_version_at_home "$SELECTED_JAVA_HOME" 2>/dev/null || true)
    JAVA_SELECTION_SOURCE="DSC_DEMO_JAVA_HOME"
    if [ -z "$SELECTED_JAVA_VERSION" ]; then
      JAVA_SELECTION_ERROR="Could not determine the Java version at DSC_DEMO_JAVA_HOME=$DSC_DEMO_JAVA_HOME"
      return 1
    fi
    return 0
  fi

  if [ -n "${JAVA_HOME:-}" ]; then
    try_java_17_home "$JAVA_HOME" "JAVA_HOME"
  fi

  if [ "$(uname -s 2>/dev/null || true)" = "Darwin" ]; then
    if [ -x /usr/libexec/java_home ]; then
      mac_java_home=$(/usr/libexec/java_home -v 17 2>/dev/null || true)
      if [ -n "$mac_java_home" ]; then
        try_java_17_home "$mac_java_home" "/usr/libexec/java_home -v 17"
      fi
    fi
    try_java_17_home "/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home" "Homebrew openjdk@17"
    try_java_17_home "/usr/local/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home" "Homebrew openjdk@17"
    if [ -z "$SELECTED_JAVA_HOME" ] && command -v brew >/dev/null 2>&1; then
      brew_java_prefix=$(brew --prefix openjdk@17 2>/dev/null || true)
      if [ -n "$brew_java_prefix" ]; then
        try_java_17_home "$brew_java_prefix/libexec/openjdk.jdk/Contents/Home" "Homebrew openjdk@17"
      fi
    fi
  else
    try_java_17_home "/usr/lib/jvm/java-17-openjdk-amd64" "system JDK 17"
    try_java_17_home "/usr/lib/jvm/java-17-openjdk" "system JDK 17"
    try_java_17_home "/usr/lib/jvm/java-17" "system JDK 17"
    for candidate in /usr/lib/jvm/java-17-* /usr/lib/jvm/jdk-17*; do
      try_java_17_home "$candidate" "system JDK 17"
    done
  fi

  if [ -n "$SELECTED_JAVA_HOME" ]; then
    return 0
  fi

  # Fall back to the configured/current Java, while retaining its actual home so
  # Maven is guaranteed to use the same runtime that doctor reports.
  if [ -n "${JAVA_HOME:-}" ] && [ -x "$JAVA_HOME/bin/java" ]; then
    SELECTED_JAVA_HOME=$JAVA_HOME
    SELECTED_JAVA_VERSION=$(java_version_at_home "$JAVA_HOME" 2>/dev/null || true)
    JAVA_SELECTION_SOURCE="JAVA_HOME fallback"
  elif command -v java >/dev/null 2>&1; then
    SELECTED_JAVA_VERSION=$(java -version 2>&1 | first_version)
    current_java_home=$(java -XshowSettings:properties -version 2>&1 |
      awk -F' = ' '/^[[:space:]]*java.home = / { print $2; exit }')
    if [ -n "$current_java_home" ] && [ -x "$current_java_home/bin/java" ]; then
      SELECTED_JAVA_HOME=$current_java_home
    fi
    JAVA_SELECTION_SOURCE="java on PATH fallback"
  else
    JAVA_SELECTION_ERROR="Java was not found. Install JDK 17."
    return 1
  fi

  if [ -z "$SELECTED_JAVA_VERSION" ]; then
    JAVA_SELECTION_ERROR="Could not determine the selected Java version. Install JDK 17."
    return 1
  fi
  return 0
}

run_with_selected_java() {
  if [ -n "$SELECTED_JAVA_HOME" ]; then
    env JAVA_HOME="$SELECTED_JAVA_HOME" PATH="$SELECTED_JAVA_HOME/bin:$PATH" "$@"
  else
    "$@"
  fi
}

check_minimum_version() {
  label=$1
  have=$2
  need=$3

  if [ -z "$have" ]; then
    doctor_error "$label is installed, but its version could not be determined (need >= $need)."
  elif version_at_least "$have" "$need"; then
    ok "$label $have (minimum $need)"
  else
    doctor_error "$label $have is too old; version $need or newer is required."
  fi
}

check_optional_version() {
  command_name=$1
  label=$2
  need=$3

  if ! command -v "$command_name" >/dev/null 2>&1; then
    warn "$label is not installed (optional for exploration; recommended >= $need)."
    return
  fi

  case "$command_name" in
    curl) output=$(curl --version 2>/dev/null | sed -n '1p') ;;
    jq) output=$(jq --version 2>/dev/null | sed -n '1p') ;;
    yq) output=$(yq --version 2>/dev/null | sed -n '1p') ;;
    *) output=$($command_name --version 2>/dev/null | sed -n '1p') ;;
  esac
  have=$(printf '%s\n' "$output" | first_version)
  if [ -n "$have" ] && version_at_least "$have" "$need"; then
    ok "$label $have (optional)"
  else
    warn "$label ${have:-unknown} is available, but >= $need is recommended for the documented examples."
  fi
}

check_port() {
  port=$1
  PORT_CHECK_DETAIL=""

  if command -v lsof >/dev/null 2>&1; then
    PORT_CHECK_DETAIL=$(lsof -nP -iTCP:"$port" -sTCP:LISTEN 2>/dev/null |
      awk 'NR == 2 { print $1 " (pid " $2 ")"; exit }')
    if [ -n "$PORT_CHECK_DETAIL" ]; then
      return 0
    fi
    return 1
  fi

  if command -v ss >/dev/null 2>&1; then
    PORT_CHECK_DETAIL=$(ss -ltnp 2>/dev/null |
      awk -v suffix=":"$port '$4 ~ (suffix "$") { print $0; exit }')
    if [ -n "$PORT_CHECK_DETAIL" ]; then
      return 0
    fi
    return 1
  fi

  if command -v nc >/dev/null 2>&1; then
    if nc -z 127.0.0.1 "$port" >/dev/null 2>&1; then
      PORT_CHECK_DETAIL="a TCP listener"
      return 0
    fi
    return 1
  fi

  PORT_CHECK_DETAIL="install lsof, ss, or nc to check this port"
  return 2
}

check_docker_memory() {
  memory_bytes=$(docker info --format '{{.MemTotal}}' 2>/dev/null || true)
  case "$memory_bytes" in
    ''|*[!0-9]*)
      warn "Docker memory limit could not be determined; allocate at least 16 GiB (24 GiB recommended)."
      return
      ;;
  esac

  memory_gib=$(awk -v bytes="$memory_bytes" 'BEGIN { printf "%.1f", bytes / 1073741824 }')
  if [ "$memory_bytes" -lt 17179869184 ]; then
    doctor_error "Docker has $memory_gib GiB available; this deployment requires at least 16 GiB."
  elif [ "$memory_bytes" -lt 25769803776 ]; then
    warn "Docker has $memory_gib GiB available; more than 24 GiB is recommended."
  else
    ok "Docker memory: $memory_gib GiB"
  fi
}

check_disk_space() {
  available_kb=$(df -Pk "$REPO_ROOT" 2>/dev/null | awk 'END { print $4 }')
  case "$available_kb" in
    ''|*[!0-9]*)
      warn "Available disk space could not be determined."
      return
      ;;
  esac

  available_gib=$(awk -v kb="$available_kb" 'BEGIN { printf "%.1f", kb / 1048576 }')
  if [ "$available_kb" -lt 10485760 ]; then
    doctor_error "Only $available_gib GiB of disk is free; free at least 10 GiB before deploying."
  elif [ "$available_kb" -lt 20971520 ]; then
    warn "Only $available_gib GiB of disk is free; 20 GiB or more is recommended for images and build artifacts."
  else
    ok "Free disk: $available_gib GiB"
  fi
}

cmd_doctor() {
  if [ "$#" -ne 0 ]; then
    error "Usage: demo/local-demo.sh doctor"
    return 2
  fi
  DOCTOR_ERRORS=0
  DOCTOR_WARNINGS=0

  info "Checking FIWARE Data Space Connector prerequisites"
  info "Repository: $REPO_ROOT"
  if [ "$DEMO_PUBLIC" = true ]; then
    info "Public domain: $DSC_DEMO_BASE_DOMAIN (the cluster's ports are published on 127.0.0.1 only)"
  fi

  if select_java_runtime; then
    java_major=${SELECTED_JAVA_VERSION%%.*}
    if version_at_least "$SELECTED_JAVA_VERSION" "17"; then
      ok "Java $SELECTED_JAVA_VERSION selected from ${SELECTED_JAVA_HOME:-PATH} ($JAVA_SELECTION_SOURCE)"
    else
      doctor_error "Java $SELECTED_JAVA_VERSION is selected, but Java 17 or newer is required."
    fi
    if [ "$java_major" -gt 22 ] 2>/dev/null; then
      doctor_error "Java $java_major is too new for this repository's current Lombok toolchain; install JDK 17 or set DSC_DEMO_JAVA_HOME."
    fi
  else
    doctor_error "$JAVA_SELECTION_ERROR"
  fi

  if ! command -v mvn >/dev/null 2>&1; then
    doctor_error "Maven is not installed (need >= 3.6.3)."
  elif [ -n "$SELECTED_JAVA_VERSION" ]; then
    # batch mode: Debian's Maven prints the version in bold even into a pipe
    maven_output=$(run_with_selected_java mvn -B -version 2>&1)
    maven_status=$?
    if [ "$maven_status" -ne 0 ]; then
      doctor_error "Maven could not start with the selected Java runtime."
    else
      maven_version=$(printf '%s\n' "$maven_output" | sed -n '1p' | first_version)
      check_minimum_version "Maven" "$maven_version" "3.6.3"
      maven_runtime=$(printf '%s\n' "$maven_output" | sed -n '/^Java version:/p' | sed -n '1p')
      if [ -n "$maven_runtime" ]; then
        ok "Maven runtime: $maven_runtime"
      fi
    fi
  fi

  docker_connected=false
  if ! command -v docker >/dev/null 2>&1; then
    doctor_error "Docker is not installed (need >= 27.0.0)."
  elif ! docker info >/dev/null 2>&1; then
    doctor_error "Docker is installed but its daemon is unreachable. Start Docker Desktop or the Docker service."
  else
    docker_connected=true
    docker_version=$(docker version --format '{{.Server.Version}}' 2>/dev/null | first_version)
    check_minimum_version "Docker Engine" "$docker_version" "27.0.0"
    check_docker_memory

    inspected_id=$(current_container_id)
    if [ -n "$inspected_id" ]; then
      if container_is_owned_by_checkout "$inspected_id"; then
        doctor_error "This checkout's '$K3S_CONTAINER' container already exists. Inspect it with 'demo/local-demo.sh status' or remove it with 'demo/local-demo.sh down' before starting a clean run."
      else
        doctor_error "A '$K3S_CONTAINER' container exists but is not owned by this checkout. Refusing to let Maven reuse another checkout's cluster."
      fi
    fi
  fi

  if ! command -v kubectl >/dev/null 2>&1; then
    doctor_error "kubectl is not installed (need >= 1.31.0 for the test and diagnostics)."
  else
    kubectl_version=$(kubectl version --client 2>/dev/null | sed -n '1p' | first_version)
    check_minimum_version "kubectl" "$kubectl_version" "1.31.0"
  fi

  check_optional_version curl curl 7.81.0
  check_optional_version jq jq 1.6
  check_optional_version yq yq 4.45.0

  for port in 6443 8080 8443 8888; do
    check_port "$port"
    port_status=$?
    if [ "$port_status" -eq 0 ]; then
      doctor_error "TCP port $port is already in use by $PORT_CHECK_DETAIL. Stop it or run 'demo/local-demo.sh down' for an existing demo."
    elif [ "$port_status" -eq 1 ]; then
      ok "TCP port $port is free"
    else
      warn "TCP port $port was not checked: $PORT_CHECK_DETAIL."
    fi
  done

  check_disk_space

  if [ "$(uname -s 2>/dev/null || true)" = "Linux" ]; then
    # a kernel with the module built in has the settings but no /sys/module entry
    if [ -d /sys/module/br_netfilter ] || [ -d /proc/sys/net/bridge ]; then
      ok "Linux br_netfilter is available"
    else
      warn "Linux br_netfilter was not detected; k3s networking may require 'sudo modprobe br_netfilter'."
    fi
  fi

  if [ "$docker_connected" = false ]; then
    info "Docker memory was not checked because the daemon is unavailable."
  fi

  if [ "$DOCTOR_ERRORS" -gt 0 ]; then
    error "Preflight failed with $DOCTOR_ERRORS error(s) and $DOCTOR_WARNINGS warning(s)."
    return 1
  fi

  if [ "$DOCTOR_WARNINGS" -gt 0 ]; then
    ok "Preflight passed with $DOCTOR_WARNINGS warning(s)."
  else
    ok "Preflight passed. This laptop is ready for the local demo."
  fi
  info "Maven will download and use Helm $HELM_VERSION; the host Helm version is not used."
  return 0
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

deployment_profile_for_kubeconfig() {
  if [ "$1" = "$IT_KUBECONFIG" ]; then
    printf '%s\n' test
  else
    printf '%s\n' local
  fi
}

live_kubeconfig_matches_container() {
  kubeconfig=$1
  if [ ! -s "$kubeconfig" ] || ! command -v kubectl >/dev/null 2>&1 || ! container_is_running; then
    return 1
  fi

  kube_server=$(awk '$1 == "server:" { print $2; exit }' "$kubeconfig")
  if [ "$kube_server" != "https://127.0.0.1:6443" ]; then
    return 1
  fi
  kube "$kubeconfig" get --raw=/version >/dev/null 2>&1
}

adopt_verified_live_container() {
  kubeconfig=$1
  inspected_id=$2
  if ! live_kubeconfig_matches_container "$kubeconfig"; then
    return 1
  fi
  deployment_profile=$(deployment_profile_for_kubeconfig "$kubeconfig")
  if ! record_container_ownership "$inspected_id" "$deployment_profile"; then
    return 1
  fi
  info "Verified the live localhost cluster with this repository's kubeconfig and recorded its exact container ID."
  return 0
}

cmd_status() {
  if [ "$#" -ne 0 ]; then
    error "Usage: demo/local-demo.sh status"
    return 2
  fi
  if ! command -v kubectl >/dev/null 2>&1; then
    error "kubectl is required for status. Run 'demo/local-demo.sh doctor'."
    return 1
  fi
  kubeconfig=$(find_kubeconfig 2>/dev/null || true)
  if [ -z "$kubeconfig" ]; then
    error "No demo kubeconfig found at it/target/k3s.yaml or target/k3s.yaml. Run the demo first."
    return 1
  fi

  info "Kubeconfig: $(display_path "$kubeconfig")"
  if command -v docker >/dev/null 2>&1; then
    docker ps --filter "name=$K3S_CONTAINER" \
      --format 'k3s container: {{.Names}}  status={{.Status}}  ports={{.Ports}}' 2>/dev/null || true
  fi
  printf '\nNodes\n'
  if ! kube "$kubeconfig" get nodes -o wide; then
    error "The kubeconfig exists, but the cluster is not reachable."
    return 1
  fi
  printf '\nPods\n'
  kube "$kubeconfig" get pods --all-namespaces -o wide
}

append_namespace_logs() {
  kubeconfig=$1
  namespace=$2
  pod_rows=$(kube "$kubeconfig" get pods -n "$namespace" \
    -o 'custom-columns=NAMESPACE:.metadata.namespace,NAME:.metadata.name' \
    --no-headers 2>/dev/null || true)

  if [ -z "$pod_rows" ]; then
    printf 'No pods found in namespace %s.\n' "$namespace"
    return
  fi

  printf '%s\n' "$pod_rows" | while read -r pod_namespace pod_name; do
    if [ -z "${pod_name:-}" ]; then
      continue
    fi
    printf '\n===== logs: %s/%s =====\n' "$pod_namespace" "$pod_name"
    kube "$kubeconfig" logs -n "$pod_namespace" "$pod_name" \
      --all-containers=true --prefix=true --tail=200 || true
  done
}

append_all_pod_logs() {
  kubeconfig=$1
  pod_rows=$(kube "$kubeconfig" get pods --all-namespaces \
    -o 'custom-columns=NAMESPACE:.metadata.namespace,NAME:.metadata.name' \
    --no-headers 2>/dev/null || true)

  printf '%s\n' "$pod_rows" | while read -r pod_namespace pod_name; do
    if [ -z "${pod_name:-}" ]; then
      continue
    fi
    printf '\n===== logs: %s/%s =====\n' "$pod_namespace" "$pod_name"
    kube "$kubeconfig" logs -n "$pod_namespace" "$pod_name" \
      --all-containers=true --prefix=true --tail=200 || true
  done
}

collect_diagnostics() {
  output=$1
  log_mode=$2
  log_namespace=${3:-}
  log_resource=${4:-}
  kubeconfig=$(find_kubeconfig 2>/dev/null || true)

  mkdir -p "$(dirname "$output")"
  {
    printf 'FIWARE Data Space Connector diagnostics\n'
    printf 'Collected: %s\n' "$(date '+%Y-%m-%d %H:%M:%S %Z')"
    printf 'Repository: %s\n' "$REPO_ROOT"
    printf 'Kubeconfig: %s\n' "${kubeconfig:-not found}"

    printf '\n===== Docker k3s container =====\n'
    if command -v docker >/dev/null 2>&1; then
      docker ps -a --filter "name=$K3S_CONTAINER" \
        --format 'name={{.Names}} status={{.Status}} ports={{.Ports}}' || true
      printf '\n===== Last 300 k3s container log lines =====\n'
      docker logs --tail 300 "$K3S_CONTAINER" 2>&1 || true
    else
      printf 'docker is not installed\n'
    fi

    if [ -z "$kubeconfig" ]; then
      printf '\nNo repository-owned kubeconfig exists; Kubernetes diagnostics unavailable.\n'
    elif ! command -v kubectl >/dev/null 2>&1; then
      printf '\nkubectl is not installed; Kubernetes diagnostics unavailable.\n'
    else
      printf '\n===== Cluster info =====\n'
      kube "$kubeconfig" cluster-info || true
      printf '\n===== Nodes =====\n'
      kube "$kubeconfig" get nodes -o wide || true
      printf '\n===== Pods =====\n'
      kube "$kubeconfig" get pods --all-namespaces -o wide || true
      printf '\n===== Workloads =====\n'
      kube "$kubeconfig" get deployments,statefulsets,daemonsets --all-namespaces || true
      printf '\n===== Persistent volume claims =====\n'
      kube "$kubeconfig" get pvc --all-namespaces || true
      printf '\n===== Events (creation order) =====\n'
      kube "$kubeconfig" get events --all-namespaces \
        --sort-by=.metadata.creationTimestamp || true
      printf '\n===== Pod descriptions =====\n'
      kube "$kubeconfig" describe pods --all-namespaces || true

      case "$log_mode" in
        all)
          printf '\n===== Application logs: all pods (last 200 lines/container) =====\n'
          append_all_pod_logs "$kubeconfig"
          ;;
        namespace)
          printf '\n===== Application logs: namespace %s =====\n' "$log_namespace"
          append_namespace_logs "$kubeconfig" "$log_namespace"
          ;;
        resource)
          printf '\n===== Application logs: %s/%s =====\n' "$log_namespace" "$log_resource"
          kube "$kubeconfig" logs -n "$log_namespace" "$log_resource" \
            --all-containers=true --prefix=true --tail=300 || true
          ;;
      esac
    fi
  } >"$output" 2>&1
}

cmd_logs() {
  log_mode=summary
  log_namespace=""
  log_resource=""

  if [ "$#" -gt 0 ]; then
    case "$1" in
      --all)
        if [ "$#" -ne 1 ]; then
          error "'logs --all' does not accept additional arguments."
          return 2
        fi
        log_mode=all
        ;;
      -h|--help)
        usage
        return 0
        ;;
      -*)
        error "Unknown logs option: $1"
        return 2
        ;;
      *)
        if [ "$#" -gt 2 ]; then
          error "Usage: demo/local-demo.sh logs [--all | NAMESPACE [RESOURCE]]"
          return 2
        fi
        log_namespace=$1
        if [ "$#" -eq 2 ]; then
          log_mode=resource
          log_resource=$2
        else
          log_mode=namespace
        fi
        ;;
    esac
  fi

  stamp=$(date '+%Y%m%d-%H%M%S')
  output="$LOG_DIR/diagnostics-$stamp-$$.log"
  info "Collecting diagnostics..."
  collect_diagnostics "$output" "$log_mode" "$log_namespace" "$log_resource"
  cat "$output"
  ok "Diagnostics saved to $(display_path "$output")"
}

persist_active_log() {
  if [ -z "$ACTIVE_TEMP_LOG" ] || [ ! -f "$ACTIVE_TEMP_LOG" ]; then
    return
  fi
  mkdir -p "$(dirname "$ACTIVE_FINAL_LOG")"
  if mv "$ACTIVE_TEMP_LOG" "$ACTIVE_FINAL_LOG"; then
    info "Run log saved to $(display_path "$ACTIVE_FINAL_LOG")"
  else
    error "Could not move temporary log to $ACTIVE_FINAL_LOG; it remains at $ACTIVE_TEMP_LOG"
  fi
  ACTIVE_TEMP_LOG=""
}

print_endpoints() {
  if [ "$DEMO_PUBLIC" = true ]; then
    cat <<EOF

The cluster is deployed for $DSC_DEMO_BASE_DOMAIN, with its ports on 127.0.0.1 only.
Nobody outside this machine reaches it until the edge proxy runs:
  ./demo/vm-demo.sh edge up

From this machine, or through an SSH tunnel to its port 8888, every host of the
demo answers through the Squid proxy at 127.0.0.1:8888, the public ones too:
  https://$DEMO_MARKETPLACE_HOST/
  https://pap-provider.$DEMO_LAPTOP_DOMAIN/policy

Then run:
  ./demo/marketplace-demo.sh check
  ./demo/marketplace-demo.sh portal-prepare --reset

Runbook for a deployment on a virtual machine:
  demo/VM.md
EOF
    return
  fi
  cat <<'EOF'

Useful endpoints (self-signed TLS; use curl -k):
  Marketplace diagnostic: https://marketplace.127.0.0.1.nip.io:8443/
  Energy Insights portal: https://energy-insights.127.0.0.1.nip.io:8443/
  Consumer Keycloak:    https://keycloak-consumer.127.0.0.1.nip.io:8443/
  Trust registry:       https://tir.127.0.0.1.nip.io:8443/v4/issuers
  Provider data gateway: https://mp-data-service.127.0.0.1.nip.io:8443/
  Provider PAP (demo):  https://pap-provider.127.0.0.1.nip.io:8443/policy
  Provider Scorpio:     https://scorpio-provider.127.0.0.1.nip.io:8443/ngsi-ld/v1/entities

The Marketplace diagnostic URL can display the homepage, but wallet Login uses
portless redirects. Configure the browser's HTTP proxy as 127.0.0.1:8888 and
open https://marketplace.127.0.0.1.nip.io/ for interactive use. Then run:
  ./demo/marketplace-demo.sh check

Recommended Marketplace preparation:
  ./demo/marketplace-demo.sh portal-prepare --reset
  ./demo/prepare-wallet-apk.sh build

Start-to-finish MacBook + Android runbook:
  demo/MARKETPLACE_RUNBOOK.md
EOF
}

cmd_run() {
  if [ "$#" -ne 0 ]; then
    error "Usage: demo/local-demo.sh run"
    return 2
  fi
  if ! acquire_global_lock; then
    error "Could not reserve the globally named Maven k3s container for this run."
    return 1
  fi
  info "Running preflight checks before creating the cluster."
  if ! cmd_doctor; then
    error "Nothing was started. Fix the errors above, then run this command again."
    return 1
  fi
  if [ -n "$(current_container_id)" ]; then
    error "The global '$K3S_CONTAINER' container appeared after preflight; refusing to claim or reuse it."
    return 1
  fi
  if ! ensure_checkout_id >/dev/null; then
    error "Could not initialize checkout ownership state in $(display_path "$STATE_DIR")."
    return 1
  fi
  # For a public domain the participants, the demo's own charts and the cluster's DNS are rendered
  # with the public host names, and the ports stay on the loopback interface: the edge proxy of
  # demo/vm-demo.sh is the only way in from outside.
  set -- -Dhelm.version="$HELM_VERSION" -Dcucumber.features=classpath:it/local_deployment.feature
  if [ "$DEMO_PUBLIC" = true ]; then
    if ! bash "$SCRIPT_DIR/vm/render.sh" "$RENDER_DIR"; then
      error "Could not render the deployment for $DSC_DEMO_BASE_DOMAIN. Nothing was started."
      return 1
    fi
    set -- "$@" \
      -Ddeploy.provider.values="$RENDER_DIR/provider.yaml" \
      -Ddeploy.consumer.values="$RENDER_DIR/consumer.yaml" \
      -Ddeploy.infra.manifests="$RENDER_DIR/infra" \
      -Ddeploy.energyInsights.args="-f $RENDER_DIR/energy-insights.yaml" \
      -Ddeploy.browserWallet.args="-f $RENDER_DIR/browser-wallet.yaml" \
      -Ddeploy.portAddress=127.0.0.1:
  fi

  RUN_MAY_CLAIM_CONTAINER=true

  stamp=$(date '+%Y%m%d-%H%M%S')
  ACTIVE_FINAL_LOG="$LOG_DIR/run-$stamp-$$.log"
  ACTIVE_TEMP_LOG=$(mktemp "${TMPDIR:-/tmp}/fiware-dsc-demo.XXXXXX") || {
    error "Could not create a temporary Maven log."
    ACTIVE_FINAL_LOG=""
    return 1
  }

  info "This deploys two participants plus a trust anchor and can take 5-10+ minutes."
  info "Command: mvn clean integration-test -Ptest,local-test $*"
  info "Live Maven output follows; the durable log will be $(display_path "$ACTIVE_FINAL_LOG")."

  {
    printf 'FIWARE Data Space Connector local demo\n'
    printf 'Started: %s\n' "$(date '+%Y-%m-%d %H:%M:%S %Z')"
    printf 'Java: %s (%s)\n' "$SELECTED_JAVA_VERSION" "${SELECTED_JAVA_HOME:-PATH}"
    printf 'Command: mvn clean integration-test -Ptest,local-test %s\n\n' "$*"
    cd "$REPO_ROOT" || exit 1
    run_with_selected_java mvn clean integration-test -Ptest,local-test "$@"
  } 2>&1 | tee "$ACTIVE_TEMP_LOG"
  maven_status=${PIPESTATUS[0]}

  capture_run_container_ownership
  persist_active_log

  if [ "$maven_status" -ne 0 ]; then
    postmortem="$LOG_DIR/postmortem-$stamp-$$.log"
    info "The Maven flow failed; collecting a post-mortem without removing the cluster."
    collect_diagnostics "$postmortem" summary
    error "Demo failed with Maven exit code $maven_status."
    error "Full run log: $(display_path "$ACTIVE_FINAL_LOG")"
    error "Post-mortem: $(display_path "$postmortem")"
    info "If a cluster was created, inspect it with 'demo/local-demo.sh status' and remove it with 'demo/local-demo.sh down'."
    return "$maven_status"
  fi

  ok "The focused local Cucumber demonstration passed. The cluster is still running for exploration."
  cmd_status || warn "The tests passed, but the post-run status check could not reach the cluster."
  print_endpoints
  printf '\nExact cleanup command:\n  ./demo/local-demo.sh down\n'
  printf 'Full run log:\n  %s\n' "$(display_path "$ACTIVE_FINAL_LOG")"
}

cmd_down() {
  purge_cache=false
  if [ "$#" -gt 0 ]; then
    case "$1" in
      --purge-cache)
        if [ "$#" -ne 1 ]; then
          error "Usage: demo/local-demo.sh down [--purge-cache]"
          return 2
        fi
        purge_cache=true
        ;;
      -h|--help)
        usage
        return 0
        ;;
      *)
        error "Unknown down option: $1"
        return 2
        ;;
    esac
  fi

  if ! acquire_global_lock; then
    error "Could not reserve the globally named Maven k3s container for cleanup."
    return 1
  fi

  kubeconfig=$(find_kubeconfig 2>/dev/null || true)
  cached_profile=$(read_state_value "$CACHE_PROFILE_FILE")
  inspected_id=""
  if command -v docker >/dev/null 2>&1; then
    inspected_id=$(current_container_id)
  fi

  if [ "$purge_cache" = false ] && [ -z "$inspected_id" ] && [ -z "$kubeconfig" ] && [ -z "$cached_profile" ]; then
    ok "No repository-owned local demo cluster or cache record was found; nothing to remove."
    return 0
  fi

  if ! command -v docker >/dev/null 2>&1 || ! docker info >/dev/null 2>&1; then
    error "Docker must be reachable to remove the Maven-managed k3s cluster or cache."
    return 1
  fi

  if [ "$purge_cache" = true ] && [ -z "$inspected_id" ]; then
    if docker volume inspect "$K3S_CONTAINER" >/dev/null 2>&1; then
      error "The global Maven k3s cache exists without an owned container; refusing to attribute or delete a shared volume."
      error "To purge safely, use 'down --purge-cache' while this checkout's container still exists."
      return 1
    fi
    rm -f "$CONTAINER_ID_FILE" "$CACHE_PROFILE_FILE"
    ok "No local demo container or Maven k3s cache volume was found; nothing to remove."
    return 0
  fi

  if [ -n "$inspected_id" ]; then
    if container_is_owned_by_checkout "$inspected_id"; then
      info "Verified exact container ID ownership for this checkout."
    elif [ -n "$kubeconfig" ] && adopt_verified_live_container "$kubeconfig" "$inspected_id"; then
      cached_profile=$(read_state_value "$CACHE_PROFILE_FILE")
    else
      error "The global '$K3S_CONTAINER' container is not owned by this checkout."
      error "Refusing to remove it. Use the checkout that created it, or inspect it manually before taking action."
      return 1
    fi
  elif [ "$purge_cache" = false ] && [ -z "$kubeconfig" ]; then
    rm -f "$CONTAINER_ID_FILE" "$CACHE_PROFILE_FILE"
    ok "No local demo cluster is running; Maven's shared image cache is preserved."
    return 0
  fi
  if ! command -v mvn >/dev/null 2>&1; then
    error "Maven is required for safe k3s teardown."
    return 1
  fi
  if ! select_java_runtime; then
    error "$JAVA_SELECTION_ERROR"
    return 1
  fi

  if [ -n "$kubeconfig" ]; then
    deployment_profile=$(deployment_profile_for_kubeconfig "$kubeconfig")
  else
    deployment_profile=$cached_profile
  fi
  case "$deployment_profile" in
    test|local) ;;
    *)
      error "The deployment profile cannot be determined safely; refusing cleanup."
      return 1
      ;;
  esac
  write_state_value "$CACHE_PROFILE_FILE" "$deployment_profile" || {
    error "Could not persist the cache ownership profile."
    return 1
  }

  if [ -n "$inspected_id" ] && [ "$(current_container_id)" != "$inspected_id" ]; then
    error "The global k3s container changed after ownership verification; refusing cleanup."
    return 1
  fi

  include_cache=false
  if [ "$purge_cache" = true ]; then
    include_cache=true
    info "Removing the Maven k3s container and its cached image volume."
  else
    info "Removing the Maven k3s container; cached images will be preserved for the next run."
  fi
  if [ -n "$kubeconfig" ]; then
    info "Repository kubeconfig: $(display_path "$kubeconfig")"
  fi

  if [ "$deployment_profile" = test ]; then
    info "Command: mvn -pl it -Ptest -Dk3s.includeCache=$include_cache k3s:rm"
    (
      cd "$REPO_ROOT" || exit 1
      run_with_selected_java mvn -pl it -Ptest \
        -Dk3s.includeCache="$include_cache" k3s:rm
    )
  else
    info "Command: mvn -N -Plocal -Dk3s.includeCache=$include_cache k3s:rm"
    (
      cd "$REPO_ROOT" || exit 1
      run_with_selected_java mvn -N -Plocal \
        -Dk3s.includeCache="$include_cache" k3s:rm
    )
  fi
  remove_status=$?

  if [ "$remove_status" -ne 0 ]; then
    error "Maven could not remove the local k3s cluster."
    return "$remove_status"
  fi

  rm -f "$CONTAINER_ID_FILE" "$CACHE_PROFILE_FILE"
  if [ "$purge_cache" = true ]; then
    ok "Local demo cluster and Maven k3s cache removed."
  else
    ok "Local demo cluster removed; Maven k3s cache preserved."
  fi
}

finish_active_run() {
  original_status=$?
  capture_run_container_ownership
  persist_active_log
  release_global_lock
  return "$original_status"
}

trap finish_active_run EXIT

if ! demo_load_settings; then
  exit 2
fi

command_name=${1:-run}
if [ "$#" -gt 0 ]; then
  shift
fi

case "$command_name" in
  run) cmd_run "$@" ;;
  doctor) cmd_doctor "$@" ;;
  status) cmd_status "$@" ;;
  logs) cmd_logs "$@" ;;
  down) cmd_down "$@" ;;
  help|-h|--help) usage ;;
  *)
    error "Unknown command: $command_name"
    usage >&2
    exit 2
    ;;
esac
