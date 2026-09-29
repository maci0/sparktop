#!/usr/bin/env bash
#
# Lint the shell, Python and YAML the TypeScript compiler never sees.
#
#   ./scripts/lint.sh          # everything, which is what `bun run lint` runs
#   ./scripts/lint.sh sh|py|yaml
#
# The three tools are the ones CI installs, at the versions in
# scripts/lint-tools.env. Missing or mismatched tools are reported by name with
# the command that fixes them, rather than left to fail somewhere inside a
# half-run lint.
#
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO"

# A version-pinning file, not a shell script, and linted as one: shellcheck
# cannot follow it without -x over every file it is pointed at.
# shellcheck disable=SC1091
. "$REPO/scripts/lint-tools.env"

die() { printf 'lint: %s\n' "$1" >&2; exit 1; }

# require <command> <version-constraint> <install-command>
#
# The constraint is empty for tools CI cannot pin, which are then only checked
# for presence.
require() {
  local cmd="$1" want="$2" install="$3"
  command -v "$cmd" >/dev/null 2>&1 || die "$cmd is not on PATH. Install it with: $install"

  [ -z "$want" ] && return 0

  local got
  case "$cmd" in
    ruff) got="$(ruff --version | awk '{print $2}')" ;;
    *) got="$("$cmd" --version 2>&1 | head -1 | awk '{print $NF}')" ;;
  esac
  [ "$got" = "$want" ] && return 0
  die "$cmd $got is installed but this repository is verified against $cmd $want.
    Install the pinned version with: $install"
}

lint_sh() {
  require shellcheck "" "apt-get install shellcheck, or brew install shellcheck"
  shellcheck scripts/*.sh
}

lint_py() {
  require ruff "$RUFF_VERSION" "uv tool install --from ruff==$RUFF_VERSION ruff"
  ruff check scripts/
  ruff format --check scripts/
}

lint_yaml() {
  require yamllint "$YAMLLINT_VERSION" "uv tool install --from yamllint==$YAMLLINT_VERSION yamllint"
  yamllint .github/workflows/ docker-compose.yml
}

case "${1:-all}" in
  all) lint_sh; lint_py; lint_yaml ;;
  sh) lint_sh ;;
  py) lint_py ;;
  yaml) lint_yaml ;;
  *) die "unknown target '$1'. Use one of: all, sh, py, yaml" ;;
esac
