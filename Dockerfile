# Pinned base image: Node 22 LTS on Debian 13 (trixie, ships Python 3.13).
# Node 20 reached end of life in April 2026. Node also doubles as the JavaScript
# runtime yt-dlp needs to solve YouTube's player challenges.
FROM node:22-trixie-slim

# System tools: Python + pip for yt-dlp / edge-tts, FFmpeg for audio transcoding.
RUN apt-get update && \
    apt-get install -y --no-install-recommends python3 python3-pip ffmpeg ca-certificates && \
    apt-get clean && rm -rf /var/lib/apt/lists/*

# Python tools, every version pinned in requirements.txt (yt-dlp, yt-dlp-ejs, edge-tts, curl-cffi...).
#
# Upgrading yt-dlp: when songs stop resolving, bump yt-dlp (and yt-dlp-ejs) in
# requirements.txt to the latest release from https://pypi.org/project/yt-dlp/
# and redeploy. Nothing upgrades on its own anymore, so a deploy never breaks
# because of a surprise nightly build.
COPY requirements.txt ./
RUN pip install --no-cache-dir --break-system-packages -r requirements.txt && \
    yt-dlp --version

# YouTube now needs a JavaScript runtime. yt-dlp only enables Deno by default,
# so point it at the Node binary that is already in this image.
RUN printf -- '--js-runtimes node\n' > /etc/yt-dlp.conf

WORKDIR /app

# Exact Node dependency tree from package-lock.json.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY . .

EXPOSE 3000
CMD ["node", "server.js"]
