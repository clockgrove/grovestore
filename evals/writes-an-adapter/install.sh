#!/usr/bin/env bash
# The agent's sandbox has no network, so the package is installed before it starts.
set -euo pipefail
npm init --yes >/dev/null
npm pkg set type=module
npm install --no-audit --no-fund @clockgrove/grovestore
