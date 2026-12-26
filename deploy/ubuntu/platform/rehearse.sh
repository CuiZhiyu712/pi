#!/bin/bash
# Restore a snapshot into a disposable database. Never start a worker against this copy.
set -euo pipefail
cd "$(dirname "$0")"
scratch=$(mktemp -d /tmp/agent-release-XXXXXXXX)
db="agent_check_${RANDOM}_$$"
sudo -u postgres createdb -O personal_agent "$db"
trap 'sudo -u postgres dropdb "$db"; sudo rm -rf -- "$scratch"' EXIT
backup=$(sudo find /var/backups/personal-agent -mindepth 2 -maxdepth 2 -name database.dump | grep -E '/[0-9]{8}T[0-9]{6}Z/' | sort | tail -1)
sudo bash -c 'cd "$1"; sha256sum -c SHA256SUMS' _ "$(dirname "$backup")"
sudo bash -c 'runuser -u postgres -- pg_restore --exit-on-error -d "$1" < "$2"' _ "$db" "$backup"
cp -r *.py templates static "$scratch/"
sed -i "s/dbname=\"personal_agent\"/dbname=\"$db\"/" "$scratch/gateway.py" "$scratch/verify_retrieval.py"
grep -q "dbname=\"$db\"" "$scratch/gateway.py"
sudo chown -R root:root "$scratch"
sudo chmod 755 "$scratch"
for pass in 1 2; do
 for module in spaces flows datasets evaluations unified runs studio experiments models plugins applications memory rag_eval; do
    sudo -u postgres psql -q -v ON_ERROR_STOP=1 "$db" -c 'SET ROLE personal_agent; SET client_min_messages=warning' -f - < "$module.sql"
 done
done
cd "$scratch"
for suite in verify_graph verify_judge verify_runs verify_experiments verify_plugins verify_applications verify_retrieval verify_stream verify_libraries verify_actions; do
  sudo -u agent-portal -g agent-search env CREDENTIALS_DIRECTORY=/run/credentials/agent-portal.service python3 "$suite.py"
done
