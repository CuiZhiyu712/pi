#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
if ! command -v docker >/dev/null; then
  sudo apt-get update
  sudo apt-get install -y docker.io
fi
sudo systemctl enable --now docker
if sudo docker container inspect personal-agent >/dev/null 2>&1; then
  echo "Container personal-agent already exists. No changes made to it."
  exit 1
fi
sudo docker build -t personal-agent:local .
sudo install -d -m 700 -o 1000 -g 1000 /var/lib/personal-agent{,/work,/profile}
if ! sudo test -s /var/lib/personal-agent/deepseek.key; then
  read -rsp 'DeepSeek API key (hidden): ' key
  echo
  [[ "$key" =~ ^sk-[A-Za-z0-9_-]{12,}$ ]] || { echo "Invalid key format"; exit 1; }
  sudo install -m 600 -o 1000 -g 1000 /dev/null /var/lib/personal-agent/deepseek.key
  printf '%s\n' "$key" | sudo tee /var/lib/personal-agent/deepseek.key >/dev/null
  unset key
fi
sudo docker run -d --name personal-agent --restart unless-stopped --network host \
  --memory 2g --cpus 3 --pids-limit 256 --cap-drop ALL --security-opt no-new-privileges \
  --log-opt max-size=10m --log-opt max-file=3 -v /var/lib/personal-agent:/data personal-agent:local
for i in {1..60}; do
  if sudo docker exec personal-agent node -e 'fetch("http://127.0.0.1:4317/api/state").then(async r=>{if(!r.ok||!(await r.json()).workspace)process.exit(1)})' >/dev/null 2>&1; then
    echo "Workbench ready on 127.0.0.1:4317"
    exit 0
  fi
  sleep 1
done
echo "Check startup with sudo docker logs --tail 30 personal-agent"
exit 1
