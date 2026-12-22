#!/bin/sh
set -eu
umask 077
app="$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)"
key_file="${MEMOBRANCH_SECRET_PATH:-/run/secrets/master_key}"
if [ -f "$key_file" ]; then
  AMEM_MASTER_KEY="$(cat "$key_file")"
  test -n "$AMEM_MASTER_KEY" || exit 1
  export AMEM_MASTER_KEY
else
  echo "Missing master key file" >&2
  exit 1
fi
if [ "${1:-}" = serve ] && [ ! -f agent-memory.json ]; then
  if ! node -e "if (require('node:fs').readdirSync('.').length) process.exit(1)"; then
    echo "Refusing to initialize a nonempty directory" >&2
    exit 1
  fi
  node "$app/dist/cli.js" init
fi
exec node "$app/dist/cli.js" "$@"
