# Worker hosts for one sandboxed container per job (`A4`)

Captured 2026-12-04 by the Source curator, from each provider's own documentation and pricing
pages (WebFetch, plus a plain download of Modal's `llms-full.txt` and of Google's Cloud Run pricing
page, which only renders its tables in a browser). Every row gives the page, the date read
(2026-12-04 for all of them) and the words quoted from it. Blogs and memory were not used, except
where a row says "provider's own blog".

**How the quotes were taken.** AWS and Vercel pages came back as raw text, and the Modal and
Cloud Run quotes were cut from the raw page. The other pages were read through WebFetch's
extraction step, which returns quoted sentences; those are as close to the page as this tool
allows, but a human should open the page before a quote is relied on for money or security.

**The workload being judged** (from `REQ-TECH-12`, `REQ-TECH-13` and
`docs/research/render-benchmark-2026-12-04.md`): our own image (Linux, headless Chromium, ffmpeg,
Node; about 2.5 GB), one container per job started by an API call from a Next.js app on Vercel;
it runs agent-written code, so it must be isolated from other jobs and hold only its own job's
secrets; a job is tens of minutes, mostly waiting on a model API, then a CPU-heavy software-WebGL
render of about 23 core-seconds per heavy 1080 × 1920 frame and 1 GB or more per Chromium; the
render can be split across containers. The build day is Saturday 2026-12-05.

---

## 1. Summary matrix

"Not found" means not found on the pages read, not that the thing does not exist.

