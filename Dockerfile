# fdev (Freenet dev CLI) is what freenet-sync.js calls to talk to the node: take the prebuilt static binary (compiling it with cargo OOMs/times out on small CapRover hosts).
FROM debian:bookworm-slim AS fdev
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && rm -rf /var/lib/apt/lists/*
RUN set -e; case "$(uname -m)" in aarch64) a=aarch64;; *) a=x86_64;; esac; \
    curl -fsSL "https://github.com/freenet/freenet-core/releases/latest/download/fdev-$a-unknown-linux-musl.tar.gz" | tar -xz -C /tmp; \
    cp "$(find /tmp -type f -name fdev | head -n1)" /fdev && chmod +x /fdev

FROM node:22-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends libssl3 ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=fdev /fdev /usr/local/bin/fdev
COPY server.js orto.js ml-kem768.js demo.js freenet-sync.js ./
COPY web ./web
COPY contracts ./contracts
COPY scripts ./scripts
# Optional on-device tag and emoji suggestions (Gist and Emo by Desert Ant Labs, source-available licence). On by default, which also covers hosts that build
# this Dockerfile directly and ignore compose.yml; leave it out with: --build-arg ORTO_GIST=0 (about 130 MB smaller, no npm at build time).
# Installed in the image (/app/models), not in the data volume, so it also works with a volume that already has data.
ARG ORTO_GIST=1
RUN if [ "$ORTO_GIST" = "1" ]; then node scripts/install-gist.mjs --models /app/models || echo "Gist install failed: tag suggestions stay off"; fi
ENV HOST=0.0.0.0 PORT=8787 ORTO_DATA=/data ORTO_MODELS=/app/models
VOLUME /data
EXPOSE 8787
CMD ["node", "--no-warnings", "server.js"]
