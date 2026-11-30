#!/usr/bin/env bash
# PAB setup for macOS and Linux: ./setup.sh   (uninstall: ./setup.sh --uninstall)
set -euo pipefail
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js 20 or newer is required. Install it from https://nodejs.org (or: brew install node) and run ./setup.sh again."
  exit 1
fi
major="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$major" -lt 20 ]; then
  echo "Node.js 20 or newer is required, found $(node --version). Update it from https://nodejs.org and run ./setup.sh again."
  exit 1
fi
exec node installer/setup.mjs "$@"
