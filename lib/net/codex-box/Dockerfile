# The Codex box image: the app's sandbox base image plus the Codex CLI (pinned to the host's version) and the egress proxy.
# Built by lib/net/codex-box (buildArgv): docker build -t mm-codex-box:0.173.0 --build-arg BASE_IMAGE=<sandbox image> -f Dockerfile .
# Used two ways: one fresh container per served call (`sleep infinity`, then `docker exec -i ... codex app-server`), and the
# egress proxy container (`node /opt/codex-box/egress-proxy.js`). It holds no sign-in: the owner's auth.json is bind-mounted
# read-only at run time.
ARG BASE_IMAGE=agent-hub-sandbox:latest
FROM ${BASE_IMAGE}
ARG CODEX_VERSION=0.173.0
USER root
RUN npm install -g "@openai/codex@${CODEX_VERSION}" && npm cache clean --force
COPY egress-proxy.js /opt/codex-box/egress-proxy.js
RUN chmod 0644 /opt/codex-box/egress-proxy.js
CMD ["sleep", "infinity"]
