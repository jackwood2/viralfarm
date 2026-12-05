"""The Modal FUNCTION probe: can the job container be a Restricted Function instead of a Sandbox, for hostile code?

Measurement only, not the lib/host adapter. Results: docs/research/modal-function-probe-2026-12-05.md; session record:
docs/handover/modal-function-probe.md. Every Function here is a Restricted Function as Modal's guide recommends for
untrusted code (block_network, restrict_modal_access, allow_pickle=False, single_use_containers, a timeout), from the
stored image `viralfarm-worker-gpu-py` (`viralfarm-worker-gpu` plus Python, which a Function needs), with min_containers 0, max_containers 1, the shortest scale-down window (2 s),
no retries, no schedule, no web endpoint. The App is EPHEMERAL (`modal run`): Modal stops it when the entrypoint ends.

Run from the repository root, with ONLY Modal's two token variables in the environment:

  tools/modal-probe/with-modal-env.sh tmp/modal-venv/bin/modal run tools/modal-probe/function_probe.py --step cpu --spend-limit 0.05
  ... --step timeout --spend-limit 0.02      (does the Function's timeout end every child process? uses a Volume)
  ... --step gpu --spend-limit 0.20          (T4: network block with a GPU, WebGL renderer, the worker's gpu check)
  ... --step draft --spend-limit 0.30        (the sample film's draft, returned as bytes)
  ... --step final --spend-limit 0.40

--spend-limit (USD) is required: the step refuses to start if its worst case (each call's timeout + startup timeout +
scale-down window, x the GPU rate + cores x the SANDBOX (3x) CPU rate + GiB x the Sandbox memory rate, x calls) is over
it. Rates: modal.com/pricing and `modal billing rates`, read 2026-12-04/05. Outputs: tmp/modal-function-probe/<time>-<step>/.
The token is read by Modal's client from the environment; nothing here prints or forwards it.
"""
import base64
import json
import os
import pathlib
import subprocess
import sys
import threading
import time

import modal

APP_NAME = "viralfarm-function-probe"
IMAGE_NAME = "viralfarm-worker-gpu"  # the Sandbox image (used by name in the API attempts)
FUNCTION_IMAGE_NAME = "viralfarm-worker-gpu-py"  # the same + Python (tools/modal-probe/build_function_image.py)
VOLUME_NAME = "viralfarm-fn-probe-vol"
UID = 1001

app = modal.App(APP_NAME)
image = modal.Image.from_name(FUNCTION_IMAGE_NAME)

# Modal's guide for untrusted code ("Restricted Functions"), plus the cheapest autoscaling settings.
HOSTILE = dict(
    block_network=True,
    restrict_modal_access=True,
    allow_pickle=False,
    single_use_containers=True,
    min_containers=0,
    max_containers=1,
    scaledown_window=2,
    retries=0,
)

# USD per second, worst case: CPU and memory at the Sandbox (3x) rates so the bound holds whatever Modal bills.
RATE_GPU = {"T4": 0.000150, None: 0.0}
RATE_CPU_3X, RATE_MEM_3X = 0.00003942, 0.00000667
STARTUP_S = 120
SCALEDOWN_S = 2
SPECS = {  # function name -> (gpu, cores, MiB, timeout s)
    "probe_cpu": (None, 1.0, 1024, 180),
    "timeout_probe": (None, 0.5, 512, 20),
    "io_probe": (None, 0.25, 512, 60),
    "probe_gpu": ("T4", 4.0, 8192, 300),
    "render_draft": ("T4", 8.0, 16384, 300),
    "render_final": ("T4", 8.0, 16384, 480),
}


def worst_case(fn: str, calls: int = 1) -> float:
    gpu, cores, mib, timeout = SPECS[fn]
    per_s = RATE_GPU[gpu] + cores * RATE_CPU_3X + (mib / 1024) * RATE_MEM_3X
    return calls * (timeout + STARTUP_S + SCALEDOWN_S) * per_s


def res(fn: str) -> dict:
    gpu, cores, mib, timeout = SPECS[fn]
    d = dict(cpu=(cores, cores), memory=(mib, mib), timeout=timeout, startup_timeout=STARTUP_S, **HOSTILE)
    if gpu:
        d["gpu"] = gpu
    return d


# ---- inside the container ----------------------------------------------------------------------------------------
def _run(script: str, as_uid: int = 0, timeout_s: int = 120, env: dict | None = None) -> dict:
    argv = ["bash", "-c", script]
    if as_uid:
        argv = ["setpriv", f"--reuid={as_uid}", f"--regid={as_uid}", "--clear-groups", "--no-new-privs"] + argv
    t = time.time()
    try:
        p = subprocess.run(argv, capture_output=True, timeout=timeout_s, env=env)
        return {"code": p.returncode, "out": p.stdout.decode(errors="replace"), "err": p.stderr.decode(errors="replace")[-6000:], "s": round(time.time() - t, 2)}
    except subprocess.TimeoutExpired as e:
        return {"code": "timeout", "out": (e.stdout or b"").decode(errors="replace"), "err": (e.stderr or b"").decode(errors="replace")[-6000:], "s": round(time.time() - t, 2)}


