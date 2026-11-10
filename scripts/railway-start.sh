#!/bin/sh
# Railway entry point. BC_SERVICE picks the process: api (default) or worker.
# The API service also applies migrations and role grants before it starts.
set -e
case "${BC_SERVICE:-api}" in
  worker) exec node workers/import-worker/src/main.ts ;;
  api)
    node packages/db/src/migrate.ts
    node packages/db/src/dev-roles.ts
    exec node apps/api/src/main.ts ;;
  *) echo "Unknown BC_SERVICE: $BC_SERVICE" >&2; exit 1 ;;
esac
