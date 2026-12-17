# The sealed browser image: Node + Playwright + Chromium, nothing else. Built by lib/browser-box (buildArgv):
#   docker build -t mm-browser-box:<playwright version> --label hub.dockerfile=<hash> -f Dockerfile .
# Used two ways: one throwaway container per browsing session (`node /opt/browser-box/driver.js`, JSON lines on stdin/stdout)
# and the egress proxy container (`node /opt/browser-box/egress-proxy.js`). It holds no secrets and no host folder.
# The Playwright version is pinned exactly; it must match PLAYWRIGHT_VERSION in index.js (the image tag carries it).
FROM node:22-bookworm-slim
ARG PLAYWRIGHT_VERSION=1.66.0
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers \
    NODE_PATH=/usr/local/lib/node_modules \
    PLAYWRIGHT_SKIP_BROWSER_GC=1 \
    NODE_ENV=production
RUN npm install -g "playwright@${PLAYWRIGHT_VERSION}" \
 && npx --no-install playwright install --with-deps chromium \
 && rm -rf /var/lib/apt/lists/* /root/.npm /tmp/* \
 && chmod -R a+rX /opt/pw-browsers
RUN useradd --uid 1001 --create-home --home-dir /home/browser --shell /usr/sbin/nologin browser \
 && mkdir -p /opt/browser-box /out && chmod 0755 /opt/browser-box
COPY driver.js egress-proxy.js /opt/browser-box/
RUN chmod 0644 /opt/browser-box/driver.js /opt/browser-box/egress-proxy.js
USER browser
WORKDIR /home/browser
CMD ["node", "/opt/browser-box/driver.js"]
