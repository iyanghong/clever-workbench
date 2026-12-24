# Only the two package manifests enter the build context. The test source is copied later.
FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202

# Xvfb isolates focus and clipboard. D-Bus and the temporary keyring back Electron safeStorage.
# Electron shell.trashItem uses gio on Linux. Keep its real trash directory inside the container.
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    set -eu; rm -f /etc/apt/apt.conf.d/docker-clean; \
    apt-get -o Acquire::Retries=4 update; \
    set -- ca-certificates fonts-noto-cjk fonts-liberation dbus-daemon git gnome-keyring \
      libasound2 libgbm1 libglib2.0-bin libgtk-3-0 libnss3 libsecret-1-0 libx11-xcb1 libxss1 libxtst6 xauth xclip xvfb; \
    for attempt in 1 2 3; do apt-get -dy --no-install-recommends install "$@" && break; done; \
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "$@"; \
    rm -rf /var/lib/apt/lists/*
RUN mkdir /workbench && chown node:node /workbench
WORKDIR /workbench
USER node
COPY --chown=node:node package.json package-lock.json ./
# Normalize the legacy mirror URL only in the container. npm ci still enforces lockfile integrity.
RUN sed -i 's#https://mirrors.cloud.tencent.com/npm/#https://registry.npmjs.org/#g' package-lock.json \
    && npm ci --no-audit --no-fund --ignore-scripts \
    && node node_modules/electron/install.js \
    && rm -rf /home/node/.npm /home/node/.cache/electron