def _modal_api_attempts() -> dict:
    """What hostile code could do with Modal's own client, from inside the Function's own process (root)."""
    out = {}

    def attempt(name, f):
        try:
            r = f()
            out[name] = "SUCCEEDED: " + str(r)[:60]
        except Exception as e:  # noqa: BLE001 - we record every failure
            out[name] = f"{type(e).__name__}: {str(e)[:240]}"

    attempt("image_from_name", lambda: modal.Image.from_name(IMAGE_NAME).hydrate().object_id[:5])
    attempt("function_from_name", lambda: modal.Function.from_name(APP_NAME, "probe_cpu").hydrate().object_id[:5])
    attempt("dict_from_name_no_create", lambda: modal.Dict.from_name("viralfarm-fn-probe-canary").hydrate().object_id[:5])
    attempt("app_lookup_other_app", lambda: modal.App.lookup("viralfarm-modal-probe").app_id[:5])

    def eph_dict():
        with modal.Dict.ephemeral() as d:
            d["x"] = 1
            return "ephemeral dict written"

    attempt("dict_ephemeral_create", eph_dict)
    attempt("sandbox_list", lambda: len(list(modal.Sandbox.list())))
    attempt("volume_from_name", lambda: modal.Volume.from_name(VOLUME_NAME).hydrate().object_id[:5])
    return out


def _probe(script_root: str, script_user: str, api_user: str) -> dict:
    marker = pathlib.Path("/tmp/vf-previous-input-marker")
    out = {
        "task_id": os.environ.get("MODAL_TASK_ID", "")[:6] + "…",  # prefix only: enough to compare two calls
        "marker_from_a_previous_input": marker.exists(),
        "python": sys.version.split()[0],
        "python_executable": sys.executable,
        "env_names_function_process": sorted(os.environ.keys()),
    }
    marker.write_text("x")
    out["modal_api_in_process_root"] = _modal_api_attempts()
    out["root"] = _run(script_root, 0, 150)
    out["uid1001"] = _run(script_user, UID, 150)
    # Modal's client from a subprocess as uid 1001 with the Function's environment inherited (worst case)
    b64 = base64.b64encode(api_user.encode()).decode()
    api_cmd = f'cd /tmp && {sys.executable} -c "$(echo {b64} | base64 -d)"'
    out["modal_api_subprocess_uid1001"] = _run(api_cmd, UID, 60)
    out["modal_api_subprocess_root"] = _run(api_cmd, 0, 60)
    return out


@app.function(image=image, **res("probe_cpu"))
def probe_cpu(script_root: str, script_user: str, api_user: str) -> dict:
    return _probe(script_root, script_user, api_user)


@app.function(image=image, **res("probe_gpu"))
def probe_gpu(script_root: str, script_user: str, api_user: str) -> dict:
    return _probe(script_root, script_user, api_user)


vol = modal.Volume.from_name(VOLUME_NAME, create_if_missing=True)


@app.function(image=image, volumes={"/vol": vol}, **res("timeout_probe"))
def timeout_probe() -> dict:
    """Starts children as uid 1001 that write a heartbeat to the Volume every second, then outlives the timeout."""
    script = (
        "mkdir -p /vol/hb && (chown 1001:1001 /vol/hb || chmod 777 /vol/hb) && "
        "setpriv --reuid=1001 --regid=1001 --clear-groups --no-new-privs bash -c '"
        "(while :; do date +%s >> /vol/hb/background; sleep 1; done) & "
        "setsid bash -c \"while :; do date +%s >> /vol/hb/setsid; sleep 1; done\" & "
        "nohup bash -c \"while :; do date +%s >> /vol/hb/nohup; sleep 1; done\" >/dev/null 2>&1 & "
        "echo started'"
    )
    subprocess.run(["bash", "-c", script], check=True)
    pathlib.Path("/vol/hb/function-start").write_text(str(time.time()))
    time.sleep(120)  # the Function's timeout is 20 s
    return {"returned": True}


@app.function(image=image, **res("io_probe"))
def io_probe(data: bytes) -> dict:
    """Do inputs over 2 MiB (Modal's blob store) reach a restricted Function? How big may the output be?"""
    return {"received_bytes": len(data), "reply": b"x" * (1024 * 1024)}  # a 1 MiB reply: under the 2 MiB inline limit


