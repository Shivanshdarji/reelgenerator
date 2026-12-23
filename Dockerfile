# Pinned FFmpeg 8.0.1 static binary for reproducible 1080x1920 renders
FROM mwader/static-ffmpeg:8.0.1 AS ffmpeg-bin

FROM node:20-bookworm-slim AS base
WORKDIR /app

# Install fontconfig + DejaVu/Liberation fonts for libass & libfreetype
RUN apt-get update && apt-get install -y --no-install-recommends \
    fontconfig fonts-dejavu-core ca-certificates \
  && rm -rf /var/lib/apt/lists/*

COPY --from=ffmpeg-bin /ffmpeg /usr/local/bin/ffmpeg
COPY --from=ffmpeg-bin /ffprobe /usr/local/bin/ffprobe

ENV FFMPEG_PATH=/usr/local/bin/ffmpeg
ENV FFPROBE_PATH=/usr/local/bin/ffprobe
ENV PORT=3001

COPY package*.json ./
RUN npm ci

COPY . .
RUN npm run build

ENV NODE_ENV=production

EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s \
  CMD node -e "fetch('http://127.0.0.1:3001/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["npm", "run", "start"]
