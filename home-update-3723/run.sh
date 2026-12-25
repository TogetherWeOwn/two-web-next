#!/usr/bin/env bash
# Throwaway evidence run for issue 3723. Synthetic data only. Never committed.
set -euo pipefail
label=${1:?label}
cd "$(dirname "$0")/.."
out=$HOME/proof-3723/$label
rm -rf "$out"; mkdir -p "$HOME/proof-3723"
node -v
sha256sum web/src/lib/LiveSentence.svelte
make deps >/tmp/deps.log 2>&1 || { tail -40 /tmp/deps.log; exit 1; }
node_modules/.bin/playwright install --with-deps chromium >/tmp/pw.log 2>&1 || { tail -40 /tmp/pw.log; exit 1; }
if ! docker inspect pg3723 >/dev/null 2>&1; then
  docker run -d --name pg3723 -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_USER=agent_test \
    -e POSTGRES_DB=two_web_next -p 127.0.0.1:5432:5432 \
    postgres:17@sha256:0d938e975177bef9f1f61f3f9dbcf2e0aa0a139568f66d3415ed8892eb97f6ac >/dev/null
fi
docker start pg3723 >/dev/null
for _ in $(seq 60); do docker exec pg3723 pg_isready -q -h 127.0.0.1 -U agent_test -d two_web_next && break; sleep 1; done
grep -q agent-testdb /etc/hosts || echo '127.0.0.1 agent-testdb' | sudo tee -a /etc/hosts >/dev/null
docker exec -i pg3723 psql -Xq -v ON_ERROR_STOP=1 -U agent_test -d two_web_next < ci/disposable-runtime-role.sql
npm --prefix web run build >/tmp/build.log 2>&1 || { tail -60 /tmp/build.log; exit 1; }
DATABASE_URL=postgres://agent_test@agent-testdb:5432/two_web_next WRANGLER_SEND_METRICS=false \
  node --import tsx .proof-3723/probe.mjs "$out"
tar -C "$HOME/proof-3723" -czf "$HOME/proof-3723/$label.tgz" "$label"
echo "EVIDENCE $HOME/proof-3723/$label.tgz"
