#!/usr/bin/env bash
# Runs one command with ONLY Modal's two token variables (from the repository's .env) and a minimal environment
# (PATH, HOME, LANG, TERM). Nothing else from the caller's environment or from .env reaches the command (the
# other keys in .env must never reach Modal). The token never appears on a command line, in a file or in output:
# the values are read by this shell from .env and exported into the exec'd process only.
#
#   tools/modal-probe/with-modal-env.sh tmp/modal-venv/bin/modal app list
#
# Run from the repository root (or set VF_ENV_FILE to the .env path).
set -euo pipefail
env_file="${VF_ENV_FILE:-.env}"
[ -r "$env_file" ] || { echo "with-modal-env: $env_file not readable (run from the repository root)" >&2; exit 2; }
id="" secret=""
while IFS= read -r line || [ -n "$line" ]; do
  line="${line#export }"
  case "$line" in
    MODAL_TOKEN_ID=*) id="${line#MODAL_TOKEN_ID=}" ;;
    MODAL_TOKEN_SECRET=*) secret="${line#MODAL_TOKEN_SECRET=}" ;;
  esac
done < "$env_file"
# strip one pair of surrounding quotes, if any
id="${id%\"}"; id="${id#\"}"; id="${id%\'}"; id="${id#\'}"
secret="${secret%\"}"; secret="${secret#\"}"; secret="${secret%\'}"; secret="${secret#\'}"
[ -n "$id" ] && [ -n "$secret" ] || { echo "with-modal-env: MODAL_TOKEN_ID / MODAL_TOKEN_SECRET missing in $env_file" >&2; exit 2; }
[ "$#" -gt 0 ] || { echo "usage: with-modal-env.sh <command> [args...]" >&2; exit 2; }
keep_path="$PATH" keep_home="$HOME"
# clear every exported variable, then export only what the command needs
for v in $(compgen -e); do unset "$v" 2>/dev/null || true; done
export PATH="$keep_path" HOME="$keep_home" LANG=C.UTF-8 TERM=dumb
export MODAL_TOKEN_ID="$id" MODAL_TOKEN_SECRET="$secret"
unset id secret line
exec "$@"
