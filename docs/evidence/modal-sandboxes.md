# Modal Sandboxes as a worker host, read against `lib/host` (`A4`)

Captured 2026-12-04 by the Source curator. It goes deeper than `worker-hosts.md` §2.2 on one
candidate: what Modal's Sandboxes and its JavaScript/TypeScript SDK can and cannot do, compared
point by point with what `lib/host/index.ts` requires a host to guarantee. Nothing was signed up
for, run against Modal or installed. Every fact gives its source, the date read (2026-12-04 for
all of them) and the words quoted from it.

**How the quotes were taken.**

- **Modal's documentation**: a plain download of [llms-full.txt](https://modal.com/llms-full.txt)
  (2.6 MB, Modal's own single-file copy of its guides, reference and examples). Quotes are cut
  from that raw text, so they are verbatim. Each row names the guide page the quote belongs to,
  using the URL Modal's own pages link to for that section; the text was not re-read on each HTML
  page.
- **The JS SDK**: the published npm tarball of `modal` 0.12.0, downloaded from the registry and
  unpacked but not installed or run. Quotes come from its type definitions
  (`dist/index.d.ts`, the doc comments the SDK ships) and, where marked, from its compiled code
  (`dist/index.js`). Examples are raw files from the SDK's GitHub repository.
- **Pricing**: a plain download of [modal.com/pricing](https://modal.com/pricing), tags stripped.
  The page splits each price across many elements; the figures below are the page's own
  "$0.0000131"-style strings.
- **Chromium**: raw text of two Chromium source-tree documents (googlesource `?format=TEXT`) and
  the Markdown copy of a Chrome for Developers article (`.md.txt`), all verbatim.
- **Playwright**: read through WebFetch's extraction step (a summarising tool), so those quotes
  are as close as that tool allows; a human should open the page before relying on them.

---

## 1. The JS/TS SDK: package, authentication, images

| Fact | Source | Quoted words |
|---|---|---|
| Package and version | [npm registry, `modal`](https://registry.npmjs.org/modal) (JSON) | `dist-tags`: `latest` "0.12.0" (published "2026-12-01T04:42:52.986Z"), `next` "0.12.1-dev.2". Description "Modal SDK for JavaScript/TypeScript"; licence "Apache-2.0"; repository `github.com/modal-labs/modal-client`. Still a 0.x version; several options are marked "Will be removed in version 0.13.0". |
| Where the code lives now | [modal-labs/libmodal README](https://github.com/modal-labs/libmodal) | "The JS and Go SDKs has migrated to https://github.com/modal-labs/modal-client. JS SDK releases will remain at https://www.npmjs.com/package/modal." The GitHub API reports `libmodal` as `archived: true`. (Modal's JS/Go guide page still links its JS reference to `modal-labs.github.io/libmodal`.) |
| Runtime | npm package README | "Install this in any server-side Node.js / Deno / Bun project." "Node 22 or later. We bundle both ES Modules and CommonJS formats". |
| Parity with Python | npm package README; [JS and Go SDKs guide](https://modal.com/docs/guide/sdk-javascript-go) | "We're approaching feature parity with the main Modal Python SDK, although defining Modal Functions will likely remain exclusive to Python." Guide: "Using Sandboxes in JS/Go projects, to safely execute arbitrary commands, run untrusted user code, or as a safe environment for AI agents." |
| Authentication | npm package README | "in machine environments set these environment variables: `MODAL_TOKEN_ID` … `MODAL_TOKEN_SECRET`". "OAuth integrations can instead set `MODAL_OAUTH_REFRESH_TOKEN`, `MODAL_OAUTH_CLIENT_ID`, and `MODAL_OAUTH_JWT_KEY`". "The config file path can be customized via `MODAL_CONFIG_PATH` (defaults to `~/.modal.toml`)." |
| Other variables the client reads | `dist/index.js` (compiled code) | Reads `MODAL_SERVER_URL`, `MODAL_ENVIRONMENT`, `MODAL_IMAGE_BUILDER_VERSION`, `MODAL_LOGLEVEL`, `MODAL_PROFILE`, `MODAL_SANDBOX_V2` (defaults to true). |
| Image sources in JS | `dist/index.d.ts`, `ImageService` | Only `fromId`, `fromName` (a published Modal Image), `fromRegistry(tag, secret or params)`, `fromAwsEcr(tag, secret)`, `fromGcpArtifactRegistry(tag, secret)`. An Image can be extended with `dockerfileCommands(commands)` and built eagerly with `build(app)`, then `publish(name)`. There is no `fromDockerfile` and no way to add local files in the JS SDK (the strings `fromDockerfile`, `addLocalDir`, `addLocalFile` do not occur in the type definitions). |
| Private registry auth | `dist/index.d.ts`, `fromRegistry` | "The keys of the Secret select the auth type: `AWS_*` for AWS ECR, `SERVICE_ACCOUNT_JSON` for GCP, or `REGISTRY_USERNAME` and `REGISTRY_PASSWORD`." |
| Registries supported | [Using existing images](https://modal.com/docs/guide/existing-images) | "The `from_registry` method can load images from all public registries, such as Nvidia's `nvcr.io`, AWS ECR, and GitHub's `ghcr.io`." Private: Docker Hub with a read-only token as `REGISTRY_USERNAME`/`REGISTRY_PASSWORD`; ECR with `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION` ("Modal will use your access keys to generate an ephemeral ECR token … We don't store this token but will cache the image once it has been pulled"); Google Artifact Registry; Azure ACR via token credentials "the same way as Docker Hub". |
| Example: private ECR image from JS | [sandbox-private-image.ts](https://github.com/modal-labs/modal-client/blob/main/js/examples/sandbox-private-image.ts) | `modal.images.fromAwsEcr("…dkr.ecr.us-east-1.amazonaws.com/…:python", await modal.secrets.fromName("…", { requiredKeys: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"] }))` |
| Pushing a locally built image | — | **Not found.** No page describes pushing an image to Modal. The routes are: pull from a registry, have Modal build a Dockerfile (`modal image build`, a command of the Python CLI: "Build an Image from a Dockerfile and publish it as NAME"; or `Image.from_dockerfile` in Python), or extend an image with `dockerfileCommands` from JS. "Since Modal doesn't use Docker to build containers, we have our own implementation of the Dockerfile specification." `EXPOSE`, `HEALTHCHECK`, `LABEL`, `ONBUILD`, `STOPSIGNAL`, `VOLUME` "have not been implemented yet." |
| Platform | Using existing images | The image must have "a variant matching the `platform` selected in `from_registry`, or `linux/amd64` by default." JS: `ImageFromRegistryParams.platform`, "e.g. `"linux/arm64"`". |
| Pinning by digest | Modal example in llms-full.txt (SGLang); `modal server deploy` reference | An example passes `"lmsysorg/sglang@sha256:763c…4944c"` to `from_registry`. CLI reference: "If a tag such as ``latest`` changes in the registry, pass ``--force-build`` to pull it again, or reference the image by digest." No sentence states digest support for `fromRegistry` in the JS SDK; it takes a raw tag string. |
| Tags are cached | [Sandboxes guide](https://modal.com/docs/guide/sandboxes) | "Modal treats external Image tags as immutable once pulled. … Modal does not detect upstream changes to mutable tags like `:latest`." |
| Prefer pre-built images | Sandboxes guide | "it's recommended to use Modal's named Images with sandboxes, rather than using inline Image definitions." `fromName` "will never implicitly rebuild an Image." |
| Faster pulls | Fast pull from registry (llms-full.txt) | Pulls "can be significantly improved by adopting the eStargz compression format", built with `docker buildx build … --output type=registry,compression=estargz,force-compression=true,oci-mediatypes=true`. |
| Image size limit | — | Not found. |

## 2. Sandbox controls against the interface's guarantees

`SandboxCreateParams` in `dist/index.d.ts` is the full list of what the JS SDK can set at
creation. Quoted doc comments:

| Control | Source | Quoted words |
|---|---|---|
| CPU request | `SandboxCreateParams.cpu` | "Reservation of physical CPU cores for the Sandbox, can be fractional. Modal Sandboxes support bursting above the CPU request, so most users don't need to specify a request." |
| CPU hard limit | `cpuLimit` | "Hard limit of physical CPU cores for the Sandbox, can be fractional." The code refuses `cpuLimit` without `cpu`: "must also specify cpu when cpuLimit is specified". |
| CPU limit behaviour | [Resources](https://modal.com/docs/guide/resources) | "Modal containers have a default CPU limit that is set at 16 physical cores above the CPU request." "The host enforces this limit by throttling the container's CPU usage so it cannot exceed the limit." |
| Memory request and hard limit | `memoryMiB`, `memoryLimitMiB` | "Reservation of memory in MiB." / "Hard limit of memory in MiB." Resources guide: "a hard memory limit which will 'Out of Memory' (OOM) kill containers which attempt to exceed the limit." |
| Burst and eviction | [Sandbox resources and pricing](https://modal.com/docs/guide/sandbox-resources) | "By default, each Sandbox requests 0.125 CPU cores and 128 MiB of memory and bursts beyond that as needed." "The worst case is an out-of-memory eviction … eviction probability SLO of less than 0.0001% per minute for Sandboxes above their request but under 8 GiB". |
| Limits for agent code | same | "Limits are particularly useful when an AI agent controls what runs inside the Sandbox, as they prevent misbehaving or adversarial workloads from consuming unbounded resources." |
| Maximum CPU and memory | Resources | "a maximum is enforced at Function or Sandbox creation time … Requests exceeding the maximum will be rejected with an `InvalidError`." **No number given.** Modal's own examples request `cpu=32, memory=262144` (on a Function with eight H100s). |
| Process count | — | **Not found.** No pids or process limit is documented or present in `SandboxCreateParams` (JS) or `Sandbox.create` (Python). |
| Disk | Sandbox resources and pricing; Resources | "Sandboxes have the same disk limits as other Modal containers, and their disk size cannot be increased. On the VM runtime, the root filesystem is a fixed 512 GiB." Resources: writes are limited by "The size of the underlying worker's SSD disk capacity" and "A per-container disk quota that defaults to 512 GiB." "Hitting either limit will cause the container's disk writes to be rejected". (The wire protocol in `dist/index.js` has an `ephemeralDiskMb` field, but neither SDK's Sandbox create exposes it; `ephemeral_disk` is documented for Functions only.) No way to set a smaller disk, a work-folder size, `/tmp` size or `/dev/shm` size was found. |
| Max lifetime | `timeoutMs`; [Sandboxes guide](https://modal.com/docs/guide/sandboxes) | "Maximum lifetime of the Sandbox in milliseconds. Defaults to 5 minutes." Guide: "a `timeout` of up to 24 hours". The JS code requires "a multiple of 1000ms". |
| Idle timeout | `idleTimeoutMs`; Sandboxes guide | "The amount of time in milliseconds that a Sandbox can be idle before being terminated." Active means "an active command running", "stdin is being written to", or "an open TCP connection over one of its Tunnels". |
| Runtime | `runtime`; Sandboxes guide | `type SandboxRuntime = "gvisor" \| "vm"`; "or undefined to let Modal pick." gVisor "provides strong isolation and is suitable for most workloads." VMs run "in a virtual machine with its own Linux kernel". Changelog 1.6.0: gVisor "is the current default behavior, but the default may change in the future." |
| Isolation model | [Sandbox networking, Security model](https://modal.com/docs/guide/sandbox-networking) | gVisor "implements the Linux system call interface in userspace. System calls from the Sandbox are handled by gVisor instead of the host kernel"; VMs are "isolated by the CPU's hardware virtualization through the Linux KVM hypervisor." "Sandboxes are not authorized to access other resources in your Modal workspace the way that Modal Functions are by default. As a result, the blast radius of any malicious code will be limited to the Sandbox itself." |
| Untrusted code | Sandboxes guide; [Security](https://modal.com/docs/guide/security) | "secure containers for executing untrusted code on Modal. Sandboxes are useful for tasks like executing code generated by an LLM". Security, shared responsibility, customer side: "Run untrusted code … with guardrails such as egress restrictions, resource limits, and timeouts. Keep Secrets and credentials out of untrusted workloads." |
| **User (root)** | Using existing images, "`USER`" | "**Modal containers always run as root (uid 0).** The `USER` instruction is ignored, whether it appears in your Dockerfile or is inherited from a base image". "To reduce privileges … use OS user management features like `setuid`." Neither SDK's `exec` takes a user (Python: `exec(self, *args, stdout=…, stderr=…, timeout=None, workdir=None, env=None, secrets=None, text=True, bufsize=-1, pty=False, …)`; JS `SandboxExecParams` likewise). |
| Read-only root filesystem | — | **Not found.** No such option in either SDK. The root filesystem is writable: Modal itself writes `/etc/modal/sandbox-egress-ca.crt` into it when TLS decryption is used, and filesystem snapshots copy "the Sandbox's root filesystem". |
| Block all network | `blockNetwork`; Sandbox networking | JS: "Whether to block all network access from the Sandbox." Guide: "Set `block_network=True` on Sandbox creation to prevent the Sandbox from making any outbound connections. This is irrevocable during the Sandbox lifetime." |
| Default network | Sandbox networking | "By default, Sandboxes can make outbound connections to any public IP address. Connections to private, link-local and other reserved ranges are dropped." "a default Sandbox has no ability to accept incoming network connections or access your Modal resources." |
| Allow-list | `outboundPolicy`; [Outbound Policies](https://modal.com/docs/guide/outbound-policies) | JS: "Ordered routing rules for the Sandbox's outbound traffic." Example from JS: `new OutboundPolicy({ routes: [OutboundRoute.tls({ domains: ["modal.com"] }), OutboundRoute.any().block()] })`. Guide: policies "support blocking and allowing access per-destination based on domain names and CIDRs". Limits: "100 total routes, of which 32 IP routes." The older `outboundCidrAllowlist` / `outboundDomainAllowlist` are deprecated. |
| DNS exfiltration | Outbound Policies, "DNS lookups" | "ending a policy with `OutboundRoute.any().block()` blocks (returns `NXDOMAIN`) for DNS lookups, except for names matching domains in TLS or HTTPS routes." Not protected: a `*` domain route, and "Lookups sent directly to an address allowed by an IP route". |
| Changing the policy later | `Sandbox.setOutboundPolicy` | "Replace the outbound policy of a running Sandbox." "Fails for Sandboxes created with `blockNetwork: true`." Guide: to block at start but change later, "use an `OutboundPolicy` consisting of only `OutboundRoute.any().block()`." |
| What `terminate` does | Sandboxes guide | "Terminate sends a SIGKILL, code 137". |
| Start-time claims | `dist/index.d.ts`; [Cold start](https://modal.com/docs/guide/cold-start); [Pricing](https://modal.com/pricing) | "Sandboxes are secure, isolated containers in Modal that boot in seconds." "Containers boot in about one second." Pricing FAQ: "Modal spins containers up and down in 1-2 seconds." None of these is a figure for a 2.5 GB image's first pull. |
| Scheduling failure | Changelog 1.6.0 | `Sandbox.create()` "now blocks until the Sandbox is scheduled instead of returning immediately." "If a Sandbox is unable to be scheduled … creation will time out and raise a `ResourceExhaustedError`." |

## 3. Files in and out, and running commands

| Fact | Source | Quoted words |
|---|---|---|
| Filesystem API (JS) | `dist/index.d.ts`, `SandboxFilesystem` | `copyFromLocal(localPath, remotePath)`, `copyToLocal(remotePath, localPath)`, `listFiles`, `makeDirectory`, `readBytes`, `readText`, `remove`, `stat`, `watch`, `writeBytes`, `writeText`. Paths "must be an absolute path". |
| Size limits | [Filesystem Access](https://modal.com/docs/guide/sandbox-files) (llms-full.txt section "Filesystem Access") | "These APIs may be used to read files of up to 5GB and write files of any size." Reads over the limit throw `SandboxFilesystemFileTooLargeError`: "the file exceeds the read size limit". |
| Streaming | Filesystem Access; `dist/index.js` | "It has convenience APIs for streaming file copies in both directions". In the code, `copyToLocal` pipes the command's stdout to a temporary local file and renames it; `readBytes` returns the whole file as one `Uint8Array`. Neither takes a size cap. |
| How it works inside | `dist/index.js` | Every filesystem call is an `exec` of a Modal binary inside the Sandbox: `SANDBOX_FS_TOOLS_PATH = "/__modal/.bin/modal-sandbox-fs-tools"`, given a JSON command such as `{ ReadFile: { path } }`. |
| Links | `stat` doc comment | "If `remotePath` is a symlink, the returned FileInfo describes the symlink itself, not the target it points to." Whether `readBytes`/`copyToLocal` follow a link: not stated (`watch` "is followed"). No whole-folder or archive copy exists in the API. |
| Volumes | Filesystem Access | Volumes and CloudBucketMounts "allow you to upload data once and access that data efficiently from many sandboxes." A Volume can be mounted per subdirectory so "Each Sandbox only sees its own subdirectory of the Volume." |
| exec: argv, no shell | `Sandbox.exec(command: string[], params)`; Sandboxes guide example | `sb.exec(["python", "-c", "print('hello')"], { timeoutMs: 3 * 1000 })`. Argv array; a shell is used only if the caller passes one (`["bash", "-c", …]`). |
| exec options | `SandboxExecParams` | `mode` ("text" or "binary"), `stdout`/`stderr` ("pipe" or ignore), `workdir`, "Timeout for the process in milliseconds. Defaults to 0 (no timeout).", `env`, `secrets`, `pty`. |
| exec timeout semantics | [Running commands](https://modal.com/docs/guide/sandbox-spawn) | "The timeout caps how long the command can run." Whether it kills the command's child processes too: **not found.** |
| stdout, stderr, exit code | `ContainerProcess`; Running commands | `stdin`, `stdout`, `stderr` streams; `wait(): Promise<number>` "Wait for process completion and return the exit code." "An exec's stdout and stderr are streamed to your client only when you read from them." "After an exec completes, you can read its output for up to 10 minutes. Modal then discards the output". Sandbox return codes: "Unix-style exit codes … such as success, manual termination, or out-of-memory." |
| Sandbox-wide env and workdir | `SandboxCreateParams` | `env`: "Environment variables to set in the Sandbox." `workdir`: "Working directory of the Sandbox." `command`: "Default behavior is to sleep indefinitely until timeout or termination." |
| Logs kept by Modal | `Sandbox.logs`; Security, data retention | "Access persisted entrypoint logs emitted by this Sandbox." Retention for "App and container logs" of Sandboxes: "1 day on Starter, 30 days on Team". |

## 4. GPUs in Sandboxes, and hardware WebGL in headless Chromium

| Fact | Source | Quoted words |
|---|---|---|
| GPU from the JS SDK | `SandboxCreateParams.gpu`; [sandbox-gpu.ts](https://github.com/modal-labs/modal-client/blob/main/js/examples/sandbox-gpu.ts) | "GPU reservation for the Sandbox (e.g. "A100", "T4:2", "A100-80GB:4"), or a list of them in order of preference." Example: `modal.sandboxes.create(app, image, { gpu: "A10G" })` then `sb.exec(["nvidia-smi"])`. |
| GPU forces the older backend | `dist/index.js` | `buildSandboxCreateV2RequestProto` throws "GPUs are not supported by V2 sandboxes"; `implClassForCreateParams` sends any request with `gpu` to `SandboxImplV1` instead. Persistent Sandboxes refuse GPUs: "GPUs and PTYs are not supported by persistent Sandboxes yet." |
| GPU runtime | Sandbox resources and pricing | "GPU Sandboxes are only supported with `runtime="gvisor"`." |
| GPU preemption | same; [Preemption](https://modal.com/docs/guide/preemption) | "Unlike CPU Sandboxes, GPU Sandboxes are subject to preemption." "Modal Sandboxes are not subject to preemption, except in the case where a `gpu` requirement is specified." |
| GPU types | [GPU acceleration](https://modal.com/docs/guide/gpu) | `T4`, `L4`, `A10`, `L40S`, `A100`, `A100-40GB`, `A100-80GB`, `RTX-PRO-6000`, `H100`/`H100!`, `H200`, `B200`/`B200+`, `B300`. "Using a GPU requires having a valid payment method on file." |
| GPU prices, per second | [Pricing](https://modal.com/pricing) | B200 "$0.002081", H200 "$0.001386", H100 "$0.001192", RTX PRO 6000 "$0.000942", A100 80 GB "$0.000747", A100 40 GB "$0.000608", L40S "$0.000553", A10 "$0.000275", L4 "$0.000206", T4 "$0.000150"; one more line above B200 at "$0.002497" (its label was not captured; B300 is the likely one, unconfirmed). Whether Sandboxes pay a different GPU rate: not stated; the 3x Sandbox multiplier is stated for "CPU and Memory" only. |
| Driver | [Using CUDA on Modal](https://modal.com/docs/guide/cuda) | "The NVIDIA Accelerated Graphics Driver for Linux-x86_64, version 610.57.04, and CUDA Driver API, version 13.3, are already installed." |
| Graphics on Modal GPUs | GPU memory snapshots section | Only mention: "GPU Memory Snapshots are generally incompatible with non-CUDA GPU code. For instance, use of graphics capabilities prior to snapshotting will generally cause failures." |
| Chromium, WebGL, EGL, Vulkan on Modal | — | **Not found.** Modal's pages show Chromium only on CPU (Playwright in a Function; Browser Use with Xvfb in a Sandbox). One robotics example installs `libegl-dev` on a GPU image; nothing says whether NVIDIA's OpenGL/EGL/Vulkan user-space libraries are present in GPU containers, which `NVIDIA_DRIVER_CAPABILITIES` are set, or whether gVisor's GPU support passes graphics calls through. |
| Headless Chrome and the GPU (Chromium) | [Using GPU Hardware in Headless Chrome](https://chromium.googlesource.com/chromium/src/+/main/docs/gpu/using-gpu-hardware-in-headless-chrome.md) | "With headless Chrome, pass the command line argument `--enable-gpu` to disable forcing software rendering. This defers to Chrome's default OpenGL driver autodetection, which on Linux requires that X display is available … While the default auto-detection doesn't seem to work without X11, forcing Vulkan backend (--use-angle=vulkan) have been found to work at least on some Linux configurations." |
| Flags for NVIDIA on Linux (Chrome team) | [Supercharge Web AI model testing](https://developer.chrome.com/blog/supercharge-web-ai-testing) (Chrome for Developers; linked from Chromium's [server-side GPU doc](https://chromium.googlesource.com/chromium/src/+/main/docs/gpu/server-side-headless-linux-chrome-with-gpus.md)) | "By default, Headless Chrome disables GPU. To enable it on Linux, apply all of the following flags": `--no-sandbox`, `--headless=new`, `--use-angle=vulkan`, `--enable-features=Vulkan`, `--disable-vulkan-surface`, `--enable-unsafe-webgpu`. "Running Chrome as root without this sandbox is not supported." |
| Drivers matter | same | With Colab's default drivers, `GL_RENDERER` was "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) …" (software). After `apt-get install -y vulkan-tools libnvidia-gl-525`, "ANGLE (NVIDIA Corporation, Tesla T4/PCIe/SSE2, OpenGL ES 3.2 NVIDIA 525.105.17)". "Some combinations of flags allow detection of the GPU, but don't allow you to actually use the GPU." |
| Playwright's headless build | [Playwright, Browsers](https://playwright.dev/docs/browsers) (WebFetch, summarised) | "Playwright ships a regular Chromium build for headed operations and a separate chromium headless shell for headless mode." "You can opt into the new headless mode by using `'chromium'` channel." The page says nothing on GPU or WebGL. |

## 5. CPU: cores, price, type

| Fact | Source | Quoted words |
|---|---|---|
| What a core is | Resources; Pricing | "Note that this value corresponds to physical cores, not vCPUs." Pricing: "Physical core (2 vCPU equivalent)". Sandbox resources: "The `cpu` parameter specifies physical CPU cores (1 core = 2 vCPUs)". |
| Function rate | Pricing | CPU "$0.0000131 / core / sec"; memory "$0.00000222 / GiB / sec"; "*minimum of 0.125 cores per container", "*minimum of 128 MiB per container". |
| Sandbox rate | Pricing | "Sandboxes are billed at non-preemptible rates of 3x list price." CPU (non-preemptible) "$0.00003942 / core / sec"; Memory (non-preemptible) "$0.00000667 / GiB / sec". |
| Why | Pricing FAQ | "Modal Functions are subject to preemption by default … CPU Sandboxes, on the other hand, are not subject to preemption. On Modal, a 3x multiplier is applied to the CPU and Memory list price for non-preemptible resources." |
| Billed on | Sandboxes guide; Resources | "Sandboxes are billed at `max(request, actual)`." "Disk requests are billed by increasing the memory request at a 20:1 ratio." |
| Region pinning | Pricing | "Region selection": "1.15 - 1.75x base prices". |
| Max cores, max memory | — | No number found (see §2). |
| CPU model | — | Not found. Cloud providers named: "AWS, GCP, OCI" (`MODAL_CLOUD_PROVIDER`). |

## 6. Quotas, credits, card, start time

| Fact | Source | Quoted words |
|---|---|---|
| Starter | Pricing | "Starter: $0 + compute / month"; "$30 / month free credits"; "250 containers + 10 GPU concurrency"; table: Containers "250", GPU concurrency "10"; log retention "1 day"; "The starter plan allows up to three users in a workspace." |
| Team | Pricing | "Team: $250 + compute / month"; "$100 / month free credits"; "10,000 containers + 50 GPU concurrency". |
| Included usage | Pricing FAQ | "Included usage applies to compute: Functions and Sandboxes, billed by the second for CPU, memory, and GPU time." "Starter has no monthly fee and includes $30 of compute (GPUs, CPUs, Memory) per month." |
| Card | [Billing](https://modal.com/docs/guide/billing); GPU guide | "Note that you must have a payment method on file in order to use Modal." "Using a GPU requires having a valid payment method on file." The pricing page itself does not mention a card. |
| Creation rate | Changelog 1.6.0 | Sandboxes "now use our next-generation backend, affording substantially higher creation rates and concurrency limits for CPU Sandboxes." No numeric creation rate found. |
| Egress | [Network egress billing](https://modal.com/docs/guide/network-egress-billing) | "Starting October 1, 2026, Modal charges for network egress." Starter includes "1 TiB", then "$0.04 per GiB". |

## 7. Secrets: keeping credentials out of the Sandbox

| Fact | Source | Quoted words |
|---|---|---|
| Env-var secrets are readable | Outbound Policies, "Secret injection" | "Passing Secrets as environment variables to untrusted code is risky: any process in the Sandbox can read its own environment and leak the keys." |
| Injection outside the box | same | "Secret injection avoids this by declaring header replacements on outbound HTTPS requests to given domains. This replacement happens **outside** the Sandbox, so **the secret never appears in the Sandbox's environment**." JS: `OutboundRoute.https({ domains: [...], headerReplacements: [...] })`. Requires `allow_tls_decryption=True`; "Only named Secrets are allowed in header replacements"; "One policy can access a maximum of 25 Secrets". |
| What TLS decryption adds to the box | Outbound Policies, "TLS trust inside the Sandbox" | "Modal installs the CA certificate in the root filesystem at `/etc/modal/sandbox-egress-ca.crt`" and sets `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE`. |
| Variables Modal always sets | [Environment variables](https://modal.com/docs/guide/environment_variables) | "present in every Modal container": `MODAL_CLOUD_PROVIDER`, `MODAL_IMAGE_ID`, `MODAL_REGION`, `MODAL_TASK_ID`; in Sandboxes, `MODAL_SANDBOX_ID`. "The keys for these environment variables are reserved and cannot be overridden". The image's own `ENV` values are also present. None of these is a credential. |
| Opt-in identity token | `includeOidcIdentityToken` | "If true, the sandbox will receive a MODAL_IDENTITY_TOKEN env var for OIDC-based auth (e.g. to AWS, GCP)." Off by default. |
| Modal files inside the box | `dist/index.js` | `/__modal/.bin/modal-sandbox-fs-tools` (used by every filesystem call). |
| Workspace access | Sandbox networking, Security model | Sandboxes "are not authorized to access other resources in your Modal workspace the way that Modal Functions are by default." |
| Secret limits | [Secrets](https://modal.com/docs/guide/secrets) | "at most 1,500 environment variables"; values "at most 32,768 characters". |

## 8. What the Python SDK has for Sandboxes that the JS SDK lacks

Compared from the Python `Sandbox.create` and `Sandbox.exec` reference (llms-full.txt) and JS
`SandboxCreateParams`, `SandboxExecParams` and `Sandbox` (`dist/index.d.ts`).

- **Sandbox options: no gap found.** Every Python `Sandbox.create` parameter (CPU and memory
  request and limit, runtime, GPU, timeouts, `block_network`, outbound policy, inbound allow-list,
  volumes, ports, proxy, readiness probe, OIDC token, tags, name, snapshots, persistent) has a JS
  counterpart; JS also has sidecars. Neither has a run-as user, a process limit, a disk size or a
  read-only root.
- **Image building is the gap.** JS has only `fromRegistry`/`fromAwsEcr`/`fromGcpArtifactRegistry`/
  `fromName`/`fromId` plus `dockerfileCommands`, `build` and `publish`. Python adds
  `from_dockerfile`, `add_local_dir`/`add_local_file`, `apt_install`, `pip_install`, `.env`,
  `.entrypoint` and the `modal image build` CLI.
- **Defining Functions**: Python only ("defining Modal Functions will likely remain exclusive to
  Python"); JS can call deployed ones.
- **Backend differences inside JS**: GPU Sandboxes use the V1 backend; persistent Sandboxes refuse
  GPUs, PTYs, `env` and `tags` ("`env` and `tags` are not supported by persistent Sandboxes
  yet").

## 9. Modal Functions versus Sandboxes for our job

| Question | Source | Quoted words, or "not found" |
|---|---|---|
| (a) Isolation of an ordinary Function container | Security; Sandbox networking | Platform-wide: "Each container runs in its own sandbox, isolated from the host, using primitives like gVisor or microVMs." Which runtime a Function gets is **not stated**; the `runtime` choice (gVisor or VM) is documented for Sandboxes only. Difference stated: Functions can reach workspace resources "by default"; Sandboxes cannot. |
| Restricted Functions | [Restricted Functions](https://modal.com/docs/guide/restricted-access) | `restrict_modal_access=True`: "the Function cannot access Modal resources (Queues, Dicts, etc.), call other Functions, access Modal's internal APIs". "A restricted Modal Function will have read access to its source files in the container". Table: Restricted Function "Stateless", "Function-like"; Sandbox "Stateful", "Container-like", "Interactive development, long-running sessions". |
| (b) Network blocked | `@app.function` reference | `block_network` "Whether to block network access." Restricted Functions guide: "Consider using `block_network=True`". Domain/CIDR Outbound Policies for Functions: **not found** (documented for Sandboxes). |
| (b) One input per container | Restricted Functions; Apps guide | "Use `single_use_containers=True` to ensure each container only handles one request. Containers that get reused could cause information leakage between users." "This causes each container to terminate after handling an input." |
| (b) Custom registry image | Using existing images | Yes, but "to be used with a Modal Function, the image needs to have `python` and `pip` installed and available on the `$PATH`", or `add_python`. ENTRYPOINT "must also `exec` the arguments passed to it". |
| Function limits | `@app.function` reference; Resources; Timeouts | `ephemeral_disk` "Specify, in MiB, the ephemeral disk size for the Function." (maximum "3.0 TiB"). Timeout up to 24 hours (`timeout=86400`). Same CPU/memory request and limit. Preemption: "All Modal Functions are subject to preemption by default"; on preemption Modal "will gracefully terminate the Function and restart it on the same input." |
| (c) Calling from JS/TS | `dist/index.d.ts`; JS and Go SDKs guide | `modal.functions.fromName(app, name)` then `remote(args?: any[], kwargs?: Record<string, any>)`. The Function itself must be written and deployed in Python ("defining Modal Functions will likely remain exclusive to Python"). |
| (d) CPU and memory price | Pricing; Preemption | Function list "$0.0000131 / core / sec", "$0.00000222 / GiB / sec"; Sandbox "$0.00003942", "$0.00000667" (3x). A Function with `nonpreemptible=True` pays the same 3x: "a 3x multiplier will be applied to the list price for CPU and Memory usage when `nonpreemptible` is set to `True`." |
| (d) GPU price | Pricing; Preemption | GPU prices are listed once (§4). "The `nonpreemptible` parameter is not supported for GPU Functions." GPU Sandboxes are preemptible. No separate Sandbox GPU rate found. |
| (e) Docker inside | Sandboxes guide, "Running Docker in a Sandbox" | "Use the VM runtime to run Docker in a Sandbox. Start `dockerd` as the Sandbox entrypoint and run containers with `sb.exec`." For Functions: **not found.** |
| (e) Nested virtualization, `/dev/kvm` | — | **Not found** for either. The VM runtime is itself a KVM guest; nothing says `/dev/kvm` is exposed inside it, so Docker's `sbx` microVM sandboxes inside Modal are not supported by anything read. |

**Inference, not a Modal statement: could each job run in a plain Function at the list rate?**
Technically mostly yes: a Python-defined, deployed Function with `restrict_modal_access=True`,
`block_network=True`, `single_use_containers=True`, `allow_pickle=False`, our registry image
(with Python added) and `ephemeral_disk` would cost a third of a Sandbox's CPU and memory, and
could be called from our TypeScript control plane. What would be lost: (1) the process
interface our `JobContainer` is built on: one call in, one result out, so no `run` of many
commands with separate timeouts, no `copyIn`/`copyOut` between stages, files only as call
arguments (basic types) or through a Volume, which is shared, persistent storage and breaks
guarantee 2 unless each job gets its own subdirectory and we delete it; (2) domain or CIDR
allow-lists (only all-or-nothing `block_network` is documented for Functions); (3) the choice of
VM runtime; (4) preemption: a preempted Function is restarted on the same input, so a 20-minute
render chunk can run twice and be billed twice; `nonpreemptible=True` removes that but brings
back the 3x rate; (5) a Python file in our stack, deployed with Modal's CLI. The render stage
(pure CPU, no network, splittable, idempotent per chunk) is the one stage where a Function fits
well; the agent's tool stages need the Sandbox's process interface.

---

## 10. Conflicts and changes against `worker-hosts.md`

1. **Starter container limit**: `worker-hosts.md` recorded 250 on modal.com/pricing and 100 on a
   mirror seen in a search result. The raw page read today says "250 containers + 10 GPU
   concurrency" and "Containers 250" in its table. The 100 figure was not seen.
2. **Card**: unchanged conflict. The billing guide says a payment method must be on file "in
   order to use Modal"; the pricing page does not mention one.
3. **SDK repository**: the brief named `modal-labs/libmodal`; it is archived and the JS SDK now
   lives in `modal-labs/modal-client` (`js/`).
4. **GPU price list**: `worker-hosts.md` listed four GPU rates; the same page lists more today
   (all in §4); the four match.

## 11. Not found on the pages read

- Numeric maximum CPU cores and memory per Sandbox; CPU model.
- Any process-count limit; any way to set disk, `/tmp` or `/dev/shm` size for a Sandbox.
- A non-root option ("always run as root"); a read-only root filesystem.
- Whether an `exec` timeout kills the command's child processes.
- Whether `readBytes`/`copyToLocal` follow symlinks.
- Image size limit; first-pull time for a large image; numeric Sandbox creation rate.
- Anything on WebGL, EGL, Vulkan or Chromium with a GPU on Modal; which NVIDIA user-space
  graphics libraries GPU containers get; whether gVisor passes graphics calls through.
- `/dev/kvm` inside a VM-runtime Sandbox.
- Which runtime ordinary Functions use.

---

## What this means for `lib/host`'s interface (inference, not evidence)

Our reading of the evidence above, guarantee by guarantee from `lib/host/index.ts`:

| # | Guarantee | On Modal Sandboxes |
|---|---|---|
| 1 | One container per job from the worker image, empty work folder, isolated | **Met.** One `sandboxes.create` per job, gVisor or VM. The image must reach Modal through a registry (Docker Hub, GHCR, ECR, GCP) or be rebuilt by Modal from a Dockerfile; a locally built image cannot be handed over directly. Pin by digest (Modal's own example does) and pre-build once with `build(app)`/`publish`, then start from `fromName`/`fromId`. |
| 2 | Nothing survives destroy | **Met differently.** No volume means no persistent disk, and snapshots are opt-in. But Modal keeps entrypoint logs (1 day on Starter) and exec output for 10 minutes; our worker must not print secrets or customer data to stdout. |
| 3 | Commands run without administrator rights | **Cannot be met as the host's own feature**: Modal "always run[s] as root (uid 0)" and `exec` takes no user. Met differently only if `run` wraps every argv in a privilege drop inside the box (for example `setpriv --reuid --regid --clear-groups --no-new-privs`), with root still held by Modal's own fs tool. Whether that holds up under gVisor must be tested. Chromium as non-root can then keep its own sandbox; as root it needs `--no-sandbox`. |
| 4 | CPU, memory, processes, disk, time limited; overrun stops that job only | **Partly.** CPU (`cpuLimit`, throttled), memory (`memoryLimitMiB`, OOM-kills the Sandbox, which is that job only) and total time (`timeoutMs`, up to 24 h) are met. Process count: **not offered**; only an in-box `prlimit --nproc` on the dropped user (untested). Work-folder, `/tmp` and `/dev/shm` sizes: **not offered**; the disk quota is 512 GiB and cannot be lowered, so our `workDiskMb` would have to be enforced by copy-out limits (guarantee 9) and perhaps an in-box size-limited tmpfs mount made as root before the drop (untested in gVisor). |
| 5 | No network by default; allow-list enforced by the host | **Met, and better than local.** `blockNetwork: true` from JS; an allow-list is an `OutboundPolicy` of TLS/IP routes ending in `any().block()`, enforced outside the box, with DNS filtering. Our `start` would stop refusing a non-empty `allowList` on this host. |
| 6 | Only `env` reaches the container; image settings checked | **Met.** Modal adds only non-secret `MODAL_*` variables (and CA-bundle variables if TLS decryption is used); the OIDC token is opt-in. `checkImage` cannot `docker inspect` a registry image at start; run it in CI on the image before it is pushed, and pin the digest that passed. Model keys can stay outside the box with HTTPS header injection. |
| 7 | Copy-in and copy-out through the control plane; regular files only, no links | **Met differently.** The filesystem API is per file (up to 5 GB reads), with no folder or archive copy. Best fit: `exec(["tar", "-c", …], { mode: "binary" })` and feed stdout to our own `StrictTarStream`, which already refuses links and special files; copy-in by `writeBytes` per file or a tar piped to stdin. |
| 8 | A time limit kills every process the job started | **Unknown.** `exec` has `timeoutMs`, but whether it kills children is not documented. Safe version: wrap each command in our own process-group kill, and fall back to `terminate()` (SIGKILL of the whole Sandbox) when in doubt. |
| 9 | Copy-out bounded by what the control plane will receive | **Met by our code, not Modal's.** `readBytes` buffers a whole file and `copyToLocal` has no cap, so use the exec-and-tar stream above, where our reader checks sizes and cuts the stream. |
| 10 | Limits can differ by stage | **Met.** Every limit is a per-create parameter. GPU stages run on the older backend, are preemptible and need a card. |

**What a TypeScript adapter can be built on today**: everything above is reachable from the
`modal` npm package (create, exec with argv, env, workdir, timeouts, CPU and memory limits,
`blockNetwork`, outbound policies, filesystem, terminate). Nothing found **blocks** an adapter.
Two things make it weaker than the local Docker host unless worked around inside the box: root
(guarantee 3) and no process or disk limits (guarantee 4).

**Must be measured on a real account before choosing Modal:**

1. Hardware WebGL in headless Chromium on a GPU Sandbox (gVisor): with the Chrome team's flags
   and with `libnvidia-gl` and Vulkan tools in the image, does `chrome://gpu` report an NVIDIA
   `GL_RENDERER`, or SwiftShader? Nothing in Modal's documentation says either way.
2. Many-core software render speed: the benchmark's "about 23 core-seconds per heavy frame" was
   measured with Docker CPU limits on an Apple M3; a Modal core is a physical core (2 vCPU) of an
   unstated CPU model. Time one heavy frame at 4, 8 and 16 cores.
3. Creation time for our roughly 2.5 GB image: first pull, then from a published named image, with
   and without eStargz.
4. That a privilege drop (`setpriv` or similar) works under gVisor, and that Chromium's own
   sandbox then works without `--no-sandbox`.
5. Whether an `exec` timeout kills child processes; the actual `/dev/shm` size; how disk writes
   fail at the quota.
6. Whether a new Starter account can start Sandboxes, and GPUs, without a card, and how many at
   once.
