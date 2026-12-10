#!/bin/sh
# Publishes the hosted relay and the public pig page to Vercel.
# Needs the Vercel CLI, logged in, and this folder linked to its project (`vercel link`).
set -e
cd "$(dirname "$0")"
(cd ../app && PIGGY_NET=sepolia npx tsx scripts/export-hosted.ts "$@")
vercel deploy --prod --yes 2>&1 | grep -E "Aliased|readyState|Error" || true