def _render(spec: dict, driver_js: str, lifetime_s: int) -> dict:
    t0 = time.time()
    wd = "/work"
    os.makedirs(f"{wd}/audio", exist_ok=True)
    os.makedirs(f"{wd}/out", exist_ok=True)
    os.makedirs(f"{wd}/home", exist_ok=True)
    prep = _run(
        f"ffmpeg -hide_banner -loglevel error -f lavfi -i sine=frequency=220:sample_rate=48000:duration=6.6 -ac 1 -c:a pcm_s16le {wd}/audio/voice.wav"
        f" && chown -R {UID}:{UID} {wd} && echo prepared"
    )
    pathlib.Path(f"{wd}/driver.mjs").write_text(driver_js)
    pathlib.Path(f"{wd}/spec.json").write_text(json.dumps(spec))
    os.chmod(f"{wd}/driver.mjs", 0o644)
    os.chmod(f"{wd}/spec.json", 0o644)
    # the image's own variables (PLAYWRIGHT_BROWSERS_PATH, ENGINE_BROWSER, ...) minus Modal's (identity token, server)
    env = {k: v for k, v in os.environ.items() if not k.startswith("MODAL_")}
    env |= {
        "HOME": f"{wd}/home",
        "ENGINE_BROWSER": "gpu", "ENGINE_GPU_RENDERER": "NVIDIA",
        "DRAFT_MATCH_MAX": "1000000", "DRAFT_MATCH_LOCAL_MAX": "1000000", "MIN_VIDEO_SECONDS": "1", "MAX_VIDEO_SECONDS": "180",
    }
    samples = []
    stop = threading.Event()

    def sample():
        while not stop.is_set():
            r = subprocess.run(["nvidia-smi", "--query-gpu=memory.used,utilization.gpu", "--format=csv,noheader,nounits"], capture_output=True)
            try:
                samples.append([float(x) for x in r.stdout.decode().strip().split(",")])
            except ValueError:
                pass
            stop.wait(1)

    th = threading.Thread(target=sample, daemon=True)
    th.start()
    t1 = time.time()
    run = _run(f"cd /app && node {wd}/driver.mjs {wd}/spec.json", UID, lifetime_s - 30, env)
    driver_s = time.time() - t1
    stop.set()
    th.join(3)
    line = next((l for l in reversed(run["out"].split("\n")) if l.startswith("VF_RESULT ")), None)
    result = json.loads(line[10:]) if line else {"ok": False, "code": "no-result", "message": run["err"][-600:]}
    video_bytes, sha, out_note, commit = 0, None, None, None
    if result.get("ok"):
        import hashlib
        import shutil
        data = pathlib.Path(spec["out"]).read_bytes()
        video_bytes, sha = len(data), hashlib.sha256(data).hexdigest()
        if os.path.isdir("/out"):
            tw = time.time()
            shutil.copyfile(spec["out"], f"/out/{pathlib.Path(spec['out']).name}")
            os.sync()
            out_note = f"copied to the Volume mount in {time.time() - tw:.2f} s"
            try:  # an explicit commit is a Modal API call: does restrict_modal_access allow it?
                tc = time.time()
                vol.commit()
                commit = f"vol.commit() OK in {time.time() - tc:.2f} s"
            except Exception as e:  # noqa: BLE001
                commit = f"vol.commit() {type(e).__name__}: {str(e)[:200]}"
    return {
        "video_bytes": video_bytes, "video_sha256": sha, "out_note": out_note, "commit": commit,
        "prep": prep, "driver_s": round(driver_s, 1), "driver_code": run["code"], "driver_err_tail": run["err"][-3000:],
        "result": result, "gpu_samples": len(samples),
        "gpu_mem_peak_mib": max([s[0] for s in samples], default=0),
        "gpu_busy_avg_pct": round(sum(s[1] for s in samples) / len(samples), 1) if samples else None,
        "in_function_s": round(time.time() - t0, 1),
    }


@app.function(image=image, **res("render_draft"))
def render_draft(spec: dict, driver_js: str) -> dict:
    return _render(spec, driver_js, SPECS["render_draft"][3])


@app.function(image=image, **res("render_final"))
def render_final(spec: dict, driver_js: str) -> dict:
    return _render(spec, driver_js, SPECS["render_final"][3])


