"""List exactly which local files Modal's client would upload as the build context for a Dockerfile build
(`modal image build -f <Dockerfile> <context>` / `Image.from_dockerfile(path, context_dir=...)`), using the
installed client's own code: the COPY sources of the Dockerfile, filtered by the dockerignore it picks
(`<Dockerfile>.dockerignore` beside the Dockerfile first, then `.dockerignore` there, then in the context).
No network, no token: run it with the Modal venv's python.

    tmp/modal-venv/bin/python tools/modal-probe/list-context.py worker/Dockerfile.gpu .

Exit 1 if anything that must never leave this machine would be sent (.env*, .git, tmp/, node_modules, keys).
"""

import sys
from pathlib import Path

from modal._image import AUTO_DOCKERIGNORE, _create_context_mount_function
from modal._utils.docker_utils import extract_copy_command_patterns, find_dockerignore_file

dockerfile = Path(sys.argv[1]).absolute()
context = Path(sys.argv[2] if len(sys.argv) > 2 else ".").absolute()

print("dockerfile:", dockerfile.relative_to(context))
print("COPY sources:", sorted(extract_copy_command_patterns(dockerfile.read_text("utf8").splitlines())))
ign = find_dockerignore_file(context, dockerfile)
print("dockerignore used:", ign.relative_to(context) if ign else None)

fn = _create_context_mount_function(AUTO_DOCKERIGNORE, dockerfile_path=dockerfile, context_dir=context)
mount = fn(None)
files = []
for entry in mount._entries:
    for local, remote in entry.get_files_to_upload():
        files.append((str(local.relative_to(context.resolve())), local.stat().st_size))
files.sort()
bad = [f for f, _ in files if any(
    part in (".git", "tmp", "node_modules", ".claude") for part in Path(f).parts
) or Path(f).name.startswith(".env") or Path(f).suffix in (".pem", ".key")]
top = {}
for f, s in files:
    k = "/".join(Path(f).parts[:2]) if len(Path(f).parts) > 2 else f
    n, b = top.get(k, (0, 0))
    top[k] = (n + 1, b + s)
print(f"files to upload: {len(files)}, {sum(s for _, s in files) / 1e6:.2f} MB")
for k in sorted(top):
    print(f"  {k}: {top[k][0]} file(s), {top[k][1] / 1e3:.1f} kB")
if "--all" in sys.argv:
    for f, s in files:
        print("   ", f, s)
if bad:
    print("REFUSED: would upload", bad, file=sys.stderr)
    sys.exit(1)
print("nothing personal or secret in the context (.env*, .git, tmp/, node_modules, .claude, keys): OK")
