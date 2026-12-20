FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ripgrep ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package*.json ./
COPY packages/ ./packages/
COPY apps/ ./apps/
RUN npm ci --ignore-scripts --omit=dev --workspace personal-web --no-fund --no-audit
USER node
ENV HOME=/data
WORKDIR /data/work
CMD ["node","/app/packages/personal-web/dist/server.js","--port","4317","--cwd","/data/work","--agent-dir","/data/profile","--api-key-file","/data/deepseek.key"]
