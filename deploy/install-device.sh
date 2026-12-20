#!/bin/sh
set -eu

if ! command -v bun >/dev/null 2>&1; then
  echo "Bun is required. Install it from https://bun.sh" >&2
  exit 1
fi

ROOT_DIR=$(CDPATH= cd "$(dirname "$0")/.." && pwd)
exec bun "$ROOT_DIR/deploy/install-device.ts" "$@"
