"""A tiny DEPLOYED Restricted Function for calling from TypeScript (the npm package `modal`): what can be passed and
returned, and the cold start (first call, second call). CPU only, 0.25 core, 512 MiB, from the job image `viralfarm-worker-gpu-py`, 30 s timeout, single use,
network blocked, no Modal access, CBOR only. No GPU, no schedule, no web endpoint, min_containers 0.

Deploy, call, and ALWAYS stop (from the repository root; the caller is tools/modal-probe/call_function.mjs):

  tools/modal-probe/with-modal-env.sh tmp/modal-venv/bin/modal deploy tools/modal-probe/function_ts_target.py
  tools/modal-probe/with-modal-env.sh node tools/modal-probe/call_function.mjs --spend-limit 0.02
  tools/modal-probe/with-modal-env.sh tmp/modal-venv/bin/modal app stop -y viralfarm-function-ts-probe

Worst case per call: (30 s timeout + 60 s startup + 2 s scale-down)
x (0.25 x 0.00003942 + 0.5 x 0.00000667)
= $0.0012 (CPU and memory priced at the 3x Sandbox rate to be safe).
"""
import os
import time

import modal

app = modal.App("viralfarm-function-ts-probe", include_source=True)


@app.function(
    image=modal.Image.from_name("viralfarm-worker-gpu-py"),  # the job image, so the cold start is the real one
    cpu=(0.25, 0.25), memory=(512, 512), timeout=30, startup_timeout=60,
    block_network=True, restrict_modal_access=True, allow_pickle=False, single_use_containers=True,
    min_containers=0, max_containers=2, scaledown_window=2, retries=0,
)
def echo(value, note: str = "") -> dict:
    """Returns what arrived, with Python's view of each type, and which container served it."""
    def kinds(v):
        if isinstance(v, dict):
            return {str(k): kinds(x) for k, x in v.items()}
        if isinstance(v, list):
            return [kinds(x) for x in v]
        if isinstance(v, (bytes, bytearray)):
            return f"bytes[{len(v)}]"
        return type(v).__name__
    return {
        "types": kinds(value),
        "value_back": value if not isinstance(value, (bytes, bytearray)) or len(value) < 64 else b"(long bytes not echoed)",
        "note": note,
        "container": os.environ.get("MODAL_TASK_ID", "")[:8],
        "t": time.time(),
        "big_text": "z" * (1024 * 100),  # 100 kB string back
    }
