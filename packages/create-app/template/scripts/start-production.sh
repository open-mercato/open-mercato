#!/bin/sh
set -eu

# Keep custom package scripts working while letting stock deployments run Node as PID 1.
if node -e '
  const { scripts } = require("./package.json")
  process.exitCode = scripts?.start === "yarn mercato server start" &&
    scripts.mercato === "node ./scripts/mercato-cli.mjs" ? 0 : 1
'; then
  exec node ./scripts/mercato-cli.mjs server start "$@"
fi

exec yarn start "$@"
