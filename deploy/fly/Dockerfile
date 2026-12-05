# One image for both always-on programs on Fly.io: the worker (tools/worker/run-worker.ts) and the scheduler
# (tools/ops/run-scheduler.ts). Which one runs is the fly.toml's [processes] command, not this file.
#
# Built from the REPOSITORY ROOT as context:
#   fly deploy --config deploy/fly/worker.fly.toml      (the dockerfile path is in the toml)
# The build context is cut down by deploy/fly/Dockerfile.dockerignore, and only the folders listed below are copied in:
# no .env, no web/, no tests/ beyond tests/helpers, no docs/. No setting and no key is baked into the image: every one is a Fly secret
# (deploy/fly/README.md). The database certificate is public and is put in the image (Orchestrator session's answer,
# 2026-12-05): copied to deploy/fly/certs/supabase-ca.crt before the build, git-ignored there.

FROM node:22-bookworm-slim

# ffmpeg: lib/projects' FfmpegMedia runs it on the worker's own machine.
# procps: the agent's programs are tracked through /proc (tools/worker/agent-process.ts); ps helps when looking in.
# ca-certificates: TLS to Anthropic, ElevenLabs, Modal and Supabase's storage.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg procps ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Dependencies first, so a code change does not reinstall them. Dev dependencies are kept on purpose: both programs
# start through `tsx` (node --import tsx ...), which package.json lists under devDependencies.
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund && npm cache clean --force

# What the two programs read at run time: the back-end modules, the programs themselves, the engine's guide and
# instructions (lib/runner reads engine/GUIDE.md), and the worker image's files lib/host and lib/render name.
COPY tsconfig.json ./
COPY lib ./lib
COPY tools ./tools
COPY engine ./engine
COPY worker ./worker
# --dry runs a scripted model and a stand-in upstream from tests/helpers (tools/studio/dry.ts imports them).
COPY tests/helpers ./tests/helpers
COPY deploy/fly/certs/supabase-ca.crt /app/certs/supabase-ca.crt

# Run as the image's unprivileged user. Its data folder (workspaces, scratch, the billing proxy's spill file) is on the
# machine's own disk: it is lost when the machine is replaced, which the worker is built to survive
# (tools/worker/README.md: "A worker killed without the grace loses nothing saved").
RUN mkdir -p /app/tmp/worker /app/certs && chown -R node:node /app/tmp /app/certs
USER node

ENV NODE_ENV=production \
    WORKER_DATA_DIR=/app/tmp/worker \
    DATABASE_CA_FILE=/app/certs/supabase-ca.crt

# Node is PID 1's child through Fly's init, which passes SIGTERM on; both programs stop cleanly on it.
CMD ["node", "--import", "tsx", "tools/ops/run-scheduler.ts"]
