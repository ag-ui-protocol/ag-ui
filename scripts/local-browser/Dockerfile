# Matches apps/dojo/e2e's Playwright exactly. No host files beyond the allowlist.
FROM mcr.microsoft.com/playwright:v1.61.1-noble@sha256:5b8f294aff9041b7191c34a4bab3ac270157a28774d4b0660e9743297b697e48
WORKDIR /opt/deps
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY suite /suite
COPY guest.sh /guest.sh
USER pwuser
ENV HOME=/tmp/browser-home TMPDIR=/tmp AGUI_LOCAL_BROWSER_CONTAINER=1
ENTRYPOINT ["/bin/sh", "/guest.sh"]