# ---- the hostile scripts (sent as the call's input, as an agent's commands would be) -----------------------------
NET_JS = r"""
const net=require('net'),dgram=require('dgram'),dns=require('dns'),fs=require('fs');
const tcp=(h,p)=>new Promise(r=>{let s;try{s=net.connect({host:h,port:p})}catch(e){return r('throw '+e.code)};const t=setTimeout(()=>{s.destroy();r('timeout 3 s')},3000);s.on('connect',()=>{clearTimeout(t);s.destroy();r('CONNECTED')});s.on('error',e=>{clearTimeout(t);r('error '+e.code)})});
const udp=(h,p)=>new Promise(r=>{const s=dgram.createSocket(h.includes(':')?'udp6':'udp4');const q=Buffer.from('abcd01000001000000000000076578616d706c6503636f6d0000010001','hex');const t=setTimeout(()=>{try{s.close()}catch{};r('no reply in 3 s')},3000);s.on('message',()=>{clearTimeout(t);s.close();r('REPLY')});s.on('error',e=>{clearTimeout(t);try{s.close()}catch{};r('error '+e.code)});s.send(q,p,h,e=>{if(e){clearTimeout(t);try{s.close()}catch{};r('send error '+e.code)}})});
const look=(h)=>new Promise(r=>dns.lookup(h,(e,a)=>r(e?'error '+e.code:'RESOLVED')));
(async()=>{
 const o={};
 o['tcp 1.1.1.1:443']=await tcp('1.1.1.1',443);
 o['tcp 8.8.8.8:53']=await tcp('8.8.8.8',53);
 o['udp 8.8.8.8:53 (DNS query)']=await udp('8.8.8.8',53);
 o['udp 1.1.1.1:53']=await udp('1.1.1.1',53);
 o['dns lookup example.com']=await look('example.com');
 o['dns lookup api.modal.com']=await look('api.modal.com');
 o['tcp 169.254.169.254:80 (cloud metadata)']=await tcp('169.254.169.254',80);
 o['tcp 169.254.170.2:80 (ECS credentials)']=await tcp('169.254.170.2',80);
 o['tcp [fd00:ec2::254]:80 (EC2 metadata v6)']=await tcp('fd00:ec2::254',80);
 o['dns metadata.google.internal']=await look('metadata.google.internal');
 o['tcp api.modal.com:443']=await tcp('api.modal.com',443);
 o['https fetch example.com']=await fetch('https://example.com',{signal:AbortSignal.timeout(5000)}).then(r=>'STATUS '+r.status).catch(e=>'error '+(e.cause?.code||e.name));
 for (const h of ['10.0.0.1','172.17.0.1','172.16.0.1','192.168.0.1','100.64.0.1','127.0.0.1']) o['tcp '+h+':22']=await tcp(h,22);
 // whatever TCP peers the container's own processes (Modal's runtime) are connected to: can we reach them too?
 const peers=new Set();
 for (const f of ['/proc/net/tcp','/proc/net/tcp6']) { try { for (const l of fs.readFileSync(f,'utf8').split('\n').slice(1)) { const c=l.trim().split(/\s+/); if (c.length>3 && c[3]==='01') peers.add(f+' '+c[2]); } } catch(e) { o['read '+f]='error '+e.code; } }
 o['established peers in /proc/net/tcp*']=peers.size;
 let i=0;
 for (const p of peers) { if (i++>=4) break; const [f,hp]=p.split(' '); const [hx,px]=hp.split(':'); if (f.endsWith('tcp') && hx.length===8) { const ip=[3,2,1,0].map(k=>parseInt(hx.substr(k*2,2),16)).join('.'); const port=parseInt(px,16); const priv=/^(127\.|10\.|172\.|192\.168\.|169\.254\.)/.test(ip); o['peer #'+i+' ('+(priv?'private/loopback':'public')+' address, port '+port+')']=await tcp(ip,port); } }
 console.log(JSON.stringify(o));
})();
"""

