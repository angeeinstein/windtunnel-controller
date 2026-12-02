#!/usr/bin/env bash
# Install or update the wind tunnel controller with one command:
#
#   curl -fsSL https://raw.githubusercontent.com/angeeinstein/windtunnel-controller/main/install.sh | bash
#
# Demo with simulated hardware on any Debian 13 machine (e.g. a Proxmox container):
#
#   curl -fsSL https://raw.githubusercontent.com/angeeinstein/windtunnel-controller/main/install.sh | bash -s -- --profile demo
#
# Not installed yet: clones the repository, installs the toolchain, asks for the Wi-Fi
# country and time zone (./windtunnel setup) and applies everything (./windtunnel apply).
# Already installed: gets the newest version and applies it (./windtunnel update).
#
# Environment overrides:
#   WT_DIR     checkout location (default: ~/windtunnel-controller)
#   WT_REPO    clone URL (default: the GitHub repository)
#   WT_BRANCH  branch to track (default: main; saved in config/local.yml)
set -euo pipefail

DIR="${WT_DIR:-$HOME/windtunnel-controller}"
REPO="${WT_REPO:-https://github.com/angeeinstein/windtunnel-controller.git}"
BRANCH="${WT_BRANCH:-main}"
PROFILE=""

die() { echo "windtunnel install: $*" >&2; exit 1; }

while (($#)); do
  case "$1" in
    --profile) PROFILE="${2:-}"; shift 2 || die "--profile needs a value (tunnel or demo)" ;;
    --profile=*) PROFILE="${1#*=}"; shift ;;
    -h | --help) sed -n '2,17p' "$0" 2>/dev/null || true; exit 0 ;;
    *) die "unknown option '$1' (use --profile tunnel|demo)" ;;
  esac
done
[[ -z "$PROFILE" || "$PROFILE" == tunnel || "$PROFILE" == demo ]] || die "unknown profile '$PROFILE' (tunnel or demo)"
[[ -z "$PROFILE" ]] || export WT_PROFILE="$PROFILE"
# Only an explicit WT_BRANCH is saved; otherwise config/local.yml keeps its branch.
[[ -z "${WT_BRANCH:-}" ]] || export WT_BRANCH

# The tunnel Pi is set up by its desktop user (sudo is used where needed); a demo machine
# may be set up as root (a fresh Debian container often has no other account).
existing_profile="$(sed -n 's/^wt_profile:[[:space:]]*"\{0,1\}\([a-z]*\).*/\1/p' "$DIR/config/local.yml" 2>/dev/null | head -n 1 || true)"
if [[ $EUID -eq 0 && "${PROFILE:-$existing_profile}" != demo ]]; then
  die "run this as your normal (desktop) user, not root; sudo is used where needed. For a demo machine add: --profile demo"
fi

# When piped from curl, stdin is this script: questions must read the terminal.
interactive() {
  if { : </dev/tty; } 2>/dev/null; then "$@" </dev/tty; else "$@"; fi
}

if ! command -v git >/dev/null; then
  if [[ $EUID -eq 0 ]]; then
    apt-get update && apt-get install -y git ca-certificates
  else
    command -v sudo >/dev/null || die "git and sudo are missing; install git first (as root: apt-get install git)"
    sudo apt-get update && sudo apt-get install -y git ca-certificates
  fi
fi

if [[ ! -e "$DIR" ]]; then
  echo "Cloning $REPO ($BRANCH) into $DIR"
  git clone --branch "$BRANCH" "$REPO" "$DIR"
  cd "$DIR"
  interactive ./windtunnel setup
  interactive ./windtunnel apply
  exit 0
fi

[[ -d "$DIR/.git" ]] || die "$DIR exists but is not a Git checkout; move it away or set WT_DIR"
cd "$DIR"
echo "Found $DIR: getting the newest version and applying it."
interactive ./windtunnel setup
interactive ./windtunnel update
