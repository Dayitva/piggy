#!/bin/sh
# Copies the gas-only relay key from app/.env into the Vercel project's settings as RELAYER_KEY,
# without ever showing it on screen. Run once, after the project has been deployed.
cd "$(dirname "$0")"
KEY=$(sed -n 's/^HOSTED_RELAYER_KEY=//p' ../app/.env)
[ -n "$KEY" ] || { echo "HOSTED_RELAYER_KEY is not in app/.env (run app/scripts/new-relayer.ts first)"; exit 1; }
printf '%s' "$KEY" | vercel env add RELAYER_KEY production --sensitive --force >/dev/null && echo "RELAYER_KEY set for production"
