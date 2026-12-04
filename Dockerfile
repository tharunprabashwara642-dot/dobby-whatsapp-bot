FROM node:22-bookworm-slim
# ffmpeg = audio/video conversion. python3 + yt-dlp = public YouTube extraction.
# The downloader deliberately does NOT use cookies, a PO-token provider or a
# logged-in YouTube session. See docs/YOUTUBE-DOWNLOADER.md for the rationale.
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates python3 python3-pip && \
    python3 -m pip install --break-system-packages --no-cache-dir -U yt-dlp && \
    rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package*.json ./
# --ignore-scripts keeps the build deterministic (yt-dlp-exec's preinstall wants
# a `python` name and its postinstall reaches GitHub mid-build). The extractor
# binary is provided by the yt-dlp package installed above.
RUN npm install --omit=dev --no-audit --no-fund --ignore-scripts
ENV FFMPEG_PATH=/usr/bin/ffmpeg
ENV YTDLP_BIN=/usr/local/bin/yt-dlp
COPY . .
ENV NODE_ENV=production
CMD ["npm","start"]
