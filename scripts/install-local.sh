#!/usr/bin/env bash
set -euo pipefail

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TARGET="$HOME/.gemini/config/plugins/mira-context-hud"
RESET_MANIFEST=0
while [ $# -gt 0 ]; do
  case "$1" in
    --target)
      TARGET="${2:?missing target dir}"
      shift 2
      ;;
    --reset-manifest)
      RESET_MANIFEST=1
      shift
      ;;
    *)
      echo "unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

mkdir -p "$TARGET"
EXCLUDES=(--exclude '.git/' --exclude 'tests/' --exclude 'node_modules/' --exclude '.DS_Store')
MANIFEST_REL='sidecars/dashboard/sidecar.json'
if [ "$RESET_MANIFEST" != 1 ] && [ -f "$TARGET/$MANIFEST_REL" ]; then
  EXCLUDES+=(--exclude "$MANIFEST_REL")
  MANIFEST_MODE='preserved-existing'
else
  MANIFEST_MODE='copied'
fi

rsync -a --delete "${EXCLUDES[@]}" "$SRC_DIR/" "$TARGET/"
printf 'installed mira-context-hud -> %s (sidecar.json %s)\n' "$TARGET" "$MANIFEST_MODE"
