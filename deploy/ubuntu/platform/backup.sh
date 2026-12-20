#!/bin/bash
set -euo pipefail
umask 077
base=/var/backups/personal-agent
install -d -m 700 "$base"
cd "$base"
exec 9>.lock
flock -n 9 || exit 1
stamp=$(date -u +%Y%m%dT%H%M%SZ)
mkdir "$stamp.partial"
tar -C /var/lib/private/personal-agent-native -czf "$stamp.partial/profile.tgz" profile work
tar -tzf "$stamp.partial/profile.tgz" >/dev/null
/usr/bin/python3 -I /opt/agent-portal/archive.py "$stamp.partial/profile.tgz" || logger -p user.err -t agent-archive failed
runuser -u postgres -- pg_dump -Fc personal_agent > "$stamp.partial/database.dump"
pg_restore --list "$stamp.partial/database.dump" >/dev/null
(cd "$stamp.partial" && sha256sum database.dump profile.tgz > SHA256SUMS)
mv "$stamp.partial" "$stamp"
find "$base" -regextype posix-extended -mindepth 2 -maxdepth 2 -type f -mtime +7 -regex '.*/[0-9]{8}T[0-9]{6}Z/(database.dump|profile.tgz|SHA256SUMS)' -delete
find "$base" -regextype posix-extended -mindepth 1 -maxdepth 1 -type d -empty -regex '.*/[0-9]{8}T[0-9]{6}Z' -delete
echo "Snapshot $stamp OK"
