#!/bin/bash
# Update the configured portal on this host. The Node workbench runs separately.
set -euo pipefail
cd "$(dirname "$0")"
sudo /usr/local/sbin/agent-backup
if ! sudo test -s /opt/agent-encoder/model_quantized.onnx; then bash install-encoder.sh; fi
command -v pdftotext
python3 -c 'import defusedxml, openpyxl, pymysql'
sudo install -d -m700 /etc/personal-agent
if ! sudo test -f /etc/personal-agent/sources.json; then
    sudo install -m600 /dev/null /etc/personal-agent/sources.json
    echo '{}' | sudo tee /etc/personal-agent/sources.json >/dev/null
fi
sudo -u postgres psql -v ON_ERROR_STOP=1 personal_agent -c 'SET ROLE personal_agent' -f - < spaces.sql
sudo -u postgres psql -v ON_ERROR_STOP=1 personal_agent -c 'SET ROLE personal_agent' -f - < flows.sql
sudo -u postgres psql -v ON_ERROR_STOP=1 personal_agent -c 'SET ROLE personal_agent' -f - < datasets.sql
sudo install -m644 datasets.py sources.py /opt/agent-portal/
sudo -u postgres psql -v ON_ERROR_STOP=1 personal_agent -c 'SET ROLE personal_agent' -f - < evaluations.sql
sudo install -m644 evaluations.py example.py example_judge.py judge.py /opt/agent-portal/
sudo -u postgres psql -v ON_ERROR_STOP=1 personal_agent -c 'SET ROLE personal_agent' -f - < unified.sql
sudo install -m644 unified.py bridge.py classification.py shares.py /opt/agent-portal/
for module in runs studio experiments models plugins applications memory rag_eval; do
    sudo -u postgres psql -v ON_ERROR_STOP=1 personal_agent -c 'SET ROLE personal_agent' -f - < "$module.sql"
    sudo install -m644 "$module.py" /opt/agent-portal/
done
sudo install -m644 flows.py graph.py deletion.py libraries.py actions.py clock_mcp.py market.py context_budget.py /opt/agent-portal/
sudo install -d /opt/agent-portal/static
sudo install -m644 static/* /opt/agent-portal/static/
sudo install -m644 gateway.py worker.py archive.py spaces.py parser.py retrieval.py encoder.py /opt/agent-portal/
sudo install -m644 agent-encoder.service /etc/systemd/system/
sudo install -m644 templates/*.html /opt/agent-portal/templates/
sudo install -m644 agent-parser.socket agent-parser@.service /etc/systemd/system/
sudo install -m644 agent-portal.service agent-knowledge.service /etc/systemd/system/
sudo install -m700 backup.sh /usr/local/sbin/agent-backup
sudo install -m700 health.sh /usr/local/sbin/agent-health
sudo install -m644 http.conf /etc/nginx/sites-available/agent-http
sudo install -m644 https.conf /etc/nginx/sites-enabled/agent
sudo nginx -t
sudo systemctl daemon-reload
sudo systemctl enable --now agent-parser.socket
sudo systemctl enable agent-encoder
sudo systemctl restart agent-encoder
sudo systemctl restart agent-portal agent-knowledge
sudo systemctl reload nginx
sleep 3
sudo /usr/local/sbin/agent-health
