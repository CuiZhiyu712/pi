#!/bin/bash
# Update the configured portal on this host. The Node workbench runs separately.
set -euo pipefail
cd "$(dirname "$0")"
sudo /usr/local/sbin/agent-backup
command -v pdftotext
python3 -c 'import defusedxml'
sudo -u postgres psql -v ON_ERROR_STOP=1 personal_agent -c 'SET ROLE personal_agent' -f - < spaces.sql
sudo install -m644 gateway.py worker.py archive.py spaces.py parser.py /opt/agent-portal/
sudo install -m644 templates/portal.html templates/spaces.html /opt/agent-portal/templates/
sudo install -m644 agent-parser.socket agent-parser@.service /etc/systemd/system/
sudo install -m644 agent-portal.service agent-knowledge.service /etc/systemd/system/
sudo install -m700 backup.sh /usr/local/sbin/agent-backup
sudo install -m700 health.sh /usr/local/sbin/agent-health
sudo install -m644 http.conf /etc/nginx/sites-available/agent-http
sudo install -m644 https.conf /etc/nginx/sites-enabled/agent
sudo nginx -t
sudo systemctl daemon-reload
sudo systemctl enable --now agent-parser.socket
sudo systemctl restart agent-portal agent-knowledge
sudo systemctl reload nginx
sleep 3
sudo /usr/local/sbin/agent-health
