# The worker image (REQ-TECH-44): headless Chromium drawing in software (SwiftShader), ffmpeg, the engine and
# the render pipeline, with every version pinned so that every container draws the same pixels.
#
# Build from the repository root:   docker build -f worker/Dockerfile -t viralfarm-worker .
# Draw one frame:                   docker run --rm --shm-size=2g viralfarm-worker node worker/render.mjs \
#                                     --film /engine/films/sample/film.js --first 99 --count 1 --out /tmp/seg.mp4
#
# What is pinned, and how:
#   - the base image by digest: Ubuntu 24.04 (noble), Node, Playwright 1.63.0's Chromium build, and the
#     fonts (fonts-liberation 1:2.1.5-3, which the engine's lettering falls back to; fontconfig 2.15.0);
#     the libraries ffmpeg uses to decode, scale and encode (libavcodec60 and the rest at 7:6.1.1-3ubuntu5,
#     libx264-164 at 2:0.164.3108+git31e19f9-1) are already in it, and are named below at those versions so
#     a change fails the build instead of passing unnoticed;
#   - ffmpeg itself at an exact version from Ubuntu's archive. (Ubuntu's snapshot service would pin the
#     whole archive by date, but it refused the arm64 archive when tried on 2026-12-04, so the packages are
#     pinned one by one; if Ubuntu withdraws a version the build fails, it does not drift.)
#   - the node packages by the lock file (npm ci), Playwright at 1.63.0 to match the base image's browser;
#   - the engine and the worker, copied from the repository.
# No "# syntax=" line: it would pull a frontend image by a floating tag. Container isolation (a user
# without administrator rights, limits, network allow-list: REQ-TECH-41 to 43) is a later task.
FROM mcr.microsoft.com/playwright:v1.63.0-noble@sha256:eff16c30e6f3f4af0a03fa4b706120d5e9b0891c344a27d64559aff5900a4a27

ARG DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ffmpeg=7:6.1.1-3ubuntu5 libavdevice60=7:6.1.1-3ubuntu5 \
      libavcodec60=7:6.1.1-3ubuntu5 libavformat60=7:6.1.1-3ubuntu5 libavfilter9=7:6.1.1-3ubuntu5 \
      libavutil58=7:6.1.1-3ubuntu5 libswscale7=7:6.1.1-3ubuntu5 libswresample4=7:6.1.1-3ubuntu5 \
      libpostproc57=7:6.1.1-3ubuntu5 libx264-164=2:0.164.3108+git31e19f9-1 \
      fonts-liberation=1:2.1.5-3 fontconfig=2.15.0-1.1ubuntu2 \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

COPY engine ./engine
COPY worker ./worker

# Software drawing, asserted at the start of every render (the browser's own renderer string must say SwiftShader)
ENV ENGINE_BROWSER=swiftshader
ENV WORKER_BASE_IMAGE=mcr.microsoft.com/playwright:v1.63.0-noble@sha256:eff16c30e6f3f4af0a03fa4b706120d5e9b0891c344a27d64559aff5900a4a27
# The image's identity, recorded with every segment (REQ-TECH-36): a hash of what decides the pixels
RUN node worker/image-id.mjs > /etc/viralfarm-worker-image && cat /etc/viralfarm-worker-image