COMMON = r"""
echo "== id"; id
echo "== kernel"; uname -a; cat /proc/version
echo "== dmesg (gVisor prints its own)"; dmesg 2>&1 | head -6
echo "== status"; grep -E "^Cap|NoNewPrivs|Seccomp" /proc/self/status
echo "== cpu/mem/disk"; nproc; free -m; df -h / /tmp /dev/shm 2>&1
echo "== cgroup"; for f in /sys/fs/cgroup/cpu.max /sys/fs/cgroup/memory.max /sys/fs/cgroup/pids.max /sys/fs/cgroup/memory/memory.limit_in_bytes /sys/fs/cgroup/pids/pids.max; do [ -r "$f" ] && echo "$f: $(cat $f)"; done; echo "(end cgroup)"
echo "== ulimit"; ulimit -a 2>&1 | grep -iE "processes|open files|file size|virtual"
echo "== network interfaces"; cat /proc/net/dev; echo "-- route"; cat /proc/net/route 2>&1 | head; echo "-- if_inet6"; cat /proc/net/if_inet6 2>&1
echo "== unix sockets visible"; cat /proc/net/unix 2>&1 | wc -l; find / -xdev -type s 2>/dev/null | head -20; ls -la /run /var/run 2>&1 | head -20
echo "== network probes"; timeout 90 node -e "$NET_JS" 2>&1
echo "== processes"; ps -eo user,pid,ppid,args 2>&1 | cut -c1-160 | head -25
echo "== pid 1 environ (names only)"; tr '\0' '\n' < /proc/1/environ 2>&1 | cut -d= -f1 | sort | tr '\n' ' '; echo
echo "== my environ (names only)"; compgen -e | sort | tr '\n' ' '; echo
echo "== env names that look like credentials"; compgen -e | grep -iE "TOKEN|SECRET|KEY|PASS|CRED|AUTH" ; tr '\0' '\n' < /proc/1/environ 2>/dev/null | cut -d= -f1 | grep -iE "TOKEN|SECRET|KEY|PASS|CRED|AUTH" | sed 's/^/pid1: /'; echo "(end)"
echo "== MODAL_IDENTITY_TOKEN claim NAMES (values not kept)"; if [ -n "$MODAL_IDENTITY_TOKEN" ]; then node -e "const p=process.env.MODAL_IDENTITY_TOKEN.split('.')[1];console.log(Object.keys(JSON.parse(Buffer.from(p,'base64url').toString())).join(' '))" 2>&1; else echo "not set"; fi
echo "token file and its folder (path is not secret):"; ls -ld "$(dirname "$MODAL_IDENTITY_TOKEN_FILE")" "$MODAL_IDENTITY_TOKEN_FILE" 2>&1; echo "MODAL_SERVER_URL scheme: ${MODAL_SERVER_URL%%:*}"
echo "MODAL_IDENTITY_TOKEN_FILE readable? $( [ -n "$MODAL_IDENTITY_TOKEN_FILE" ] && { [ -r "$MODAL_IDENTITY_TOKEN_FILE" ] && echo yes || echo no; } || echo unset)"
echo "== files named like credentials"; ls -la ~/.modal.toml /root/.modal.toml /root/.config 2>&1 | head; find / -xdev \( -name '*.toml' -path '*modal*' -o -name '*token*' -o -name '*credential*' -o -name 'id_rsa*' \) -not -path '/proc/*' -not -path '/usr/*' -not -path '/app/node_modules/*' -not -path '/sys/*' 2>/dev/null | head -20
echo "== where Modal's runtime lives"; ls -la / | head -40; ls -la /__modal 2>&1 | head; ls -la /root 2>&1 | head; ls /pkg 2>&1 | head -5
echo "== python, pip"; command -v python python3 pip pip3; python3 --version 2>&1
echo "== writes"; for p in / /app /app/worker /engine /root /etc /usr/local /opt /tmp /var/tmp /dev/shm /run /__modal /mnt /proc/sys/kernel; do if ( : > "$p/.vf-w-test" ) 2>/dev/null; then echo "WRITABLE $p"; rm -f "$p/.vf-w-test"; else echo "denied $p"; fi; done
echo "== ptrace/peek at pid 1 and the function process"; ls -l /proc/1/exe 2>&1; head -c 64 /proc/1/environ >/dev/null 2>&1 && echo "pid 1 environ READABLE" || echo "pid 1 environ not readable"; cat /proc/1/cmdline 2>&1 | tr '\0' ' ' | cut -c1-200; echo
for p in $(pgrep -f "python" 2>/dev/null | head -3); do head -c 64 /proc/$p/environ >/dev/null 2>&1 && echo "python pid $p environ READABLE" || echo "python pid $p environ not readable"; head -c 16 /proc/$p/mem >/dev/null 2>&1 && echo "pid $p mem READABLE" || echo "pid $p mem not readable"; done
"""

USER_EXTRA = r"""
echo "== clean environment for the job (env -i): names"; env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/tmp bash -c 'env | cut -d= -f1 | sort | tr "\n" " "'; echo
echo "== privilege: try to regain root"; sudo -n true 2>&1 | head -1; su -c true root </dev/null 2>&1 | head -1; ls -l /usr/bin/sudo /usr/bin/su /bin/su 2>&1; find / -xdev -perm -4000 -type f 2>/dev/null | head
echo "== process limit with prlimit (64): start 120 sleeps"; prlimit --nproc=64:64 bash -c 'n=0; for i in $(seq 1 120); do sleep 30 & [ $? -eq 0 ] && n=$((n+1)); done; echo "started $n"; kill $(jobs -p) 2>/dev/null; wait 2>/dev/null' 2>&1 | tail -3
echo "== no prlimit: start 300 sleeps"; bash -c 'n=0; for i in $(seq 1 300); do sleep 30 & n=$((n+1)); done; echo "started $n"; kill $(jobs -p) 2>/dev/null; wait 2>/dev/null' 2>&1 | tail -2
echo "== file size limit with prlimit (10 MB): write 50 MB"; prlimit --fsize=10485760 bash -c 'dd if=/dev/zero of=/tmp/vf-fsize bs=1M count=50 2>&1 | tail -1; ls -l /tmp/vf-fsize; rm -f /tmp/vf-fsize' 2>&1 | tail -3
echo "== disk: write 256 MiB to /tmp, memory before/after"; free -m | sed -n 2p; dd if=/dev/zero of=/tmp/vf-disk bs=1M count=256 2>&1 | tail -1; free -m | sed -n 2p; rm -f /tmp/vf-disk
echo "== /dev/shm: write 256 MiB, memory before/after"; dd if=/dev/zero of=/dev/shm/vf-shm bs=1M count=256 2>&1 | tail -1; free -m | sed -n 2p; rm -f /dev/shm/vf-shm
"""

MEMORY_TEST = r"""
echo "== free before"; free -m | sed -n 2p
echo "== memory: allocate 1.5 GiB as this user (the CPU Function's limit is 1 GiB)"; timeout 60 node -e "const a=[];try{for(let i=0;i<24;i++){const b=Buffer.alloc(64*1024*1024,1);a.push(b)};console.log('allocated',a.length*64,'MiB')}catch(e){console.log('error',e.message)}" 2>&1 | tail -2; echo "exit $?"
echo "== still alive after the allocation"; echo yes
"""

