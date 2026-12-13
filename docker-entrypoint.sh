#!/bin/sh
set -eu

if [ "${RUN_MIGRATIONS:-true}" != "false" ]; then
  node adapters/db/migrate.js
fi

exec node apps/server/src/entry.node.js
