#!/usr/bin/env bash
# Runs the data space demo on a Linux machine of its own. See README.md.
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

usage() {
  cat <<'TEXT'
Usage: ./demo.sh COMMAND

  setup                     Install the demo on this machine, or bring it up to date
  status                    Show whether everything runs, and the addresses
  check                     Try the whole demo once, the way visitors use it

  company add NAME...       Add test companies and print their accounts
      --person "NAME"         Who works there. Repeat it for more people, also later
  company list              List the test companies
  company show NAME...      Print the accounts of a company again
  company remove NAME...    Remove test companies with everything they offer

  reset                     Delete all companies, offers and orders and start afresh
  uninstall                 Remove the demo and its cluster from this machine

The settings are in demo.env, the installed versions in versions.env.
TEXT
}

case "${1:-help}" in
  help | -h | --help)
    usage
    exit 0
    ;;
esac

# k3s belongs to root, so everything here does
if [ "$(id -u)" -ne 0 ]; then
  exec sudo -- "$HERE/demo.sh" "$@"
fi

# shellcheck source=lib/common.sh
. "$HERE/lib/common.sh"
# shellcheck source=lib/machine.sh
. "$HERE/lib/machine.sh"
# shellcheck source=lib/cluster.sh
. "$HERE/lib/cluster.sh"
# shellcheck source=lib/releases.sh
. "$HERE/lib/releases.sh"

# Every step can be repeated: what is already there stays, or is brought up to date.
set_up() {
  check_machine
  install_k3s
  install_helm
  install_cluster_services
  install_releases
  prepare_data_space
  step "Done"
  show_status
}

command=$1
shift
case "$command" in
  setup) ;;
  status | check | company | reset | uninstall)
    command -v k3s >/dev/null || fail "The demo is not installed on this machine. Install it with: ./demo.sh setup"
    ;;
  *)
    usage >&2
    exit 1
    ;;
esac
load_settings

# Two of these at the same time would get in each other's way.
case "$command" in
  setup | reset | uninstall)
    exec 9>/run/data-space-demo.lock
    flock --nonblock 9 || fail "Another ./demo.sh is still at work on this machine. Wait until it is done."
    ;;
esac

case "$command" in
  setup)
    set_up
    ;;
  status)
    show_status
    ;;
  check)
    step "Trying the demo"
    manager check
    info "Everything works. The company used for this is gone again."
    ;;
  company)
    [ $# -gt 0 ] || fail "What about the companies? Use add, list, show or remove."
    case "$1" in
      add | list | show | remove) manager "$@" ;;
      *) fail "Unknown: company $1. Use add, list, show or remove." ;;
    esac
    ;;
  reset)
    confirm "This deletes all companies, their accounts, offers and orders. The certificates stay."
    remove_releases
    set_up
    ;;
  uninstall)
    confirm "This removes k3s from this machine, with the demo and its certificates in it."
    /usr/local/bin/k3s-uninstall.sh
    ;;
esac
