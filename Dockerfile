# syntax=docker/dockerfile:1
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim
LABEL org.opencontainers.image.title=unifi-direct
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg tini \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json config.example.json ./
ENV NODE_ENV=production \
    UNIFI_DIRECT_CONFIG=/config/config.json \
    UNIFI_DIRECT_DATA_DIR=/config/data
# Run unprivileged: every port is above 1024, and only /config is written to.
RUN mkdir -p /config && chown node:node /config
VOLUME /config
USER node
# 7442 camera management (TLS) · 7447 RTSP · 7880 HTTP API/UI
# 17550-17552 camera stream push · 17553 audio-only RTSP
EXPOSE 7442 7447 7880 17550-17553
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/main.js"]
