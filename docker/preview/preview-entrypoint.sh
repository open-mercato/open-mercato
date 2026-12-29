#!/bin/sh
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
APP_ROOT="${OM_PREVIEW_APP_ROOT:-/app}"
PREVIEW_ENV_FILE="$(mktemp "${TMPDIR:-/tmp}/om-preview-env.XXXXXX")"
chmod 600 "$PREVIEW_ENV_FILE"
trap 'rm -f "$PREVIEW_ENV_FILE"' EXIT

# Fail closed before any install, build, or boot step if required per-environment
# preview credentials are missing, weak, or set to published repository defaults.
node "$SCRIPT_DIR/preview-preflight.mjs" --write-env "$PREVIEW_ENV_FILE"
# shellcheck source=/dev/null
. "$PREVIEW_ENV_FILE"
rm -f "$PREVIEW_ENV_FILE"

cd "$APP_ROOT"
yarn install

yarn build:packages
yarn generate
yarn build:packages

if [ -n "${DATABASE_URL:-}" ]; then
  export NODE_ENV=production
  export PORT="${PORT:-5001}"
  export HOSTNAME="${HOSTNAME:-0.0.0.0}"
  yarn build:app
  yarn db:migrate
  yarn initialize -- --skip-if-initialized
  exec yarn workspace @open-mercato/app start
fi

exec yarn test:integration:ephemeral:start
