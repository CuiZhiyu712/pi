#!/usr/bin/env bash
# Run the full portal integration checks on private Unix sockets with synthetic data only.
set -euo pipefail
cd "$(dirname "$0")"
pg=$(pg_config --bindir)
tmp=$(mktemp -d /tmp/agent-sandbox.XXXXXXXX)
cleanup() {
    for pid in ${encoder:-} ${redis:-}; do
        kill "$pid" 2>/dev/null || true
        wait "$pid" 2>/dev/null || true
    done
    if [[ -f "$tmp/db/postmaster.pid" ]]; then
        "$pg/pg_ctl" -D "$tmp/db" -m immediate -w stop >/dev/null || return
    fi
    rm -rf -- "$tmp"
}
trap cleanup EXIT
"$pg/initdb" -D "$tmp/db" --no-locale -E UTF8 --auth-local=peer --auth-host=reject >/dev/null
"$pg/pg_ctl" -D "$tmp/db" -l "$tmp/log" -o "-h '' -k $tmp -c shared_buffers=32MB" -w start >/dev/null
export PGHOST="$tmp" PGPORT=5432 PGUSER="$(id -un)" PGDATABASE=agent_check_local
export CREDENTIALS_DIRECTORY="$tmp" PGOPTIONS="-c client_min_messages=warning"
createdb "$PGDATABASE"
psql -q -v ON_ERROR_STOP=1 -c 'CREATE EXTENSION vector'
cp -r *.py *.sql templates static "$tmp/"
cd "$tmp"
touch redis postgres
sed -i "s|/run/agent-encoder/embed.sock|$tmp/embed.sock|g" encoder.py retrieval.py
sed -i 's/host="127.0.0.1", dbname="personal_agent"/host=os.environ["PGHOST"], dbname=os.environ["PGDATABASE"]/;s/user="personal_agent"/user=os.environ["PGUSER"]/;s/redis.Redis(password=/redis.Redis(unix_socket_path=str(credentials \/ "redis.sock"), password=/' gateway.py
grep -Fq 'host=os.environ["PGHOST"]' gateway.py
grep -Fq 'redis.sock' gateway.py
grep -Fq "$tmp/embed.sock" retrieval.py
redis-server --port 0 --unixsocket "$tmp/redis.sock" --save "" --dir "$tmp" > redis.log &
redis=$!
(cd /opt/agent-encoder && exec bin/python "$tmp/encoder.py") &
encoder=$!
for i in {1..100}; do
    [[ -S embed.sock && -S redis.sock ]] && break
    sleep .1
done
test -S embed.sock && test -S redis.sock || exit 1
python3 -c 'import gateway; gateway.initialize("fixture")'
for pass in 1 2; do
    for module in spaces flows datasets evaluations unified runs studio experiments models plugins applications memory rag_eval; do
        psql -q -v ON_ERROR_STOP=1 -f "$module.sql"
    done
done
for suite in verify_context_budget verify_graph verify_runs verify_stream verify_actions verify_rag_eval verify_memory; do
    echo "$suite"
    python3 "$suite.py"
done
