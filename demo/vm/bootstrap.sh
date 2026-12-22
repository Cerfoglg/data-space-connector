#!/usr/bin/env bash

# Installs what the demo needs on a fresh Ubuntu 22.04 or 24.04, or Debian 12 machine:
# Docker Engine, JDK 17, Maven, kubectl, and the small tools of the demo scripts. Run it once as
# root, e.g. `sudo ./demo/vm/bootstrap.sh`, or hand it to the machine as its first-boot script.
# It opens no ports and starts nothing of the demo; demo/VM.md continues from here.

set -euo pipefail

KUBECTL_MINOR="v1.31"

if [ "$(id -u)" -ne 0 ]; then
  echo "Run this script as root (sudo $0)." >&2
  exit 1
fi
if ! command -v apt-get >/dev/null 2>&1 || [ ! -r /etc/os-release ]; then
  echo "This script supports Ubuntu and Debian. Install the tools of demo/README.md by hand elsewhere." >&2
  exit 1
fi
. /etc/os-release
case "$ID" in
  ubuntu|debian) ;;
  *)
    echo "This script supports Ubuntu and Debian, not $ID." >&2
    exit 1
    ;;
esac

export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y ca-certificates curl gnupg git jq lsof openssl openjdk-17-jdk-headless maven

install -m 0755 -d /etc/apt/keyrings

# Docker Engine from Docker's own repository: the demo needs 27 or newer, which the
# distributions' packages do not all have.
if ! command -v docker >/dev/null 2>&1; then
  curl -fsSL "https://download.docker.com/linux/$ID/gpg" -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/$ID $VERSION_CODENAME stable" \
    >/etc/apt/sources.list.d/docker.list
  apt-get update
  apt-get install -y docker-ce docker-ce-cli containerd.io
fi

if ! command -v kubectl >/dev/null 2>&1; then
  curl -fsSL "https://pkgs.k8s.io/core:/stable:/$KUBECTL_MINOR/deb/Release.key" |
    gpg --dearmor --yes -o /etc/apt/keyrings/kubernetes-apt-keyring.gpg
  echo "deb [signed-by=/etc/apt/keyrings/kubernetes-apt-keyring.gpg] https://pkgs.k8s.io/core:/stable:/$KUBECTL_MINOR/deb/ /" \
    >/etc/apt/sources.list.d/kubernetes.list
  apt-get update
  apt-get install -y kubectl
fi

# The cluster's pod network needs bridged traffic to pass through iptables.
modprobe br_netfilter
echo br_netfilter >/etc/modules-load.d/dsc-demo.conf

# The whole cluster runs in one container, so all of its pods share this machine's inotify
# limits. Raised as a precaution: clusters in containers are known to run out of the defaults.
cat >/etc/sysctl.d/90-dsc-demo.conf <<'EOF'
fs.inotify.max_user_instances = 1024
fs.inotify.max_user_watches = 1048576
EOF
# Only this file: `sysctl --system` applies the distribution's settings again too, and stops with an
# error where one of them is read-only, as on machines that share their host's kernel.
sysctl -p /etc/sysctl.d/90-dsc-demo.conf >/dev/null

systemctl enable --now docker

# The demo scripts talk to Docker as the person who runs them.
demo_user=${SUDO_USER:-}
if [ -n "$demo_user" ] && [ "$demo_user" != root ]; then
  usermod -aG docker "$demo_user"
  echo "Added $demo_user to the docker group; log out and in again before running the demo."
fi

echo "Done. Docker $(docker version --format '{{.Server.Version}}'), $(java -version 2>&1 | head -n 1), $(mvn -B -version 2>/dev/null | head -n 1)."
