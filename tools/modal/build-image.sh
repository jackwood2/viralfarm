#!/usr/bin/env bash
# Builds the worker image ON MODAL from this tree's worker/Dockerfile (processor-only: the command container and the
# host suites) or worker/Dockerfile.gpu (the render container with the T4), unchanged, with the method the probe used
# (docs/research/modal-probe-2026-12-04.md §2: Modal's Python CLI `modal image build`, no registry), publishes it under a
# name, and prints the image id to pin (MODAL_IMAGE_ID / MODAL_GPU_IMAGE_ID; lib/host/modal.ts).
#
#   tools/modal/build-image.sh cpu viralfarm-worker-cpu-2026-12-05
#   tools/modal/build-image.sh gpu viralfarm-worker-gpu-2026-12-05
#
# Run from the repository root. Needs Modal's Python CLI (default tmp/modal-venv/bin/modal: `python3 -m venv
# tmp/modal-venv && tmp/modal-venv/bin/pip install modal==1.7.0`; MODAL_CLI to change) and the token in .env; only
# MODAL_TOKEN_ID and MODAL_TOKEN_SECRET reach Modal (tools/modal-probe/with-modal-env.sh).
#
# What is sent to Modal: ONLY the files the Dockerfile's COPY lines name, filtered by its own dockerignore
# (worker/Dockerfile[.gpu].dockerignore): package.json, package-lock.json, engine/ and worker/. Before building, this
# script lists them with Modal's own context code (tools/modal-probe/list-context.py) and REFUSES to build if the list
# holds anything that is not a file git tracks (an untracked or ignored file: a scratch output, a key, a personal note),
# a .env, .git, tmp/ or node_modules, or if either Dockerfile sets something named like a credential (ENV, ARG, LABEL).
# Cost: a build is billed as compute (about USD 0.002 measured on 2026-12-04).
set -euo pipefail
kind="${1:-}"; name="${2:-}"
case "$kind" in cpu) dockerfile=worker/Dockerfile ;; gpu) dockerfile=worker/Dockerfile.gpu ;; *) echo "usage: build-image.sh cpu|gpu <image name>" >&2; exit 2 ;; esac
[[ "$name" =~ ^[a-z0-9][a-z0-9._-]{0,62}$ ]] || { echo "build-image: the image name must be lower-case letters, digits, . _ -" >&2; exit 2; }
[ -f "$dockerfile" ] && [ -d .git ] || { echo "build-image: run from the repository root" >&2; exit 2; }
cli="${MODAL_CLI:-tmp/modal-venv/bin/modal}"
py="$(dirname "$cli")/python"
[ -x "$cli" ] && [ -x "$py" ] || { echo "build-image: Modal's CLI not found at $cli (see the header)" >&2; exit 2; }
W=tools/modal-probe/with-modal-env.sh
out="tmp/modal-build"; mkdir -p "$out"
stamp="$(date -u +%Y-%m-%dT%H-%M-%SZ)"

# 1. no credential in the Dockerfile's own settings
if grep -nE '^\s*(ENV|ARG|LABEL)\b.*(KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|DATABASE_URL|PRIVATE)' "$dockerfile"; then
  echo "build-image: REFUSED: $dockerfile sets something named like a credential (above)" >&2; exit 1
fi

# 2. the exact context, by Modal's own code; every file must be one git tracks
"$py" tools/modal-probe/list-context.py "$dockerfile" . --all > "$out/$stamp-$kind-context.txt"
grep -E '^    ' "$out/$stamp-$kind-context.txt" | awk '{print $1}' | sort > "$out/$stamp-$kind-files.txt"
git ls-files package.json package-lock.json engine worker | sort > "$out/$stamp-$kind-tracked.txt"
extra="$(comm -23 "$out/$stamp-$kind-files.txt" "$out/$stamp-$kind-tracked.txt")"
if [ -n "$extra" ]; then echo "build-image: REFUSED: the context holds files git does not track:" >&2; echo "$extra" >&2; exit 1; fi
if ! git diff --quiet -- package.json package-lock.json engine worker; then
  echo "build-image: note: package.json, package-lock.json, engine/ or worker/ differ from the last commit; the image is built from the files as they are now" >&2
fi
sed -n '1,/^files to upload/p' "$out/$stamp-$kind-context.txt" | tail -1
echo "context: $(wc -l < "$out/$stamp-$kind-files.txt") files, all tracked by git (list: $out/$stamp-$kind-files.txt)"

# 3. the build, on Modal
log="$out/$stamp-$kind-build.log"
t0=$(date +%s)
"$W" "$cli" image build -t "$name" -f "$dockerfile" . > "$log" 2>&1 || { echo "build-image: the build failed; see $log" >&2; tail -20 "$log" >&2; exit 1; }
t1=$(date +%s)
id="$(grep -oE 'Image built: im-[A-Za-z0-9]+' "$log" | tail -1 | sed 's/Image built: //')"
identity="$(grep -oE 'identity: viralfarm-worker [^ ]+ [0-9a-f]+' "$log" | tail -1 || true)"
[ -n "$id" ] || { echo "build-image: no image id in $log" >&2; exit 1; }
echo "built $dockerfile on Modal in $((t1 - t0)) s, published as $name: $id"
echo "$identity"
if [ "$kind" = cpu ]; then echo "pin it: MODAL_IMAGE_ID=$id"; else echo "pin it: MODAL_GPU_IMAGE_ID=$id"; fi
