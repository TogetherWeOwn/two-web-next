#!/usr/bin/env bash
set -euo pipefail

if [[ ${GITHUB_ACTIONS:-} != true || ${CI:-} != true ]]; then
  echo 'Vitest Postgres workers require disposable GitHub Actions services.' >&2
  exit 1
fi

cluster_id() {
  local host=$1
  for ((attempt=0; attempt<10; attempt++)); do
    if pg_isready -q -t 1 -h "$host" -U postgres; then
      PGCONNECT_TIMEOUT=5 PGPASSWORD=ci psql -XAt -h "$host" -U postgres -d postgres \
        -v ON_ERROR_STOP=1 -c 'SELECT system_identifier FROM pg_control_system()'
      return
    fi
    sleep 1
  done
  echo "Vitest worker Postgres did not start at $host." >&2
  return 1
}

case "${1:-}" in
  forward)
    git config --global --add safe.directory "$GITHUB_WORKSPACE"
    apt-get update -qq && apt-get install -y -qq --no-install-recommends socat postgresql-client >/dev/null
    for spec in 127.0.0.2:postgres 127.0.0.3:postgres-worker-2; do
      nohup setsid socat "TCP-LISTEN:5432,bind=${spec%:*},reuseaddr,fork" \
        "TCP:${spec#*:}:5432" >/dev/null 2>&1 &
    done
    first=$(cluster_id 127.0.0.2)
    second=$(cluster_id 127.0.0.3)
    if [[ ! $first =~ ^[0-9]+$ || ! $second =~ ^[0-9]+$ || $first == "$second" ]]; then
      echo 'Vitest worker endpoints must resolve to distinct Postgres clusters.' >&2
      exit 1
    fi
    ;;
  prepare)
    for host in 127.0.0.2 127.0.0.3; do
      PGPASSWORD=ci psql -X -h "$host" -U postgres -d postgres -v ON_ERROR_STOP=1 \
        -f ci/disposable-runtime-role.sql -f ci/disposable-runtime-role.sql
      DATABASE_URL="postgres://postgres:ci@$host:5432/postgres" npm run db:migrate
    done
    ;;
  *)
    echo 'Usage: ci/vitest-postgres.sh forward|prepare' >&2
    exit 1
    ;;
esac
