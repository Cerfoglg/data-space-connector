# The machine: is it big enough, and k3s and Helm on it.
# shellcheck shell=bash

check_machine() {
  step "Checking this machine"
  [ "$(uname -s)" = Linux ] && [ -d /run/systemd/system ] ||
    fail "The demo needs a Linux machine with systemd, for example Ubuntu 24.04."
  local tool
  for tool in curl tar sha256sum awk sed; do
    command -v "$tool" >/dev/null || fail "Please install $tool first."
  done

  # Scorpio, the data broker, is published for x86-64 only
  if [ "$(uname -m)" != x86_64 ] && [ -z "$(find /proc/sys/fs/binfmt_misc -name '*rosetta*' -o -name 'qemu-x86_64' 2>/dev/null)" ]; then
    fail "This machine has a $(uname -m) processor. The demo needs x86-64 (Intel or AMD)."
  fi

  local memory disk
  memory=$(awk '/^MemTotal/ { print int($2 / 1024 / 1024 + 0.5) }' /proc/meminfo)
  disk=$(df --output=avail -BG / | tail -n 1 | tr -dc 0-9)
  info "$(uname -m), $(nproc) processors, $memory GB of memory, $disk GB of free disk"
  [ "$memory" -ge 15 ] || warn "16 GB of memory are recommended."
  [ -d /var/lib/rancher/k3s ] || [ "$disk" -ge 40 ] || warn "40 GB of free disk are recommended."

  if [ ! -d /var/lib/rancher/k3s ] && command -v ss >/dev/null && ss -Hltn '( sport = :80 or sport = :443 )' | grep -q .; then
    fail "Another program on this machine already uses port 80 or 443."
  fi

  check_names
}

# Every address of the demo must lead here. Let's Encrypt refuses the certificates otherwise.
check_names() {
  local host
  for host in $(hosts); do
    timeout 5 getent ahosts "$host" >/dev/null && continue
    if [ "$DEMO_CERTIFICATES" = private ]; then
      warn "The name $host leads nowhere from here. Make sure that it does on the computer with your browser."
      return 0
    fi
    fail "The name $host leads nowhere. Create DNS records of type A for $DEMO_DOMAIN and *.$DEMO_DOMAIN with the address of this machine. New records can take a few minutes."
  done
  info "$DEMO_DOMAIN leads to $(getent ahosts "$DEMO_DOMAIN" | awk '{ print $1; exit }')"
}

install_k3s() {
  if [ "$(k3s --version 2>/dev/null | awk 'NR == 1 { print $3 }')" != "$K3S_VERSION" ]; then
    step "Installing k3s $K3S_VERSION"
    local installer
    installer=$(mktemp)
    # the installer of exactly this version, which checks what it downloads
    curl -sSfL --retry 3 -o "$installer" "https://raw.githubusercontent.com/k3s-io/k3s/${K3S_VERSION/+/%2B}/install.sh"
    INSTALL_K3S_VERSION=$K3S_VERSION sh "$installer"
    rm -f "$installer"
  fi
  local _
  for _ in $(seq 60); do
    kubectl wait --for=condition=Ready node --all --timeout=60s >/dev/null 2>&1 && return 0
    sleep 2
  done
  fail "k3s did not start. Look at: journalctl -u k3s"
}

install_helm() {
  [ "$(helm version --template '{{ .Version }}' 2>/dev/null)" != "$HELM_VERSION" ] || return 0
  step "Installing Helm $HELM_VERSION"
  local folder archive
  folder=$(mktemp -d)
  archive="helm-$HELM_VERSION-linux-$(uname -m | sed -e s/x86_64/amd64/ -e s/aarch64/arm64/).tar.gz"
  curl -sSfL --retry 3 -o "$folder/$archive" "https://get.helm.sh/$archive"
  curl -sSfL --retry 3 -o "$folder/$archive.sha256sum" "https://get.helm.sh/$archive.sha256sum"
  (cd "$folder" && sha256sum --check --quiet "$archive.sha256sum") || fail "The download of Helm is damaged."
  tar -xzf "$folder/$archive" -C "$folder" --strip-components=1
  install -m 755 "$folder/helm" /usr/local/bin/helm
  rm -rf "$folder"
}
