#!/bin/bash
set -euo pipefail
systemctl is-active --quiet personal-agent-native
systemctl is-active --quiet agent-portal
systemctl is-active --quiet agent-knowledge
systemctl is-active --quiet agent-encoder
cd /opt/agent-portal
python3 -c 'from retrieval import encode; assert encode("检索服务检查") is not None'
curl -fsS --max-time 8 http://127.0.0.1:4317/api/state >/dev/null
curl -fsS --max-time 8 --connect-to 49.234.14.236:443:127.0.0.1:443 https://49.234.14.236/account/ >/dev/null
test "$(curl --max-time 8 --connect-to 49.234.14.236:443:127.0.0.1:443 -sS -w '%{http_code}' -o /dev/null https://49.234.14.236/api/state)" = 401
openssl x509 -in /etc/letsencrypt/live/49.234.14.236/fullchain.pem -noout -checkend 86400
test "$(REDISCLI_AUTH=$(cat /etc/personal-agent/redis.password) redis-cli ping)" = PONG
PGPASSWORD=$(cat /etc/personal-agent/postgres.password) psql -h 127.0.0.1 -U personal_agent -v ON_ERROR_STOP=1 -c "SELECT '[1,0]'::vector <=> '[1,0]'::vector" >/dev/null
test "$(df --output=avail / | tail -1)" -gt 2097152
echo "Agent health OK"
