#!/usr/bin/env bash
#
# Build the shipped web bundle twice and prove the two are byte-identical.
#
# Neither build is allowed to depend on where it ran, what timezone the host is
# set to, or the locale's collation order, so the second build runs from a
# differently-named directory under a different TZ and LC_ALL. A build that
# embeds a timestamp, an absolute path, or a locale-dependent sort order
# disagrees here, which is cheaper to find in CI than from a bad release.
#
# Scope: packages/web/dist only. That is the artifact the image ships, and it
# holds. packages/server/dist is not covered: `bun build` inlines the absolute
# build directory into every CJS `__dirname` it resolves, it exposes no
# prefix-map equivalent to esbuild's, and that bundle is not shipped — the
# image runs packages/server/src directly. Revisit if it ever becomes one.
#
#   ./scripts/check-reproducible.sh
#
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO"

OUTPUT=packages/web/dist

# Outside the tree, and not merely "somewhere else": the second copy has no
# .git, so Tailwind walks up from it looking for a project root. Under /tmp it
# finds nothing, under a directory inside this checkout it finds this one and
# scans the outer tree as well, which changes the emitted CSS and fails the
# comparison for a reason that has nothing to do with the build.
WORK="$(mktemp -d "${TMPDIR:-/tmp}/sparktop-repro.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

snapshot() {
  [ -d "$OUTPUT" ] || { echo "build produced no $OUTPUT" >&2; exit 1; }
  mkdir -p "$1"
  cp -a "$OUTPUT/." "$1/"
}

# 1. Baseline build, in the checkout, under the host's own ambient settings.
bun install --frozen-lockfile >/dev/null
bun run build:web >/dev/null
snapshot "$WORK/a"

# 2. Same source, different directory, timezone and locale.
SECOND="$WORK/build-two/some-much-longer-directory-name"
mkdir -p "$SECOND"
tar -cf - --exclude=node_modules --exclude=.git --exclude=dist --exclude=.scratch \
  -C "$REPO" . | tar -xf - -C "$SECOND"
cd "$SECOND"
TZ=Pacific/Kiritimati LC_ALL=C bun install --frozen-lockfile >/dev/null
TZ=Pacific/Kiritimati LC_ALL=C bun run build:web >/dev/null
snapshot "$WORK/b"

cd "$REPO"

# Plain diff -r, not diffoscope: comparing whole trees through diffoscope
# reports every mtime and inode as a difference and buries a real one.
if diff -r "$WORK/a" "$WORK/b"; then
  echo "reproducible: both builds byte-identical"
fi
