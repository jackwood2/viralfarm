# The worker image (REQ-TECH-44): headless Chromium drawing in software (SwiftShader), ffmpeg, the engine and
# the render pipeline, with every version pinned so that every container draws the same pixels.
#
# Build from the repository root:   docker build -f worker/Dockerfile -t viralfarm-worker .
# Draw one frame:                   docker run --rm --init --shm-size=2g viralfarm-worker node worker/render.mjs \
#                                     --film /engine/films/sample/film.js --first 99 --count 1 --out /tmp/seg.mp4
#
# What is pinned, and how:
#   - the base image by digest: Ubuntu 24.04 (noble), Node, Playwright 1.63.0's Chromium build, and the
#     fonts (fonts-liberation 1:2.1.5-3, which the engine's lettering falls back to; fontconfig 2.15.0);
#     the libraries ffmpeg uses to decode, scale and encode (libavcodec60 and the rest at 7:6.1.1-3ubuntu5,
#     libx264-164 at 2:0.164.3108+git31e19f9-1) are already in it, and are named below at those versions so
#     a change fails the build instead of passing unnoticed;
#   - every system package apt-get installs, at an exact version from Ubuntu's archive (worker/apt-packages.txt;
#     the build fails if apt-get would install anything else). Ubuntu's snapshot service would pin the whole
#     archive by date, but it refused the arm64 archive when tried on 2026-12-04, so the packages are pinned
#     one by one; if Ubuntu withdraws a version the build fails, it does not drift.
#   - the node packages by the lock file (npm ci), Playwright at 1.63.0 to match the base image's browser;
#   - the engine and the worker, copied from the repository.
# No "# syntax=" line: it would pull a frontend image by a floating tag. Container isolation (a user
# without administrator rights, limits, network allow-list: REQ-TECH-41 to 43) is a later task.
FROM mcr.microsoft.com/playwright:v1.63.0-noble@sha256:eff16c30e6f3f4af0a03fa4b706120d5e9b0891c344a27d64559aff5900a4a27

ARG DEBIAN_FRONTEND=noninteractive
# The packages are listed, each at an exact version, in worker/apt-packages.txt. Before installing, the build
# asks apt-get what it would install and stops if anything is not in that list at that version.
COPY worker/apt-packages.txt /tmp/apt-packages.txt
RUN set -eu; \
    grep -v '^#' /tmp/apt-packages.txt | grep -v '^$' | sort > /tmp/want; \
    apt-get update; \
    apt-get install -s --no-install-recommends $(cat /tmp/want) | awk '/^Inst /{ v=$3; gsub(/[()]/, "", v); sub(/:.*/, "", $2); print $2 "=" v }' | sort > /tmp/would; \
    echo "apt-get would install:"; cat /tmp/would; \
    extra=$(comm -23 /tmp/would /tmp/want); \
    if [ -n "$extra" ]; then echo "NOT PINNED in worker/apt-packages.txt: $extra" >&2; exit 1; fi; \
    apt-get install -y --no-install-recommends $(cat /tmp/want); \
    dpkg-query -W -f '${Package}=${Version}\n' | sort > /tmp/have; \
    missing=$(comm -23 /tmp/want /tmp/have); \
    if [ -n "$missing" ]; then echo "not installed at the pinned version: $missing" >&2; exit 1; fi; \
    rm -rf /var/lib/apt/lists/* /tmp/want /tmp/would /tmp/have /tmp/apt-packages.txt

# The fonts the browser uses come from the image alone (REQ-TECH-36, 44): a font configuration that is the
# system's with every user-writable source left out (the user's folders, ~/.fonts, 50-user.conf), at a fixed path
# the engine uses for every browser it starts (engine/tools/page.mjs), with its cache built here.
RUN set -eu; d=/opt/viralfarm/fontconfig; mkdir -p "$d/conf.d"; \
    for f in /etc/fonts/conf.d/*.conf; do [ "$(basename "$f")" = 50-user.conf ] || cp -L "$f" "$d/conf.d/"; done; \
    sed -e '/prefix="xdg"/d' -e '/~\//d' -e "s#<include ignore_missing=\"yes\">conf.d</include>#<include ignore_missing=\"yes\">$d/conf.d</include>#" /etc/fonts/fonts.conf > "$d/fonts.conf"; \
    if grep -rq 'prefix="xdg"\|~/' "$d"; then echo "user font configuration left in $d" >&2; exit 1; fi; \
    grep -q "$d/conf.d" "$d/fonts.conf"; \
    FONTCONFIG_FILE="$d/fonts.conf" fc-cache -f; \
    FONTCONFIG_FILE="$d/fonts.conf" fc-match 'Liberation Sans:bold'

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

COPY engine ./engine
COPY worker ./worker

# Software drawing, asserted at the start of every render (the browser's own renderer string must say SwiftShader)
ENV ENGINE_BROWSER=swiftshader
# The base image this was built from, for people reading the container's settings (not the identity)
ENV WORKER_BASE_IMAGE=mcr.microsoft.com/playwright:v1.63.0-noble@sha256:eff16c30e6f3f4af0a03fa4b706120d5e9b0891c344a27d64559aff5900a4a27
# Marks this as the worker image. The identity recorded with every segment (REQ-TECH-36) is not this label:
# it is measured at run time from the files that decide the pixels (worker/identity.mjs); the build prints it once.
RUN echo "viralfarm-worker built from worker/Dockerfile" > /etc/viralfarm-worker-image \
 && node -e "import('/app/worker/identity.mjs').then((m) => console.log('identity:', m.imageIdentity()))"
