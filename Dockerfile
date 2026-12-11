# Pinned base image: Node 22 LTS on Debian 13 (trixie, ships Python 3.13).
# Node 20 reached end of life in April 2026. Node also doubles as the JavaScript
# runtime yt-dlp needs to solve YouTube's player challenges.
# --- Cloudflare WARP tools (see src/services/warp.js) -------------------------
# Built from source with pinned versions: wgcf registers a free WARP device and writes a
# WireGuard profile, wireproxy runs that tunnel in user space as a local HTTP proxy.
# YouTube blocks Render's own IP ("confirm you're not a bot"); through WARP it doesn't.
FROM golang:1.26-trixie AS warp-tools
ENV CGO_ENABLED=0 GOBIN=/out GOFLAGS=-trimpath
RUN go install -ldflags="-s -w" github.com/ViRb3/wgcf/v2@v2.3.1 && \
    go install -ldflags="-s -w" github.com/windtf/wireproxy/cmd/wireproxy@v1.1.3 && \
    /out/wireproxy --version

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

COPY --from=warp-tools /out/wgcf /out/wireproxy /usr/local/bin/

WORKDIR /app

# Exact Node dependency tree from package-lock.json.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY . .

EXPOSE 3000
CMD ["node", "server.js"]
