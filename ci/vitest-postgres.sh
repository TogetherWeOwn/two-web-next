#!/usr/bin/env bash
set -euo pipefail

if [[ ${GITHUB_ACTIONS:-} != true || ${CI:-} != true ]]; then
  echo 'Vitest Postgres workers require disposable GitHub Actions services.' >&2
  exit 1
fi

cluster_id() {
  local host=$1 port=${2:-5432}
  for ((attempt=0; attempt<10; attempt++)); do
    if pg_isready -q -t 1 -h "$host" -p "$port" -U postgres; then
      PGCONNECT_TIMEOUT=5 PGPASSWORD=ci psql -XAt -h "$host" -p "$port" -U postgres -d postgres \
        -v ON_ERROR_STOP=1 -c 'SELECT system_identifier FROM pg_control_system()'
      return
    fi
    sleep 1
  done
  echo "Vitest worker Postgres did not start at $host:$port." >&2
  return 1
}

case "${1:-}" in
  forward)
    git config --global --add safe.directory "$GITHUB_WORKSPACE"
    apt-get update -qq && apt-get install -y -qq --no-install-recommends socat postgresql-client >/dev/null
    for spec in 127.0.0.2:5432:postgres 127.0.0.3:5432:postgres-worker-2 \
                127.0.0.1:15432:postgres 127.0.0.1:15433:postgres-worker-2; do
      listener=${spec%:*}
      nohup setsid socat "TCP-LISTEN:${listener#*:},bind=${listener%:*},reuseaddr,fork" \
        "TCP:${spec##*:}:5432" >/dev/null 2>&1 &
    done
    # Import verification fixtures compare two schemas through a hostname
    # and its resolved IPv4 address. Both forms reach the worker's cluster.
    printf '%s\n' '127.0.0.2 vitest-postgres-1' '127.0.0.3 vitest-postgres-2' >> /etc/hosts
    first=$(cluster_id vitest-postgres-1)
    second=$(cluster_id vitest-postgres-2)
    if [[ ! $first =~ ^[0-9]+$ || ! $second =~ ^[0-9]+$ || $first == "$second" ]]; then
      echo 'Vitest worker endpoints must resolve to distinct Postgres clusters.' >&2
      exit 1
    fi
    # Operator CLIs keep their original local-host admission rules.
    cli_first=$(cluster_id 127.0.0.1 15432)
    cli_second=$(cluster_id 127.0.0.1 15433)
    if [[ $first != "$cli_first" || $second != "$cli_second" ]]; then
      echo 'Vitest operator fixture endpoints must reach their assigned Postgres clusters.' >&2
      exit 1
    fi
    ;;
  prepare)
    for host in vitest-postgres-1 vitest-postgres-2; do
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
