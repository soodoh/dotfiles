FROM ghcr.io/jdx/mise:2026.12.7-debian@sha256:84fba5201a45a7ec3bde239717cc14b6b6e24239d33d6c98320f5d3d72ca18f5

ARG DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
      build-essential \
      ca-certificates \
      curl \
      ffmpeg \
      fish \
      fonts-liberation \
      fonts-noto-color-emoji \
      git-lfs \
      jq \
      libasound2t64 \
      libatk-bridge2.0-0t64 \
      libatk1.0-0t64 \
      libatspi2.0-0t64 \
      libcairo2 \
      libcups2t64 \
      libdbus-1-3 \
      libdrm2 \
      libgbm1 \
      libglib2.0-0t64 \
      libnspr4 \
      libnss3 \
      libpango-1.0-0 \
      libsqlite3-dev \
      libssl-dev \
      libvips-dev \
      libx11-6 \
      libxcb1 \
      libxcomposite1 \
      libxdamage1 \
      libxext6 \
      libxfixes3 \
      libxkbcommon0 \
      libxrandr2 \
      locales \
      node-gyp \
      openssh-client \
      pkg-config \
      procps \
      python3 \
      sqlite3 \
      tini \
      tzdata \
      unzip \
      zip \
      zstd \
    && sed -i '/^# *en_US.UTF-8 UTF-8/s/^# *//' /etc/locale.gen \
    && locale-gen \
    && rm -rf /var/lib/apt/lists/*

RUN groupadd --gid 1000 dev \
    && useradd --uid 1000 --gid 1000 --create-home --home-dir /home/dev --shell /usr/bin/fish dev

ENV LANG=en_US.UTF-8 \
    LC_ALL=en_US.UTF-8 \
    SHELL=/usr/bin/fish \
    MISE_DATA_DIR=/home/dev/.local/share/mise \
    MISE_CONFIG_DIR=/home/dev/.config/mise \
    MISE_CACHE_DIR=/home/dev/.cache/mise \
    MISE_STATE_DIR=/home/dev/.local/state/mise \
    PATH=/home/dev/.local/share/mise/shims:/home/dev/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

USER dev
WORKDIR /home/dev

# PID 1 must reap orphaned grandchildren (tsgo, biome, vite, Playwright, ...);
# otherwise <defunct> zombies exhaust the cgroup pids limit. Baking tini into the
# entrypoint keeps this true even when a runner overrides CMD and omits `init: true`.
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["/usr/bin/fish"]