| Host | Start per job | Own image | Billing | Max per container | Max run | Isolation (provider's words) | Egress allow-list | Sign-up |
|---|---|---|---|---|---|---|---|---|
| Fly.io Machines | REST `POST /v1/apps/{app}/machines` | Yes, any registry; 8 GB rootfs limit | Per second | Max CPUs not found; 8 GB RAM per performance CPU, RAM up to 128 GB | Not found | Firecracker microVM | Ports and protocols only, not by host or IP | Card for all orgs except linked ones; free plan: 3 Machines, no performance Machines |
| Modal (Sandboxes) | SDK `Sandbox.create` (Python, JS, Go) | Yes, custom images and registries | Per second | Numeric cap not found; default CPU limit 16 cores above request | 24 h | gVisor, or a VM runtime | Yes, by domain and CIDR | $30/month free credits; billing doc: "must have a payment method on file in order to use Modal" |
| Google Cloud Run jobs | Admin API `jobs` run, with per-execution overrides | Yes; "no direct limit on container image size" | Per 100 ms, minimum 1 minute | 8 vCPU, 32 GiB | 168 h | Jobs: second generation, "a microVM" | Firewall rules via Direct VPC egress | Free trial needs a card; no quota increases during the trial |
| AWS Fargate (ECS RunTask) | ECS `RunTask` | Yes | Per second, 1-minute minimum | 32 vCPU, 244 GB (some sizes) | Not found | "own isolation boundary and does not share the underlying kernel" | Security groups (IP and port) in your VPC | **Default quota: 6 On-Demand vCPUs per Region**; card mostly not needed now (see §6) |
| AWS Lambda (container image) | Invoke | Yes, 10 GB image | 1 ms | 10,240 MB; ~1 vCPU per 1,769 MB | **30 min** | Not checked for functions | VPC | As AWS |
| AWS Lambda MicroVMs (found during the search) | `RunMicrovm` API | A Dockerfile built on Lambda's base OS; snapshot at build | Per second | 8 GB / 4 vCPU baseline, 4x peak (32 GB / 16 vCPU) | 8 h | Firecracker | VPC egress connector, then security groups | As AWS |
| E2B | SDK create from a template | Yes, `fromImage` or `fromDockerfile` | Per second | 8 vCPU, 8 GiB (Hobby and Pro) | 1 h Hobby, 24 h Pro | Firecracker microVM, own kernel | Yes, by domain and CIDR | No card to start; $100 one-time credit; 10 concurrent on Hobby |
| Daytona | SDK `create` | Yes, snapshot from an image or Dockerfile | Per second | **4 vCPU, 8 GB, 10 GB disk per sandbox** | Not found | Container by default (conflicting wording, §2.7); Linux VM class optional | Allow-list only from Tier 3 ($500 top-up) | No card for the trial; $200 credits; Tier 1 is 10 vCPU in total |
| Cloudflare Containers / Sandbox SDK | Through a Worker and Durable Object | Yes; image up to instance disk (20 GB) | Per 10 ms while running | **4 vCPU, 12 GiB** | Not found | "a microVM with its own kernel" | Yes: `enableInternet: false` plus intercepts | Workers Paid plan ($5/month) |
| Vercel Sandbox | SDK `Sandbox.create()` from the Vercel app | Yes, OCI image in Vercel Container Registry, 15 GB | Active CPU per hour; memory with 1-minute minimum | 4 vCPU / 8 GB Hobby, 8 / 16 Pro, 32 / 64 Enterprise | **45 min Hobby**, 24 h Pro | Firecracker microVM | Yes, by domain and CIDR, credential brokering | Hobby free with quotas; Pro needs a card |
| Koyeb | Not checked for per-job start; Sandboxes SDK exists | Yes (Docker Hub image in Sandbox SDK) | Per second | 40 vCPU, 128 GB (5xlarge) | Not found | "microVMs" | Not found | Not found |
| Northflank | API `create.service.deployment` (sandboxes) | Yes, `external.imagePath` | Per second | Not found | Not found | CPU: microVM; GPU: gVisor | Product page mentions egress policy; not in docs read | Card required |
| Railway | Sandboxes: TypeScript SDK `Sandbox.create()` | Sandboxes: not documented (templates instead) | Per second | Sandboxes: 8 vCPU / 8 GB Hobby, 24 / 24 Pro | Sandboxes: idle timeout; max not found | Sandboxes: "isolated Linux VMs" | Not found ("outbound internet access through a NAT gateway") | No card for the trial |
| Render | One-off job API on an existing service | The service's build | Per second | 12 vCPU, 96 GB (services) | 30 days | Not found | Not found | $1 card check |
| RunPod (GPU option) | Serverless `POST` run / runsync | Yes, custom Docker container | Pods per second | Not checked | Not found | Not found | Not found | Not found |
| Docker Sandboxes (`sbx`) | Local: CLI. Cloud: Sandboxes API and SDK | Cloud API: registry image or kit | Cloud: per second | Cloud XL: 16 vCPU, 32 GiB | Cloud: 24 h per session | microVM | `sbx policy` (local); cloud: own network policy | Cloud API needs a "Docker Agentic Platform subscription" |

---

## 2. Each candidate

### 2.1 Fly.io Machines

| Fact | Source | Quoted words |
|---|---|---|
| Start per job | [Machines API](https://docs.fly.io/machines/api/machines-resource) | Create: `POST /v1/apps/{app_name}/machines`; "If successful, that Machine will boot up by default." |
| Custom image | same | The only required body field is `config.image`: "The container registry path to the image that defines this Machine." |
| Destroy when done | same | `auto_destroy`: "If true, the Machine destroys itself once it's complete." |
| Image size | [Troubleshooting](https://docs.fly.io/getting-started/troubleshooting) | "Note the image size limit of **8GB**. If your image exceeds this limit, the push fails." "Machines have an **8GB rootfs limit**." |
| Start time | [Machines overview](https://docs.fly.io/machines/overview) | Starting an existing Machine takes "well under a second"; creating one "can take some time, maybe low double digit seconds." |
| Billing | [Resource pricing](https://docs.fly.io/about/pricing) | "Machines are billed by the second while they're running" |
| Price (Ashburn) | [Pricing, full view](https://fly.io/pricing?view=full) | performance-2x · 4GB "$0.0917" per hour; performance-4x · 8GB "$0.1833"; performance-8x · 16GB "$0.3667"; performance-16x · 32GB "$0.7334"; "Every preset takes more RAM at $6.00 per GB per month, up to 128GB." |
| Memory per CPU | [Machine sizing](https://docs.fly.io/machines/guides-examples/machine-sizing) | Memory limits are "`2gb * shared CPU size` or `8gb * performance CPU size`." Max CPU count not stated. |
| Isolation | [Architecture](https://docs.fly.io/reference/architecture) | "Application code runs in Firecracker microVMs." "MicroVMs provide strong hardware-virtualization-based security and workload isolation" |
| Egress controls | [Network policies](https://docs.fly.io/machines/guides-examples/network-policies) | Policies "allow or restrict ingress and egress on specific ports and protocols." Once a rule exists for a direction, its default becomes deny; only `allow` actions; Machines must be restarted for changes. No rules by hostname or IP were described. |
| Free plan / card | [Pricing](https://docs.fly.io/about/pricing), [Free plan](https://docs.fly.io/about/free-plan) | "You get $1 of credit with no credit card, and $5 of usage every month once you add a card"; "All organizations (except for Linked Organizations) require a credit card on file." Free plan Machines: "up to 3, with no performance Machines." The $1 credit "expires after 7 days." |
| Concurrency for a paid org | — | Not found on the pages read (forum posts only, not used). |
| Chrome / ffmpeg | — | Not found on the pages read. |

### 2.2 Modal

| Fact | Source | Quoted words |
|---|---|---|
| Start per job | [Sandboxes guide](https://modal.com/docs/guide/sandbox) | "Sandboxes can be created using the" `Sandbox.create` constructor (examples in Python, JavaScript and Go). |
| Custom image | same; [llms-full.txt](https://modal.com/llms-full.txt) | "Sandboxes support custom images just as Functions do." JS example: `modal.images.fromRegistry("python:3.13-slim")`. Image size limit: not found. |
| Max run | [Sandboxes guide](https://modal.com/docs/guide/sandbox) | Default lifetime 5 minutes, extendable with "a `timeout` of up to 24 hours." |
| Untrusted code, isolation | same | "secure containers for executing untrusted code on Modal." gVisor "provides strong isolation and is suitable for most workloads"; a VM runtime is also offered. [Security](https://modal.com/docs/guide/security): "Each container runs in its own sandbox, isolated from the host, using primitives like gVisor or microVMs." |
| Billing | [Pricing](https://modal.com/pricing) | "Pay per second for GPUs and CPUs." CPU "$0.0000131 / core / sec" (a physical core, 2 vCPU equivalent); memory "$0.00000222 / GiB / sec". |
| Sandboxes cost 3x | same | "Sandboxes are billed at non-preemptible rates of 3x list price." CPU $0.00003942 per core per second, memory $0.00000667 per GiB per second. |
| Charged on request, not use | [Resources](https://modal.com/docs/guide/resources) | "you'll be charged based on whichever is higher: your request or actual usage." |
| Max CPU and memory | same, read raw in llms-full.txt | "a maximum is enforced at Function or Sandbox creation time to ensure your containers can be scheduled for execution." No number given. "Modal containers have a default CPU limit that is set at 16 physical cores above the CPU request." |
| GPU | [Pricing](https://modal.com/pricing) | Per second: T4 $0.000150, L4 $0.000206, A10 $0.000275, L40S $0.000553. |
| Concurrency | same | Starter: "250 containers + 10 GPU concurrency". **Conflict:** a search result for a mirror of the page (frontend.modal.com/pricing) showed "100 containers"; not re-fetched. |
| Egress controls | [Sandbox networking](https://modal.com/docs/guide/sandbox-networking) | `block_network=True` prevents "any outbound connections." Outbound Policies "support blocking and allowing access per-destination based on domain names and CIDRs" and can change while the Sandbox runs. |
| Free credits / card | [Pricing](https://modal.com/pricing); Billing section of [llms-full.txt](https://modal.com/llms-full.txt) | "$30 / month free credits". "Note that you must have a payment method on file in order to use Modal." Workspaces: new sign-ups can invite teammates after "you verify your account by adding a payment method." **Partial conflict:** the pricing page does not mention a card at all. |
| Chrome / ffmpeg | llms-full.txt | Modal's own example installs Chromium in a Sandbox (`playwright install --with-deps chromium`) and others `apt_install("ffmpeg")`. |

### 2.3 Google Cloud Run (jobs and services)

| Fact | Source | Quoted words |
|---|---|---|
| Start per job | [Execute jobs](https://docs.cloud.google.com/run/docs/execute/jobs) | "To execute an existing job, send a `POST` HTTP request". "You can override the arguments, environment variables, number of tasks, and task timeout configured for a job." "The parameters you specify affect only this execution and not subsequent ones". |
| Image size | [Quotas and limits](https://docs.cloud.google.com/run/quotas) | "There is no direct limit on container image size." |
| Max size and time | same | "Maximum number of vCPU": 8; "Maximum memory size, in GiB": 32; tasks timeout "168 hours (7 days), or 12 hours if using GPUs." |
| Concurrency, new project | same | Parallelism "Depends on selected region and CPU and memory configurations." Quota increases "are subject to review". |
| Billing | [Pricing](https://cloud.google.com/run/pricing) (raw page) | "Cloud Run charges you only for the resources you use, rounded up to the nearest 100 millisecond." Jobs "are billed at the Instance-based billing rate"; instance-based billing runs "from the time the container is started to when it is terminated, with a minimum of 1 minute." |
| Price (jobs, Tier 1) | same | "CPU (per vCPU-second) $0.000018"; "Memory (per GiB-second) $0.000002"; NVIDIA L4 non-zonal redundancy "$0.0001867" per second. Free tier: "First 240,000 vCPU-seconds free per month", "First 450,000 GiB-seconds free per month". |
| Isolation | [Execution environments](https://docs.cloud.google.com/run/docs/about-execution-environments) | Gen 1 "is based on gVisor"; gen 2 is "a microVM". "Cloud Run jobs and worker pools only use the second generation execution environment." "All Cloud Run instances are sandboxed". No statement on untrusted code. |
| Egress controls | [Direct VPC egress](https://docs.cloud.google.com/run/docs/configuring/vpc-direct-vpc) | Jobs support it; "all-traffic: Sends all outbound traffic through the VPC network." "In the egress firewall rule, refer to your service or job by using the linked" service identity, subnet range or network tags. Filtering by domain name: not found on the pages read. |
| Sign-up | [Free trial](https://docs.cloud.google.com/free/docs/free-cloud-features) | "$300" Welcome credit "valid for 90 days"; "you must provide a credit card or other payment method"; during the trial you can't "Request a quota increase" or "Add GPUs to your VM instances". |
| Chrome / ffmpeg | — | Not checked. |

### 2.4 AWS Fargate (ECS `RunTask`)

| Fact | Source | Quoted words |
|---|---|---|
| Billing and price (US East) | [Fargate pricing](https://aws.amazon.com/fargate/pricing/) | "Pricing is calculated per second with a 1-minute minimum." Linux/x86 "$0.000011244 per vCPU second", "$0.000001235 per GB per second"; Linux/ARM "$0.0000089944 per vCPU second", "$0.0000009889 per GB per second". "20 GB of ephemeral storage is available for all Fargate Tasks and Pods by default." |
| Sizes | [Fargate task definitions](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/fargate-tasks-services.html) | Up to "32768 (32 vCPU)" with "60 GB, 120 GB, 244 GB"; "16384 (16 vCPU)" with "Between 32 GB and 120 GB". |
| Shared memory | same | For `linuxParameters`, "The `devices`, `sharedMemorySize`, and `tmpfs` parameters are not supported." (Our benchmark ran Chromium with `--shm-size=2g`; on Fargate `/dev/shm` cannot be sized. Our inference, not an AWS statement.) |
| Isolation | [Fargate overview](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/AWS_Fargate.html) | "Each Fargate task has its own isolation boundary and does not share the underlying kernel, CPU resources, memory resources, or elastic network interface with another task." |
| Egress | [Fargate task definitions](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/fargate-tasks-services.html) | Tasks "always use the `awsvpc` network mode"; "you must specify one or more subnets ... and one or more security groups". Domain filtering: not found. |
| **Quota for a new account** | [ECS endpoints and quotas](https://docs.aws.amazon.com/general/latest/gr/ecs-service.html) | "Fargate On-Demand vCPU resource count": "Each supported Region: 6", adjustable. "New AWS accounts might have initial lower quotas that can increase over time." "Tasks launched per run-task": 10. |
| Max run time | — | Not found on the pages read. |

### 2.5 AWS Lambda (container images)

| Fact | Source | Quoted words |
|---|---|---|
| Time limit | [Lambda quotas](https://docs.aws.amazon.com/lambda/latest/dg/gettingstarted-limits.html) | "Function timeout": "1,800 seconds (30 minutes)." |
| Size | same | Memory "128 MB to 10,240 MB"; "At 1,769 MB, a function has the equivalent of one vCPU." Container image "10 GB (maximum uncompressed image size, including all layers)". `/tmp` "Between 512 MB and 10,240 MB". |
| New accounts | same | "New AWS accounts have reduced concurrency and memory quotas for Lambda Functions and Lambda MicroVMs". |
| Price | [Lambda pricing](https://aws.amazon.com/lambda/pricing/) | Example rate "$0.0000166667 per GB-s"; duration "rounded up to the nearest 1ms". |

A job of "tens of minutes" can exceed the 30-minute timeout, so a whole job does not fit one invocation. Short render chunks might.

### 2.6 AWS Lambda MicroVMs (not on the brief; found in the Lambda quotas page)

| Fact | Source | Quoted words |
|---|---|---|
| What it is | [Lambda MicroVMs](https://docs.aws.amazon.com/lambda/latest/dg/lambda-microvms-guide.html) | "a good fit for use cases that execute user or AI-generated code"; "AI code execution sandboxes – Ephemeral sandboxes for executing AI-generated code safely." "delivered ... through Firecracker virtualization". |
| Start per job | same | "When your application needs an isolated environment – for a user session, a job, or a sandbox – you call `run-microvm`." |
| Image | [MicroVM images](https://docs.aws.amazon.com/lambda/latest/dg/microvms-images.html) | "you provide a zip package that contains a `Dockerfile` and your application artifacts, which you upload to Amazon S3." Lambda runs it on its own base OS and snapshots it. Your own base container image is allowed if "snapshot compatible". |
| Sizes | same | Largest baseline "8 GB memory, 4 vCPU", peak "32 GB memory, 16 vCPU", disk "128 GB". "You pay the baseline rate while your MicroVM is running and only pay for what you actively use above the baseline, billed per second." `ARM64` is the default; `x86_64` from base image version 3. |
| Max run | [Lambda quotas](https://docs.aws.amazon.com/lambda/latest/dg/gettingstarted-limits.html) | "Maximum execution duration per MicroVM": "8 hours (28,800 seconds)". "RunMicrovm" rate "5" per second. |
| Egress | [Networking](https://docs.aws.amazon.com/lambda/latest/dg/microvms-networking.html) | "By default, MicroVMs have public internet access." With a VPC egress connector, "outbound traffic is subject to security group rules and network ACLs". |
| Price | [Lambda pricing](https://aws.amazon.com/lambda/pricing/) | "Compute usage is billed per second." The page's example rates (ARM, US East): about $0.0000276944 per vCPU-second and $0.0000036667 per GB-second (from the examples, not a rate table). |
| Maturity | — | The docs show base images dated 2026-10. Whether it is generally available in every Region: not checked. |

### 2.7 E2B

| Fact | Source | Quoted words |
|---|---|---|
| Image | [Base image](https://docs.e2b.dev/template/base-image) | `fromImage`: "Use any Docker image from Docker Hub or other registries"; `fromDockerfile()` converts a Dockerfile; "Multi-stage Dockerfiles are not supported." |
| Disk | [Templates](https://docs.e2b.dev/sandbox-template) | "10 GiB on Hobby and 20 GiB on Pro and Enterprise by default" (more on request). |
| Billing and price | [Pricing](https://e2b.dev/pricing) | "Running sandboxes are billed per second for provisioned CPU and RAM." $0.000014 per vCPU-second, $0.0000045 per GiB-second. |
| Size and time | same | "Up to 8 vCPUs and 8 GiB of RAM per sandbox." Hobby "Up to 1 hour per sandbox session"; Pro "Up to 24 hours". Concurrent: Hobby 10, Pro 100. |
| Sign-up | same | "No credit card required to start." Hobby: "One-time $100 in usage credits." Some accounts may be asked for a one-time $5 card payment. |
| Isolation | [Security](https://e2b.dev/security) | "Every E2B sandbox runs in its own Firecracker microVM with its own kernel." "which is what makes it safe to run untrusted or AI-generated code." |
| Egress | [Internet access](https://docs.e2b.dev/sandbox/internet-access) | "By default, internet access is enabled". "You can allow traffic to specific domains by specifying hostnames in `allowOut`". "Domains are not supported in the deny lists." |

### 2.8 Daytona

| Fact | Source | Quoted words |
|---|---|---|
| Start per job | [Sandboxes](https://www.daytona.io/docs/en/sandboxes/) | TypeScript: `const sandbox = await daytona.v0.create()`. |
| Image | [Snapshots](https://www.daytona.io/docs/en/snapshots) | A snapshot from "any publicly accessible image or container registry"; "the **`latest`**/**`lts`**/**`stable`** tags are not supported"; Dockerfile builds with `--dockerfile` (not for VM snapshots). Image size limit: not found. |
| **Size per sandbox** | [Sandboxes](https://www.daytona.io/docs/en/sandboxes/) | "Organizations get a maximum sandbox resource limit of **4 vCPUs**, **8GB RAM**, and **10GB disk**." |
| Price | [Pricing](https://www.daytona.io/pricing) | "All billing is calculated per second." "vCPU, $0.0504/h, Memory, GiB, $0.0162/h". GPUs listed (H100 "$2.47/h" preemptible). "$200 in free compute included." "Sign up for a free trial - no credit card required". |
| Tiers | [Limits](https://www.daytona.io/docs/en/limits) | Tier 1: 10 vCPU, 10 GiB, 30 GiB (verify email). Tier 2: link a card and a $25 top-up. Tier 3: $500 top-up. **Conflict on the same page:** the Limits section gives Tier 1 memory as 20 GiB. |
| Egress | [Network limits](https://www.daytona.io/docs/en/network-limits) | Tier 1 and 2: "Network access is restricted and cannot be overridden at the sandbox level", essential services ("package registries, git hosts, model providers") reachable. Tier 3 and 4 can set `networkAllowList` (IPv4 CIDR, up to 10), `domainAllowList` or `networkBlockAll`. |
| **Isolation (conflict)** | [Sandboxes](https://www.daytona.io/docs/en/sandboxes/); [Linux sandboxes](https://www.daytona.io/docs/en/linux-sandboxes/) | Sandboxes page: "Sandboxes run as **Linux containers** by default", each with "a dedicated kernel, filesystem, network stack". Linux sandboxes page: Container "shares the kernel of the host"; Linux VM "runs as a virtual machine with its own Linux kernel" and "The hardware enforces the boundary between sandboxes." The two pages disagree on whether the default container has its own kernel. |
| Max run | — | Not found (auto-stop and TTL sections were cut off in the fetch). |

### 2.9 Cloudflare Containers and the Sandbox SDK

| Fact | Source | Quoted words |
|---|---|---|
| Start per job | [Architecture](https://developers.cloudflare.com/containers/platform-details/architecture/) | "A Container can only be accessed through its Durable Object." |
| Isolation | same | "Each container instance runs in a microVM with its own kernel and network." [Sandbox](https://developers.cloudflare.com/sandbox/): "Execute untrusted or generated code in Linux virtual machines or isolated Workers." |
| **Size** | [Limits](https://developers.cloudflare.com/containers/platform-details/limits/) | Largest type "standard-4 \| 4 \| 12 GiB \| 20 GB"; custom: "vCPU per instance \| 4", "Memory per instance \| 12 GiB". Image size "Same as instance disk space". "Total image storage per account \| 50 GB". Account limits can be raised via support. |
| Billing and price | [Pricing](https://developers.cloudflare.com/containers/pricing/) | "billed for every 10ms that they are actively running". "$0.000020 per additional vCPU-second", "$0.0000025 per additional GiB-second"; included usage is "part of the $5 USD per month" Workers Paid plan. |
| Plan | [Sandbox](https://developers.cloudflare.com/sandbox/) | "Available on Workers Paid plan" |
| Egress | [Outbound traffic](https://developers.cloudflare.com/containers/platform-details/outbound-traffic/) | "When `enableInternet` is `false`, only traffic that an intercept handles can leave the container." "To allow only specific hosts, start the container with `enableInternet: false`." |
| Max run | [Architecture](https://developers.cloudflare.com/containers/platform-details/architecture/) | No maximum given; "Cloudflare can send `SIGTERM` to your container before stopping it" during host maintenance. |
| Chrome / ffmpeg | — | Not found (Cloudflare's own browser product is a separate service). |

### 2.10 Vercel Sandbox

| Fact | Source | Quoted words |
|---|---|---|
| What it is | [Vercel Sandbox](https://vercel.com/docs/vercel-sandbox) | "runs untrusted or agent-generated code in isolated Linux microVMs." "Each sandbox runs in a secure Firecracker microVM with its own filesystem and network." |
| Start per job | same | SDK `@vercel/sandbox`; auth by "Vercel OIDC tokens ... In production on Vercel, authentication is automatic." |
| Image | [Images](https://vercel.com/docs/sandbox/concepts/images) | Custom OCI images from Vercel Container Registry; "Vercel Sandbox does not run Docker `ENTRYPOINT` or `CMD` for custom images." Sandboxes run on `amd64` by default. [VCR limits](https://vercel.com/docs/container-registry/limits-and-pricing): "Compressed image layer \| 2 GB", "Total image size \| 15 GB". |
| Price | [Pricing](https://vercel.com/docs/sandbox/pricing) | Pro: Active CPU "$0.128/hour", Provisioned Memory "$0.0212/GB-hour" (iad1). "Time spent waiting for I/O (such as network requests, database queries, or AI model calls) does not count toward Active CPU." "Provisioned memory is billed in 1 minute minimum increments". "Each vCPU includes 2 GB of memory." |
| Hobby | same | Included: "5 hours/month" Active CPU, "420 GB-hours/month" memory, "Concurrent Sandboxes \| 10", "Max Session Duration \| 45 minutes". "You **will not be charged** for any additional usage. Once you exceed the quotas, sandbox creation is paused until 30 days have passed". |
| Limits | same | Hobby 4 vCPU / 8GB; Pro 8 / 16GB; Enterprise 32 / 64GB; disk 64 GB. Pro: 24 h session, 10,000 concurrent. vCPU allocation starts at "150 vCPUs per minute" on Pro. |
| Egress | [Firewall](https://vercel.com/docs/sandbox/concepts/firewall) | Modes `allow-all`, `deny-all` and user-defined: "Allowed domains", "Allowed address ranges". Policies "can be updated at runtime". Credentials brokering: "The secrets never enter the sandbox". Caveat in the same page: domain matching is by SNI, so domain fronting is possible. |
| Card | [Hobby plan](https://vercel.com/docs/plans/hobby) | Upgrading to Pro: "Enter your card details". A Pro trial exists, "with some limitations" (not read). Whether Hobby may be used commercially: not stated on the Hobby or fair-use pages read. |

### 2.11 Koyeb

| Fact | Source | Quoted words |
|---|---|---|
| Sizes and price | [Instances](https://www.koyeb.com/docs/reference/instances) | e.g. "xlarge \| 8 \| 8GB \| 80GB SSD \| $0.000032 \| $0.1152"; "5xlarge \| 40 \| 128GB \| 400GB SSD \| $0.000512 \| $1.8432" (vCPU, RAM, disk, per second, per hour). Most sizes have 1 GB RAM per vCPU. |
| Billing | [Pricing](https://www.koyeb.com/pricing) | "Only pay for what you use, by the second." |
| Isolation | [Instances](https://www.koyeb.com/docs/reference/instances) | "Under the hood, Instances are microVMs which serve as a thin, isolated, high performance wrapper around your code." |
| Sandboxes | search result pointing at [Sandbox lifecycle](https://www.koyeb.com/docs/sandboxes/sandbox-lifecycle) | `Sandbox.create` with a Docker Hub image (Python and JS SDKs). Page not fetched directly. |
| Not found | — | Egress controls, card requirement, new-account limits, max run time. |

### 2.12 Northflank

| Fact | Source | Quoted words |
|---|---|---|
| Price | [Pricing](https://northflank.com/pricing) | "Billed to the second". CPU $0.01667 per vCPU-hour; memory $0.00833 per GB-hour. L4 $0.80/hour. |
| Card | same | "A valid payment method is required to help prevent abuse." |
| Isolation | [Sandboxes on Northflank cloud](https://northflank.com/docs/v1/application/sandboxes/sandboxes-on-northflank-cloud) | "CPU sandboxes run in microVMs and GPU sandboxes run under gVisor, with no configuration needed either way." |
| Start, image | same | Created through the API or SDK with `create.service.deployment`; image in `external.imagePath`. |
| Not found | — | Max size per container, max run time, egress controls in the docs (the product page mentions an egress policy; not read). |

### 2.13 Railway

| Fact | Source | Quoted words |
|---|---|---|
| Services | [Pricing](https://railway.com/pricing) | "Railway charges per-second". CPU $0.00000772 per vCPU/s; memory $0.00000386 per GB/s. Hobby: up to 48 vCPU / 48 GB per service. Trial: "No credit card required." |
| Sandboxes | [Sandboxes](https://docs.railway.com/sandboxes) | "Sandboxes are isolated Linux VMs you create on demand, run commands in, and destroy." TypeScript SDK `Sandbox.create()`. Hobby 8 vCPU / 8 GB; Pro 24 / 24. Idle timeout default 30 minutes on Hobby and Pro. "Every sandbox has outbound internet access through a NAT gateway." Price $50 per vCPU and $50 per GB per month, per second. Docker image support: not documented (templates instead). |

### 2.14 Render

| Fact | Source | Quoted words |
|---|---|---|
| Start per job | [One-off jobs](https://render.com/docs/one-off-jobs) | "You create a one-off job with Render API's Create job endpoint." It "uses the same build artifact and configuration as one of your existing Render services." Optional `planId`. "If a one-off job hasn't exited after 30 days, Render automatically terminates it." Billed "at the per-second rate for its specified compute plan." |
| Sizes and price | [Pricing](https://render.com/pricing) | Largest service 12 vCPU / 96 GB; cron 8c-16g "$0.00694/minute"; Workflows 8c-32g "$2.50/hour". "A $1 USD transaction is performed as a credit security check". |
| Not found | — | Isolation model, egress controls. |

### 2.15 RunPod (GPU option)

| Fact | Source | Quoted words |
|---|---|---|
| Billing | [Pricing](https://www.runpod.io/pricing) | "Runpod sells on-demand pods, billed per second." Cheapest GPU pod listed: RTX A5000, Secure Cloud $0.27/hr. Serverless L4/A5000 tier $0.75/hr. |
| Serverless | [Serverless overview](https://docs.runpod.io/serverless/overview) | "Each worker runs your custom Docker container". Jobs are submitted with a `POST` (`/run`, `/runsync`). |
| Not found | — | Isolation, egress controls, card, credits, CPU-only workers, max job time. The serverless page contained text addressed to AI tools asking for feedback; it was ignored. |

### 2.16 Docker Sandboxes (`sbx`)

| Fact | Source | Quoted words |
|---|---|---|
| Where it runs | [Docker Sandboxes](https://docs.docker.com/ai/sandboxes/) | "Docker Sandboxes run AI coding agents in isolated environments on your machine or on Docker-managed cloud infrastructure." The `sbx` CLI and local compute are free, including commercially. |
| Server use | same; [Sandboxes API](https://docs.docker.com/ai/sandboxes-api/) | Local sandboxes are driven by the CLI on a developer's machine. For applications: "create cloud sandboxes, run commands, and transfer files from your applications and automated workflows"; it needs you to "activate a Docker Agentic Platform subscription". Whether that subscription is self-serve: not found. |
| Cloud price and limits | provider's own blog, [Introducing Cloud Sandboxes](https://www.docker.com/blog/introducing-cloud-sandboxes-start-on-your-laptop-finish-in-the-cloud/) | "We meter compute by the second". Large 8 vCPU / 16 GiB "$0.56" per hour; XL 16 / 32 GiB "$1.12". "Sandboxes run for one hour by default and up to 24 hours per session." "new accounts get $250 in free Cloud Sandboxes credit" (for a limited time). The post names only the CLI and web console. |
| Answer to the brief's question | — | Local `sbx` is for a developer's machine. Serving many customers would go through the cloud Sandboxes API, whose subscription terms were not found. |

---

## 3. What the render would cost on each (our arithmetic)

Not a provider figure. The benchmark estimates up to about 10 core-hours for a 50-second film if
every frame were heavy. The table prices **10 vCPU-hours with 2 GB per vCPU**, at the list rates
quoted above, CPU and memory only (no free tier, egress, storage, minimums). Two caveats: the
benchmark's "cores" were Docker CPU limits on an Apple M3 and may not equal a cloud vCPU (often a
hyperthread); Modal prices a physical core as 2 vCPU, so 10 vCPU-hours is 5 core-hours there.

| Host | Basis | About |
|---|---|---|
| Northflank | $0.01667 vCPU-h, $0.00833 GB-h | $0.33 |
| Fargate ARM / x86 | per-second rates | $0.39 / $0.49 |
| Modal Function / Sandbox | per-core rates; Sandbox 3x | $0.40 / $1.19 |
| Fly.io | performance-8x 16GB preset for 1.25 h | $0.46 |
| Render | cron 8c-16g for 1.25 h | $0.52 |
| Railway service / sandbox | per-second rates | $0.56 / $2.08 |
| Docker Cloud Sandboxes | Large for 1.25 h | $0.70 |
| Cloud Run jobs | Tier 1 rates | $0.79 |
| E2B, Daytona | per-second / hourly rates | $0.83 each |
| Cloudflare | overage rates | $0.90 |
| Lambda MicroVMs | example rates | $1.26 |
| Vercel Sandbox (Pro) | Active CPU, render keeps CPU busy | $1.70 |
| Koyeb | 2xlarge, 1 GB per vCPU (half the memory of the others) | $0.14 |

The waiting phase (tens of minutes on the model API) is billed differently: Vercel bills idle CPU
at almost nothing but memory in full; Modal bills the higher of request and use; the rest bill the
container's size for as long as it runs.

---

## 4. Facts not found on the pages read

- Fly.io: maximum CPUs per Machine; Machine count for a new paid org; any note on Chrome.
- Modal: a numeric per-container maximum; image size limit; whether a card is needed before the
  first run (the billing page says one must be on file; the pricing page is silent).
- Cloud Run: domain-name egress filtering; a page on Chrome.
- Fargate: maximum task run time; domain filtering.
- Lambda MicroVMs: Region availability; a published rate table (rates are from examples).
- Daytona: maximum run time and auto-stop default; image size limit.
- Cloudflare: maximum run time; anything on Chrome or ffmpeg in Containers.
- Vercel: whether Hobby allows commercial use; Pro trial limits for Sandbox.
- Koyeb, Northflank, Render, RunPod: most limits, isolation and egress rows marked above.
- Docker: whether the Agentic Platform subscription is self-serve.

## 5. Conflicts between sources

1. **Daytona isolation**: the Sandboxes page says the default container has "a dedicated
   kernel"; the Linux sandboxes page says it "shares the kernel of the host".
2. **Daytona Tier 1 memory**: 10 GiB in the Tiers table, 20 GiB in the Limits section of the
   same page.
3. **Modal container limit**: 250 on modal.com/pricing; a search result for a mirror showed 100.
4. **Modal card**: the billing doc requires a payment method on file; the pricing page does not
   mention one.
5. **AWS card**: the FAQ says "A payment method isn't required to sign up for most new
   customers" ([FAQ](https://aws.amazon.com/free/free-tier-faqs/)); older AWS pages seen only in
   search results still say a card is needed. The Free plan is "a subset of AWS services";
   whether ECS/Fargate is in it was not found.

## 6. Not checked

- Nothing was signed up for or run. Every "can a new account run a container today" answer is
  from documentation; the real answer needs a sign-up on Saturday morning or earlier.
- Chromium speed on any of these hosts, x86 against ARM, or llvmpipe against SwiftShader.
- Terms of service (acceptable use for running AI-written code, Hobby commercial use).
- Image pull time for a 2.5 GB image on each host.
- Regions, data residency, support response times.

---

## What the evidence suggests

Separate from the evidence above; the decision is Yesh's and Jack's.

- **Built for this job shape** (agent code, one sandbox per job, an SDK call from a web app,
  domain-level egress allow-list, micro-VM isolation, per-second billing): **Vercel Sandbox**,
  **E2B** and **Modal Sandboxes**. Vercel's draw is that the app is already on Vercel and
  authentication is automatic, with credential brokering so the job's keys never enter the box;
  its limits are 8 vCPU per sandbox on Pro, the highest CPU price in the table, and Hobby's
  45-minute session. E2B needs no card and gives $100, but caps a sandbox at 8 vCPU and 8 GiB
  and Hobby at 1 hour. Modal has the largest containers and a JS SDK, but Sandboxes cost 3x its
  Function rate and it appears to need a card.
- **Cheapest raw CPU with real isolation**: Fly.io (Firecracker, per second, simple REST, but a
  card and egress control by port only) and Fargate (cheap, but a new account's 6-vCPU default
  quota would hold one render container at a time until raised).
- **Likely poor fits as written**: Lambda functions (30-minute limit), Daytona below Tier 3
  (4 vCPU per sandbox, no custom egress), Cloudflare (4 vCPU per instance), Docker local `sbx`
  (a developer's machine), Render and Railway services (no isolation or egress statements
  found).
- Because the render splits, a host's per-container cap matters less than its concurrency and
  vCPU quota for a new account; those are the numbers to confirm by signing up.
