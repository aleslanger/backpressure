#!/usr/bin/env bash
# Install (or uninstall) the backpressure mod for the current user.
#
#   ./install.sh               install from this folder, user scope (every session of this user)
#   ./install.sh --update      pull this folder (if it is a git clone), check it, refresh the install
#   ./install.sh --uninstall   remove the mod and its marketplace entry
#
# The folder is registered as a local marketplace, so Claude Code reads the mod from here:
# after editing it, run /reload-plugins in a session (no reinstall needed).
set -euo pipefail

readonly PLUGIN=backpressure
readonly MARKETPLACE=backpressure
SOURCE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly SOURCE_DIR

die() {
  printf 'install.sh: %s\n' "$*" >&2
  exit 1
}

require_claude() {
  command -v claude >/dev/null || die "'claude' (Claude Code CLI) not found on PATH"
}

check_platform() {
  case "$(uname -s)" in
    Linux)
      if [[ ! -r /proc/pressure/memory ]]; then
        printf 'install.sh: note: /proc/pressure is not readable here; memory/IO stall checks will be skipped\n' >&2
      fi
      ;;
    Darwin)
      printf 'install.sh: note: macOS: memory is judged by the kernel pressure level; there is no I/O stall check\n' >&2
      ;;
    MINGW* | MSYS* | CYGWIN*)
      printf 'install.sh: note: Windows: sampled with PowerShell at most every 30 s; load is estimated; no stall checks\n' >&2
      ;;
    *)
      printf 'install.sh: note: %s is not a supported system; the Linux sensors will be tried\n' "$(uname -s)" >&2
      ;;
  esac
}

install_mod() {
  require_claude
  check_platform
  claude plugin validate "$SOURCE_DIR"
  claude plugin install "$PLUGIN" --marketplace "$SOURCE_DIR" --scope user
  printf '\nInstalled. New Claude Code sessions load it; in a running session run /reload-plugins.\n'
  printf 'Thresholds: claude plugin configure %s@%s\n' "$PLUGIN" "$MARKETPLACE"
}

check_mod() {
  claude plugin validate "$SOURCE_DIR"
  claude plugin test "$SOURCE_DIR"
}

update_mod() {
  require_claude
  # Pull only a clone that tracks a remote branch; a local repository has nothing to pull.
  if git -C "$SOURCE_DIR" rev-parse --abbrev-ref --symbolic-full-name '@{u}' >/dev/null 2>&1; then
    git -C "$SOURCE_DIR" pull --ff-only
  fi
  check_mod
  claude plugin marketplace update "$MARKETPLACE"
  claude plugin update "$PLUGIN@$MARKETPLACE" --scope user
  printf '\nUpdated. New Claude Code sessions load it; in a running session run /reload-plugins.\n'
}

uninstall_mod() {
  require_claude
  claude plugin uninstall "$PLUGIN@$MARKETPLACE"
  claude plugin marketplace remove "$MARKETPLACE"
}

main() {
  case "${1:-}" in
    '') install_mod ;;
    --update) update_mod ;;
    --uninstall) uninstall_mod ;;
    -h | --help) sed -n '2,9p' "${BASH_SOURCE[0]}" ;;
    *) die "unknown argument: $1 (see --help)" ;;
  esac
}

main "$@"