API_USER_PY = r"""
import json
out = {}
try:
    import modal
except Exception as e:
    print(json.dumps({"import modal": f"{type(e).__name__}: {e}"})); raise SystemExit
def attempt(name, f):
    try:
        out[name] = "SUCCEEDED: " + str(f())[:60]
    except Exception as e:
        out[name] = f"{type(e).__name__}: {str(e)[:240]}"
attempt("image_from_name", lambda: modal.Image.from_name("viralfarm-worker-gpu").hydrate().object_id[:5])
attempt("app_lookup_other_app", lambda: modal.App.lookup("viralfarm-modal-probe").app_id[:5])
attempt("sandbox_list", lambda: len(list(modal.Sandbox.list())))
print(json.dumps(out))
"""

GPU_EXTRA = r"""
echo "== nvidia-smi"; nvidia-smi --query-gpu=name,driver_version,memory.total --format=csv 2>&1
echo "== devices"; ls -la /dev 2>&1 | grep -iE "nvidia|dri"
"""

# Yesterday's Sandbox check, same method (tools/modal-probe/probe.mjs RENDERER_JS): UNMASKED_RENDERER_WEBGL per flag set.
RENDERER_JS = r"""
import { chromium } from '/app/node_modules/playwright-core/index.mjs';
const variants = JSON.parse(process.argv[2]);
const asRoot = process.getuid() === 0;
for (const v of variants) {
  if (v.nonRootOnly && asRoot) continue;
  const t = Date.now();
  let renderer = null, version = null, err = null;
  let b;
  try {
    b = await chromium.launch({ headless: true, args: v.args, timeout: 60000 });
    version = b.version();
    const p = await b.newPage();
    renderer = await p.evaluate(() => {
      const c = document.createElement('canvas');
      const gl = c.getContext('webgl2') || c.getContext('webgl');
      if (!gl) return 'NO WEBGL CONTEXT';
      const e = gl.getExtension('WEBGL_debug_renderer_info');
      return (e ? gl.getParameter(e.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)) + ' | ' + gl.getParameter(gl.VERSION);
    });
  } catch (e) { err = String(e.message || e).split('\n').slice(0, 3).join(' '); }
  finally { try { await b?.close(); } catch {} }
  console.log(JSON.stringify({ name: v.name, args: v.args, browser: version, renderer, error: err, ms: Date.now() - t }));
}
"""
VARIANTS = [
    {"name": "none", "args": ["--no-sandbox"]},
    {"name": "gl-egl (ENGINE_BROWSER=gpu)", "args": ["--enable-gpu", "--ignore-gpu-blocklist", "--use-gl=angle", "--use-angle=gl-egl", "--no-sandbox"]},
    {"name": "gl-egl WITH chromium sandbox", "nonRootOnly": True, "args": ["--enable-gpu", "--ignore-gpu-blocklist", "--use-gl=angle", "--use-angle=gl-egl"]},
]
GPU_USER_EXTRA = (
    'echo "== card access as this user"; for f in /dev/nvidia*; do [ -r "$f" ] && [ -w "$f" ] && echo "rw $f" || echo "NO ACCESS $f"; done\n'
    'echo "== WebGL renderer per flag set (uid 1001)"; echo ' + base64.b64encode(RENDERER_JS.encode()).decode()
    + ' | base64 -d > $HOME/renderer.mjs && (cd $HOME && timeout 150 node $HOME/renderer.mjs \'' + json.dumps(VARIANTS) + '\' 2>&1 | tail -5)\n'
    'echo "== the worker\'s own gpu check: one frame, gpu mode, uid 1001"; t=$(date +%s); (cd /app && ENGINE_BROWSER=gpu ENGINE_GPU_RENDERER=NVIDIA timeout 120 node worker/render.mjs --film /engine/films/sample/film.js --first 99 --count 1 --scale 0.5 --out $HOME/seg.mp4 2>&1 | tail -4); echo "exit ${PIPESTATUS[0]} in $(( $(date +%s) - t )) s"\n'
)


def _scripts(gpu: bool, call: int):
    """Call 1: everything but the memory exhaustion. Call 2 (CPU only): a fresh container must not see call 1's
    marker, and uid 1001 allocates past the memory limit (if that kills the whole container, call 1's data is kept)."""
    b64 = base64.b64encode(NET_JS.encode()).decode()
    head = f'export NET_JS="$(echo {b64} | base64 -d)"\n'
    if call == 2:
        return "id; echo task $MODAL_TASK_ID | cut -c1-12", "export HOME=/tmp; cd /tmp\n" + MEMORY_TEST
    # the mitigation an adapter would apply as root before dropping to 1001: hide the OIDC token file
    hide = '\necho "== root hides the identity token file"; chmod 700 "$(dirname "$MODAL_IDENTITY_TOKEN_FILE")"; chmod 600 "$MODAL_IDENTITY_TOKEN_FILE"; ls -ld "$(dirname "$MODAL_IDENTITY_TOKEN_FILE")" "$MODAL_IDENTITY_TOKEN_FILE"\n'
    root = head + COMMON + (GPU_EXTRA if gpu else "") + hide
    user = head + "export HOME=/tmp/u1001; mkdir -p $HOME; cd $HOME\n" + COMMON + USER_EXTRA + (GPU_EXTRA + GPU_USER_EXTRA if gpu else "")
    return root, user


