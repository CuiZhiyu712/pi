#!/usr/bin/env bash
# Private PostgreSQL cluster and BGE process, no application credentials.
set -euo pipefail
cd "$(dirname "$0")/.."
pg=$(pg_config --bindir)
model=/opt/agent-encoder
tmp=$(mktemp -d /tmp/rag-bench.XXXXXXXX)
cleanup() {
    if [[ -n ${encoder:-} ]]; then
        kill "$encoder" 2>/dev/null || true
        wait "$encoder" 2>/dev/null || true
    fi
    if [[ -f "$tmp/db/postmaster.pid" ]]; then
        "$pg/pg_ctl" -D "$tmp/db" -m immediate -w stop >/dev/null || return
    fi
    rm -rf -- "$tmp"
}
trap cleanup EXIT
"$pg/initdb" -D "$tmp/db" --no-locale -E UTF8 --auth-local=peer --auth-host=reject >/dev/null
"$pg/pg_ctl" -D "$tmp/db" -l "$tmp/log" -o "-h '' -k $tmp -c shared_buffers=32MB" -w start >/dev/null
cp ./*.py "$tmp/"
# Only change the socket location in disposable copies.
sed -i "s|/run/agent-encoder/embed.sock|$tmp/embed.sock|g" "$tmp/encoder.py" "$tmp/retrieval.py"
grep -Fq "$tmp/embed.sock" "$tmp/encoder.py"
grep -Fq "$tmp/embed.sock" "$tmp/retrieval.py"
touch "$tmp/redis"
(cd "$model" && exec bin/python "$tmp/encoder.py") &
encoder=$!
for i in {1..100}; do
    [[ -S "$tmp/embed.sock" ]] && break
    kill -0 "$encoder"
    sleep 0.1
done
test -S "$tmp/embed.sock"
entry=benchmark.py
if [[ ${1:-} == --passages ]]; then
    entry=passages.py
    shift
fi
CREDENTIALS_DIRECTORY="$tmp" PYTHONPATH="$tmp" python3 "rag_bench/$entry" "$tmp" "$@"
