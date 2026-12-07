FROM node:22-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb

ARG GBRAIN_VERSION=v0.60.791.0
ARG TARGETARCH=amd64

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl tar \
  && rm -rf /var/lib/apt/lists/*

# Install unmodified pinned upstream garrytan/gbrain binary (stable channel).
RUN ARCH=$([ "$TARGETARCH" = "arm64" ] && echo "linux-arm64" || echo "linux-x64") \
  && curl -fsSL "https://github.com/garrytan/gbrain/releases/download/${GBRAIN_VERSION}/gbrain-${ARCH}.tar.gz" -o /tmp/gbrain.tar.gz \
  && tar -xzf /tmp/gbrain.tar.gz -C /usr/local/bin \
  && chmod +x /usr/local/bin/gbrain \
  && rm -f /tmp/gbrain.tar.gz

WORKDIR /app
COPY package.json ./
COPY src ./src

ENV NODE_ENV=production \
  HOST=0.0.0.0 \
  PORT=8790 \
  GBRAIN_BIN=/usr/local/bin/gbrain \
  GBRAIN_DATA_ROOT=/var/lib/hivra-gbrain \
  GBRAIN_DISABLE_UPDATE_CHECK=1 \
  NO_UPDATE_NOTIFIER=1

RUN mkdir -p /var/lib/hivra-gbrain \
  && chown -R node:node /app /var/lib/hivra-gbrain

USER node
EXPOSE 8790

HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8790) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "src/server.mjs"]
