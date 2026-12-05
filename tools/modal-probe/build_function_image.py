"""Build the worker image for a Modal FUNCTION and publish it as `viralfarm-worker-gpu-py`.

Why: a Modal Function cannot use the Sandbox image `viralfarm-worker-gpu` as it is. Modal refused it (2026-12-05):
"We were unable to determine the version of Python installed in the Image provided for the `probe_cpu` Function".
Modal's guide: "to be used with a Modal Function, the image needs to have `python` and `pip` installed and available on
the `$PATH`. ... provide a version number as the `add_python` argument". This builds worker/Dockerfile.gpu UNCHANGED
with `add_python="3.12"`: Modal appends `COPY /python/. /usr/local` (a standalone CPython) after the Dockerfile's own
steps; the worker's files, packages and browser are as in the Sandbox image. Build context: exactly what
`tools/modal-probe/list-context.py worker/Dockerfile.gpu .` lists (check it first).

Run from the repository root, with ONLY Modal's two token variables in the environment:

  tools/modal-probe/with-modal-env.sh tmp/modal-venv/bin/python tools/modal-probe/build_function_image.py --spend-limit 0.02

The build runs in an ephemeral App (Modal stops it when the build ends). Yesterday's build of the same Dockerfile cost
$0.0017 (Modal's billing report); --spend-limit must be at least 0.02 or the script refuses.
Delete the image afterwards with: modal image names delete viralfarm-worker-gpu-py
"""
import sys

import modal

NAME = "viralfarm-worker-gpu-py"
args = sys.argv[1:]
if "--spend-limit" not in args:
    sys.exit("refused: --spend-limit <USD> is required (at least 0.02)")
limit = float(args[args.index("--spend-limit") + 1])
if limit < 0.02:
    sys.exit("refused: a build may cost up to about $0.02; --spend-limit is lower")

image = modal.Image.from_dockerfile("worker/Dockerfile.gpu", context_dir=".", add_python="3.12")
with modal.enable_output():
    image.build()
image.publish(NAME)
print(f"published {NAME} = {image.object_id}")
