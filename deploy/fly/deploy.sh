#!/usr/bin/env bash
# Deploy one always-on program to Fly.io, from the repository root.
#   deploy/fly/deploy.sh worker       # builds on Fly's builder, deploys, runs 1 machine (WORKERS=2 from real mode)
#   deploy/fly/deploy.sh scheduler    # 1 machine
#   deploy/fly/deploy.sh stop worker  # scales to 0 machines: stops the spending (the app and its secrets stay)
# Needs flyctl logged in (FLY_API_TOKEN in the environment) and the app's secrets set first (README.md).
set -euo pipefail
cd "$(dirname "$0")/../.."
[ -f deploy/fly/certs/supabase-ca.crt ] || { echo "copy the database certificate to deploy/fly/certs/supabase-ca.crt first (README.md)" >&2; exit 2; }

count_for() { case "$1" in worker) echo "${WORKERS:-1}" ;; scheduler) echo 1 ;; *) echo "unknown program: $1" >&2; exit 2 ;; esac; }
app_of() { sed -n 's/^app = "\([^"]*\)".*/\1/p' "deploy/fly/$1.fly.toml"; }

if [ "${1:-}" = stop ]; then
  prog="${2:?which program}"; count_for "$prog" >/dev/null
  fly scale count "$prog=0" --config "deploy/fly/$prog.fly.toml" --yes
  exit 0
fi

prog="${1:?worker or scheduler}"; n="$(count_for "$prog")"; app="$(app_of "$prog")"
fly status --app "$app" >/dev/null 2>&1 || fly apps create "$app"
fly deploy . \
  --config "deploy/fly/$prog.fly.toml" \
  --dockerfile deploy/fly/Dockerfile \
  --ignorefile deploy/fly/Dockerfile.dockerignore \
  --remote-only \
  --ha=false
fly scale count "$prog=$n" --config "deploy/fly/$prog.fly.toml" --yes
fly status --app "$app"
