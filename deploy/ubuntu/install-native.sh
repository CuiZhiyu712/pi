#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
[[ $(uname -m) == x86_64 ]] || { echo "Requires x86_64"; exit 1; }
if [[ -n $(ss -H -ltn 'sport = :4317') ]]; then
  echo "Port 4317 already in use. Check http://127.0.0.1:4317/api/state"
  exit 1
fi
echo 'e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17  agent-node24.tar.xz' | sha256sum -c -
sudo apt-get update
sudo apt-get install -y ca-certificates curl xz-utils git ripgrep
mkdir -p runtime
tar -xJf agent-node24.tar.xz --strip-components=1 -C runtime
tar -xzf personal-agent.tgz
export PATH="$PWD/runtime/bin:$PATH"
for registry in https://registry.npmmirror.com https://registry.npmjs.org; do
  if npm ci --ignore-scripts --omit=dev --workspace personal-web --no-fund --no-audit --fetch-retries=1 --registry="$registry"; then
    installed=yes
    break
  fi
done
[[ ${installed:-no} == yes ]] || exit 1
sudo install -d -m 755 /opt/personal-agent
release=$(sudo mktemp -d /opt/personal-agent/release.XXXXXXXX)
sudo cp -a runtime packages apps node_modules package.json "$release/"
sudo chown -R root:root "$release"
sudo chmod -R a+rX "$release"
if ! sudo test -s /etc/personal-agent-deepseek.key; then
  read -rsp 'DeepSeek API key (hidden): ' key
  echo
  [[ "$key" =~ ^sk-[A-Za-z0-9_-]{12,}$ ]] || { echo "Invalid key format"; exit 1; }
  sudo install -m 600 /dev/null /etc/personal-agent-deepseek.key
  printf '%s\n' "$key" | sudo tee /etc/personal-agent-deepseek.key >/dev/null
  unset key
fi
sudo tee /etc/systemd/system/personal-agent-native.service >/dev/null <<UNIT
[Unit]
Description=Personal Agent Workbench
After=network.target
[Service]
DynamicUser=yes
StateDirectory=personal-agent-native
StateDirectoryMode=0700
WorkingDirectory=/var/lib/personal-agent-native
Environment=HOME=/var/lib/personal-agent-native
Environment=PATH=$release/runtime/bin:/usr/bin:/bin
LoadCredential=deepseek.key:/etc/personal-agent-deepseek.key
ExecStartPre=/usr/bin/mkdir -p work profile
ExecStart=$release/runtime/bin/node $release/packages/personal-web/dist/server.js --port 4317 --cwd /var/lib/personal-agent-native/work --agent-dir /var/lib/personal-agent-native/profile --api-key-file %d/deepseek.key
ProtectHome=yes
PrivateTmp=yes
NoNewPrivileges=yes
MemoryMax=2G
TasksMax=256
Restart=on-failure
RestartSec=5
[Install]
WantedBy=multi-user.target
UNIT
sudo systemctl daemon-reload
sudo systemctl enable personal-agent-native
sudo systemctl restart personal-agent-native
for i in {1..30}; do
  if curl -fs --max-time 2 http://127.0.0.1:4317/api/state >/dev/null; then
    echo "Workbench ready on 127.0.0.1:4317"
    exit 0
  fi
  sleep 1
done
sudo journalctl -u personal-agent-native -n 20 --no-pager
exit 1