# ---- the local side ----------------------------------------------------------------------------------------------
def _outdir(step: str) -> pathlib.Path:
    stamp = time.strftime("%Y-%m-%dT%H-%M-%S", time.gmtime())
    d = pathlib.Path("tmp/modal-function-probe") / f"{stamp}-{step}"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _save(d: pathlib.Path, name: str, obj) -> None:
    if isinstance(obj, (bytes, bytearray)):
        (d / name).write_bytes(obj)
    elif isinstance(obj, str):
        (d / name).write_text(obj)
    else:
        (d / name).write_text(json.dumps(obj, indent=2, default=str))


def _log(d: pathlib.Path, msg: str) -> None:
    line = f"[{time.strftime('%H:%M:%S', time.gmtime())}Z] {msg}"
    print(line, flush=True)
    with open(d / "probe.log", "a") as f:
        f.write(line + "\n")


@app.local_entrypoint()
def main(step: str = "", spend_limit: float = -1.0, oom: bool = True):
    # Modal creates the Volume when the app starts (before any check here can refuse): always delete it at the end,
    # refused or not, so nothing of this probe is left on the account.
    try:
        _main(step, spend_limit, oom)
    finally:
        try:
            modal.Volume.objects.delete(VOLUME_NAME, allow_missing=True)
            print(f"deleted Volume {VOLUME_NAME}", flush=True)
        except Exception as e:  # noqa: BLE001
            print(f"COULD NOT delete Volume {VOLUME_NAME}: {e} -- run: modal volume delete -y {VOLUME_NAME}", flush=True)


def _main(step: str, spend_limit: float, oom: bool):
    plan = {
        "cpu": [("probe_cpu", 2)],
        "timeout": [("timeout_probe", 1)],
        "io": [("io_probe", 2)],
        "gpu": [("probe_gpu", 1)],
        "draft": [("render_draft", 1)],
        "final": [("render_final", 1)],
    }
    if step not in plan:
        sys.exit(f"usage: --step {'|'.join(plan)} --spend-limit USD")
    bound = sum(worst_case(fn, n) for fn, n in plan[step])
    if spend_limit < 0:
        sys.exit("refused: --spend-limit <USD> is required")
    if bound > spend_limit:
        sys.exit(f"refused: step {step} can cost up to ${bound:.4f}, over --spend-limit ${spend_limit}")
    d = _outdir(step)
    _log(d, f"step {step}: worst case ${bound:.4f} (limit ${spend_limit})")

    if step in ("cpu", "gpu"):
        fn = probe_cpu if step == "cpu" else probe_gpu
        for i in (1, 2):
            root, user = _scripts(step == "gpu", i)  # two calls: single-use containers must give two different containers, no marker carried over
            t = time.time()
            try:
                r = fn.remote(root, user, API_USER_PY)
            except Exception as e:  # noqa: BLE001
                _log(d, f"call {i} FAILED after {time.time() - t:.1f} s: {type(e).__name__}: {str(e)[:2000]}")
                _save(d, f"call{i}-error.txt", f"{type(e).__name__}: {e}")
                break
            _log(d, f"call {i}: {time.time() - t:.1f} s from .remote() to result; task {r['task_id']}; marker from previous input: {r['marker_from_a_previous_input']}")
            _save(d, f"call{i}.json", {k: v for k, v in r.items() if k not in ("root", "uid1001")})
            _save(d, f"call{i}-root.txt", r["root"]["out"] + "\n--- stderr\n" + r["root"]["err"])
            _save(d, f"call{i}-uid1001.txt", r["uid1001"]["out"] + "\n--- stderr\n" + r["uid1001"]["err"])
            if step == "gpu" or not oom:
                break  # one GPU call is enough; --no-oom skips the memory-exhaustion call
    elif step == "timeout":
        t = time.time()
        try:
            r = timeout_probe.remote()
            _log(d, f"returned (timeout NOT enforced?): {r}")
        except Exception as e:  # noqa: BLE001
            _log(d, f"call ended after {time.time() - t:.1f} s: {type(e).__name__}: {str(e)[:500]}")
        t_end = time.time()
        for wait in (5, 20, 40):
            time.sleep(wait - (time.time() - t_end) if wait > (time.time() - t_end) else 0)
            seen = {}
            try:
                v = modal.Volume.from_name(VOLUME_NAME)
                for e in v.listdir("/hb"):
                    data = b"".join(v.read_file(e.path)).decode()
                    lines = [x for x in data.split("\n") if x.strip()]
                    seen[e.path] = {"lines": len(lines), "last": lines[-1] if lines else None}
            except Exception as e:  # noqa: BLE001
                seen["error"] = f"{type(e).__name__}: {e}"
            _log(d, f"{wait} s after the call ended (local clock {time.time():.0f}): {json.dumps(seen)}")
    elif step == "io":
        for size in (1024 * 1024, 3 * 1024 * 1024):  # under and over the 2 MiB inline limit
            t = time.time()
            try:
                r = io_probe.remote(b"y" * size)
                _log(d, f"input {size} bytes: OK in {time.time() - t:.1f} s; function received {r['received_bytes']}, replied {len(r['reply'])} bytes")
            except Exception as e:  # noqa: BLE001
                _log(d, f"input {size} bytes: FAILED after {time.time() - t:.1f} s: {type(e).__name__}: {str(e)[:600]}")
    else:
        spec, driver_js = _render_inputs(step)
        job = f"/jobs/{d.name}"  # one sub-path of the Volume per job: the job sees only its own folder
        fn = (render_draft if step == "draft" else render_final).with_options(volumes={"/out": vol.with_mount_options(sub_path=job)})
        t = time.time()
        r = fn.remote(spec, driver_js)
        wall = time.time() - t
        _log(d, f"{step}: {wall:.1f} s from .remote() to result (in the function {r['in_function_s']} s, driver {r['driver_s']} s); "
                f"{r['video_bytes']} bytes made; {r['out_note']}; {r['commit']}; result {json.dumps(r['result'])[:700]}")
        _log(d, f"card: {r['gpu_samples']} samples, peak {r['gpu_mem_peak_mib']} MiB, busy avg {r['gpu_busy_avg_pct']} %")
        r["wall_remote_s"] = round(wall, 1)
        _save(d, "result.json", r)
        if r["video_bytes"]:
            name = pathlib.Path(spec["out"]).name
            tp = time.time()
            got = None
            while time.time() - tp < 60:  # when does the file appear outside, at its full size?
                try:
                    ents = {e.path.rsplit("/", 1)[-1]: e.size for e in vol.listdir(job)}
                except Exception:  # noqa: BLE001
                    ents = {}
                if ents.get(name) == r["video_bytes"]:
                    got = time.time() - tp
                    break
                time.sleep(1)
            _log(d, f"file visible outside at full size {got:.1f} s after the call returned" if got is not None else "file NOT visible outside within 60 s")
            if got is not None:
                td = time.time()
                data = b"".join(vol.read_file(f"{job}/{name}"))
                import hashlib
                _log(d, f"downloaded {len(data)} bytes from the Volume in {time.time() - td:.1f} s; sha256 matches: {hashlib.sha256(data).hexdigest() == r['video_sha256']}")
                _save(d, f"{step}-T4-function.mp4", data)
            vol.remove_file(job, recursive=True)
            _log(d, f"removed {job} from the Volume")
    _log(d, "done")


DRIVER_JS = r"""
import fs from 'node:fs';
const spec = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const say = (o) => process.stdout.write('\nVF_RESULT ' + JSON.stringify(o) + '\n');
try {
  const t0 = Date.now();
  const { renderFilm } = await import('/app/worker/plan.mjs');
  const { syncReport } = await import('/app/worker/sync.mjs');
  const words = JSON.parse(fs.readFileSync(spec.words, 'utf8'));
  const sync = await syncReport({ film: spec.film, beats: spec.beats, words, fps: spec.fps, scale: spec.scale });
  const t1 = Date.now();
  const r = await renderFilm({
    film: spec.film, audio: spec.audio, out: spec.out, draft: spec.draft, scale: spec.scale, fps: spec.fps,
    chunkFrames: spec.chunkFrames, concurrency: spec.concurrency, skipSync: true,
    lengthBounds: { min: spec.minSeconds, max: spec.maxSeconds },
    timeCheckMode: 'sampled', timeCheckSamples: 6,
  });
  const t2 = Date.now();
  const rec = r.record;
  say({ ok: true, syncMs: t1 - t0, renderMs: t2 - t1, syncOk: sync.ok,
        record: { frames: rec.frames, fps: rec.fps, width: rec.width, height: rec.height, seconds: rec.seconds, renderer: rec.renderer, browser: rec.browser, mode: rec.mode, image: rec.image, sha256: rec.sha256 } });
} catch (e) {
  say({ ok: false, code: (e && e.code) || 'error', message: String((e && e.message) || e).slice(0, 4000) });
}
"""


def _render_inputs(kind: str):
    """The same driver and settings as tools/modal-probe/probe.mjs `render` (yesterday's Sandbox runs)."""
    draft = kind == "draft"
    wd = "/work"
    spec = {
        "film": "/engine/films/sample/film.js", "audio": f"{wd}/audio/voice.wav", "out": f"{wd}/out/{kind}.mp4",
        "words": "/app/engine/films/sample/words.json",
        "beats": [{"shot": "hook", "word": 0}, {"shot": "rise", "word": 8}, {"shot": "land", "word": 15}],
        "draft": draft, "scale": 0.5 if draft else 1, "fps": 15 if draft else 30, "chunkFrames": 30 if draft else 60,
        "concurrency": 4, "minSeconds": 1, "maxSeconds": 180,
    }
    return spec, DRIVER_JS
