# Production choices: where the always-on programs run, Supabase for real customers, ElevenLabs plan changes, video file size

Captured 2026-12-05 by the Source curator. Every fact gives its source, the date read
(2026-12-05 for all of them) and the words quoted from it. Nothing was signed up for, bought,
generated or called with our keys; no provider API was used. Blogs and memory were not used.

**How the quotes were taken.**

- **Raw downloads** (`curl`, no login) of each provider's own pages, using the Markdown copies the
  provider publishes where it has them: Modal's [llms-full.txt](https://modal.com/llms-full.txt)
  (the whole documentation in one file; quotes below link the guide page they belong to), Fly.io's
  `…/page.md` copies listed in [docs.fly.io/llms.txt](https://docs.fly.io/llms.txt) and
  [fly.io/pricing.md](https://fly.io/pricing.md), Railway's `…/page.md` copies listed in
  [docs.railway.com/llms.txt](https://docs.railway.com/llms.txt). Pricing pages without a Markdown
  copy ([modal.com/pricing](https://modal.com/pricing),
  [railway.com/pricing](https://railway.com/pricing)) were downloaded as HTML with scripts and tags
  stripped; such a page splits one sentence or table row across several elements, so a quote from
  it joins pieces in the page's own order.
- Quotes are cut from that raw text, so they are verbatim, except that Markdown emphasis, link
  targets and escape backslashes are dropped. `…` marks words left out.
- Where a tool other than a raw download was used, the row says so.
- "Not found" means the pages read do not say it; it does not mean the thing does not exist.
- Rows marked **(our arithmetic)** or **(inference)** are ours, not the provider's.

---

## 1. Where the three always-on programs run

**What is being placed.** Three long-running Node 22 programs that must be up all the time and
restart by themselves: a worker (takes work from a Postgres queue, runs an agent program, starts
containers on Modal; needs up to 60 seconds after the stop signal), a small HTTP proxy that the
agent's program calls for every request to Anthropic's model (streams responses; must be reachable
only by our own programs) and a scheduler (periodic tasks). All three read settings and secrets
from the environment and connect to Postgres at Supabase.

`docs/evidence/worker-hosts.md` (2026-12-04) already covers Modal, Fly.io and Railway as hosts for
the per-job container; this section covers them as hosts for always-on programs and re-checks
prices.

### 1.1 Modal

Short names for Modal sources (all read in [llms-full.txt](https://modal.com/llms-full.txt); the
link is the guide page the passage belongs to):
`SERVERS` = [Servers](https://modal.com/docs/guide/servers),
`SRVCLI` = [`modal server deploy`](https://modal.com/docs/cli/latest/server),
`APPSRV` = [`App.server` reference](https://modal.com/docs/sdk/py/latest/App#server),
`FUNCS` = [Functions](https://modal.com/docs/guide/functions) (the "Timeouts", "Autoscaling and
parallelism" passages),
`SCALE` = [Scaling out](https://modal.com/docs/guide/scale),
`LIFE` = [Container lifecycle hooks](https://modal.com/docs/guide/lifecycle-functions),
`TIMEOUTS` = [Timeouts](https://modal.com/docs/guide/timeouts),
`RETRIES` = [Failures and retries](https://modal.com/docs/guide/retries) ("Container crashes"),
`PREEMPT` = [Preemption](https://modal.com/docs/guide/preemption),
`DEPLOY` = [Managing deployments](https://modal.com/docs/guide/managing-deployments),
`WEB` = [Web Functions](https://modal.com/docs/guide/webhooks),
`REQTO` = [Request timeouts](https://modal.com/docs/guide/webhook-timeouts),
`PTOK` = [Proxy Tokens](https://modal.com/docs/guide/webhook-proxy-auth),
`SBX` = [Sandboxes](https://modal.com/docs/guide/sandboxes) ("Lifecycle", "Timeouts"),
`SBXSCALE` = [Sandboxes: Scale](https://modal.com/docs/guide/sandbox-scale),
`SBXCREATE` = [`Sandbox.create` reference](https://modal.com/docs/sdk/py/latest/Sandbox#create),
`SBXNET` = [Sandbox Networking](https://modal.com/docs/guide/sandbox-networking),
`OUTPOL` = [Outbound Policies](https://modal.com/docs/guide/outbound-policies),
`I6PN` = [Cluster networking](https://modal.com/docs/guide/private-networking),
`PROXY` = [Proxies](https://modal.com/docs/guide/proxy-ips),
`IMG` = [Using existing images](https://modal.com/docs/guide/existing-images),
`SECRETS` = [Secrets](https://modal.com/docs/guide/secrets),
`REGION` = [Region selection](https://modal.com/docs/guide/region-selection),
`DICTS` = [Dicts](https://modal.com/docs/guide/dicts), `QUEUES` = [Queues](https://modal.com/docs/guide/queues),
`DATADOG` = [Connecting Modal to your Datadog account](https://modal.com/docs/guide/datadog-integration),
`PRICE` = [modal.com/pricing](https://modal.com/pricing) (HTML, stripped).

**Which Modal product could hold a long-running process.**

| Product | Can it run our Node program indefinitely? | Source | Quoted words |
|---|---|---|---|
| **Server** (`@app.server()` or `modal server deploy`) | Built for a process that listens on a port; can be held at one container; no stated maximum lifetime | SERVERS | "Modal Servers are a serverless compute primitive optimized for low-latency HTTP communication between external clients and a process running in a container on Modal." "The startup logic must initialize a server process that binds to 0.0.0.0 and listens on a port (`8000` by default)." "Servers can use the standard `min_containers=`, `max_containers=`, and `buffer_containers=` parameters to bound the autoscaler or to keep additional containers warm". "If a singleton container is desired, it is preferable to leave `target_concurrency=` unset over setting `max_containers=1`, as the latter will prevent Modal from bringing up a replacement to gracefully shift traffic during a rolling redeployment." |
| Server from a Docker image, **no Python** | Yes, by CLI | SRVCLI | "Runs an existing container image on Modal without writing any Python." "The image needs no Python and no Modal client; it only has to serve HTTP on ``--port``. The server is started by the image's own ENTRYPOINT and CMD; ``--entrypoint`` and ``--cmd`` override them." Options include "`--min-containers INTEGER`: Minimum number of containers to keep warm." and "`--exit-grace-period INTEGER`: Seconds to let in-flight requests finish on container shutdown.  [default: 0]". |
| Server health checks | A Server whose port stops listening is replaced | SERVERS | "While a Server container is active, Modal will send health checks to verify that its port is still listening. If the container fails too many consecutive health checks, it will be terminated and replaced." |
| **Function with `min_containers`** (keep-warm) | Keeps containers warm; the work runs as inputs, each limited to 24 hours | SCALE; FUNCS; TIMEOUTS | SCALE: "`min_containers`: The minimum number of containers that should be kept warm, even when the Function is inactive." FUNCS: "Timeouts are short by default (5 minutes), but they can be extended up to 24 hours for long-running processes like model training". TIMEOUTS: "All Modal Function executions have a default execution timeout of 300 seconds (5 minutes), but users may specify timeout durations between 1 second and 24 hours." |
| Function with a custom image | Needs Python in the image, and the image's entrypoint must hand over to Modal's Python runtime | IMG | "Additionally, to be used with a Modal Function, the image needs to have `python` and `pip` installed and available on the `$PATH`." `ENTRYPOINT`: "when used with a Modal Function, it must also `exec` the arguments passed to it at some point. This is so the Modal Function runtime's Python entrypoint can run after your own." |
| `@modal.web_server` Function | Starts a subprocess listening on a port; "only run on-demand" | WEB | "you can use the `@modal.web_server` decorator to "expose" a port on the container" (example: `subprocess.Popen("python -m http.server -d / 8000", shell=True)`). "Just like all Functions on Modal, this is only run on-demand. The function is executed on container startup". |
| **Sandbox** | Up to 24 hours, then it ends | SBX; SBXSCALE | SBX: "Sandboxes have a default maximum lifetime of 5 minutes. You can change this by passing a `timeout` of up to 24 hours to the `Sandbox.create(...)` function." "If you need a Sandbox to run for more than 24 hours, we recommend using Filesystem Snapshots to preserve its state, and then restore from that snapshot with a subsequent Sandbox." SBXSCALE: "Ephemeral sandboxes have a maximum duration of 24 hours." "Sandboxes needing execution lifetimes longer than 24 hours are supported for select Enterprise customers." |
| An "always-on service" product | Not found | — | No page read names an always-on service product other than the above. |
| Dicts and Queues | Storage, not compute; entries expire | DICTS; QUEUES | DICTS: "Each object in the Dict will expire after 7 days of inactivity (no reads or writes)." QUEUES: "Queues are cleared 24 hours after the last `put` operation and are backed by a replicated in-memory database, so persistence is likely, but not guaranteed. As such, `Queue`s are best used for communication between active functions and not relied on for persistent storage." |
| Scheduled Functions (cron) | Available; Starter plan limited | PRICE | Starter: "Scheduled and Web Functions (limited)"; plan table "Cron jobs \| 5 deployed crons \| Unlimited \| Unlimited". |
| Maximum lifetime of a warm Function or Server container | Not found | SERVERS (sticky sessions passage) | The only mention: "A container remains alive as long as it hosts an active session up until the container's max runtime." No number is given anywhere read. |

**Stop signal, grace period, deploys, crashes, preemption.**

| Fact | Source | Quoted words |
|---|---|---|
| Server scale-down: requests drain, then SIGTERM, then 30 s, then SIGKILL | SERVERS | "When containers are scaled down, they will stop receiving new requests, but they may continue processing any inflight requests for up to `exit_grace_period=` seconds (maximum 3600 seconds, or 1 hour). Subsequently, the container will be sent a SIGTERM to gracefully terminate all running processes and run any exit handlers (`@modal.exit()`). The process termination and exit handlers are given an additional 30s to complete, after which the container will receive a hard SIGKILL signal if it is still running." |
| `exit_grace_period` default | APPSRV | `exit_grace_period=0`; "Grace period for in-flight requests on shutdown." |
| Function exit handler: 30 s | LIFE | "Exit handlers are also called when a container is preempted. The exit handler is given a grace period of 30 seconds to finish, and it will be killed if it takes longer than that to complete." |
| Preemption signal: SIGINT, then 30 s | [`simulate_preemption` reference](https://modal.com/docs/sdk/py/latest/exception) | "The first interrupt is the SIGINT signal. After 30 seconds, a second interrupt will trigger. This second interrupt simulates SIGKILL, and should not be caught." |
| Stopping a container by CLI | [`modal container stop`](https://modal.com/docs/cli/latest/container) | "By default, this will send the container a SIGINT signal that Modal will handle." |
| Deploy: rolling by default; old containers finish their inputs | DEPLOY | "With the default `rolling` strategy, existing containers will continue handling inputs (using the previous version of the App) until new containers have completed their cold start. Traffic will shift over to these new containers as they come online, but old containers will not shut down until they finish processing any inputs they were assigned." "With the opt-in `recreate` strategy … Existing containers will be terminated as soon as the new version is active". |
| Restarting without a code change | DEPLOY | "It's possible to cycle the containers serving an App without any changes to the code or configuration by using the `modal app rollover` command. This may be necessary if the App depends on a Secret or some other external resource that is loaded at container startup and has become invalidated." |
| Crash: restarted indefinitely for deployed Apps | RETRIES | "For deployed Apps, container crashes will be retried indefinitely, so as to not disrupt service. Modal will instead apply a crash-loop backoff and the rate of new container creation for the Function will be slowed down." |
| Servers: no retries of requests | SERVERS | "There are no built-in retries for failed requests (including requests that fail when their container is preempted or crashes). Request timeouts cannot be customized within Modal and must be set by the client or server code." |
| Functions (CPU) are preemptible by default | PREEMPT | "All Modal Functions are subject to preemption by default. If a preemption event interrupts a running Function, Modal will gracefully terminate the Function and restart it on the same input." "Preemptions are rare, but it is always possible that your Function is interrupted." |
| Non-preemptible option: 3x | PREEMPT | "If you require Functions that are guaranteed not to be preempted, you may set the `nonpreemptible` parameter … Note that a 3x multiplier will be applied to the list price for CPU and Memory usage when `nonpreemptible` is set to `True`." Servers accept the same parameter (APPSRV: `nonpreemptible=False`). |
| Sandboxes without a GPU are not preempted | PREEMPT | "Modal Sandboxes are not subject to preemption, except in the case where a `gpu` requirement is specified." |
| Web Functions: 150-second request limit | REQTO | "All Web Function types (`modal.fastapi_endpoint`, `modal.asgi_app`, `modal.wsgi_app`, and `modal.web_server`) have a maximum HTTP request timeout of 150 seconds enforced." "In case the Function takes more than 150 seconds to complete, an HTTP status 303 redirect response is returned". Whether this applies to a streamed response, or to Servers: not stated. |

**Networking: can a Sandbox with restricted outbound network reach a proxy on Modal?**

| Fact | Source | Quoted words |
|---|---|---|
| Every Server has a URL; authentication on by default | SERVERS | "Every Server is assigned a URL as its public interface." "Unlike Web Functions, Servers require authentication in requests by default … Without this setting, unauthenticated requests will be denied by Modal's proxy with a 401 code". "To authenticate a request, pass a Proxy Token as a single `Authorization: Bearer wk-<id>.ws-<secret>` header, or as separate `Modal-Key` and `Modal-Secret` headers." |
| Web Functions are public by default | PTOK | "In contrast, Web Functions are publicly available by default. Enable authentication by setting `requires_proxy_auth=True`". |
| Sandbox default network | SBXNET | "By default, Sandboxes can make outbound connections to any public IP address. Connections to private, link-local and other reserved ranges are dropped." |
| Outbound allow-list by domain and CIDR | SBXNET; OUTPOL | SBXNET: "They support blocking and allowing access per-destination based on domain names and CIDRs, as well as per-domain Secret injection on outbound HTTPS connections." OUTPOL: "An Outbound Policy allows you to control how traffic from a Sandbox to destinations outside of Modal is handled by specifying a set of _routes_." |
| A secret header added outside the Sandbox | OUTPOL | "Secret injection avoids this by declaring header replacements on outbound HTTPS requests to given domains. This replacement happens **outside** the Sandbox, so **the secret never appears in the Sandbox's environment**." Limits: "100 total routes, of which 32 IP routes." "Secret values in header replacements are resolved at creation and on each `set_outbound_policy` call". |
| `block_network` excludes policies | SBXNET | "When `block_network` is enabled, Outbound Policies can not be used." |
| Private container network (i6pn): Functions and Servers, not listed for Sandboxes | I6PN; SBXCREATE; APPSRV | I6PN: "i6pn (IPv6 private networking) is Modal's private container-to-container networking solution." "You can enable i6pn on any `modal.Function`". "only containers in the same Workspace can see each other". "i6pn networking is however region-scoped functionality". `Server` takes `i6pn=None`; `Sandbox.create`'s parameter list has no `i6pn` parameter. |
| Tunnels (a Sandbox or Function port made public) | [Tunnels](https://modal.com/docs/guide/tunnels) | "By default, tunnels are only exposed to the Internet at a secure random URL". |
| Static outbound IPs: Team plan | PROXY | "Proxies are a secure tunnel between Apps and exit nodes with static IPs." "Proxies are available on the Team and Enterprise plans." "Team Plan users can create one Proxy and Enterprise users three Proxies. Each Proxy can have a maximum of five static IP addresses." PRICE: "Static IP proxy \| Not included \| Included \| Included". |

Inference, not a Modal statement: a Sandbox could reach a proxy run as a Modal Server through the
Server's public URL, allowed by name in the Sandbox's Outbound Policy, with the Proxy Token added
by secret injection so the Sandbox never holds it. Whether Outbound Policies govern traffic to
Modal's own `*.modal.run` addresses ("destinations outside of Modal") is not stated.

**Secrets, logs, regions, plans.**

| Fact | Source | Quoted words |
|---|---|---|
| Secrets as environment variables | SECRETS; SRVCLI | SECRETS: "To inject Secrets into the container running your Function, add the `secrets=[...]` argument". "it can contain at most **1,500 environment variables**". SRVCLI: "`--secret TEXT`: Name of a Modal Secret whose keys are set as environment variables in the running container." |
| Log retention | PRICE | "Log retention \| 1 day \| 30 days \| Custom" (Starter, Team, Enterprise). |
| Log export | DATADOG | "Export Modal Function, Sandbox, and Server logs to Datadog". An OpenTelemetry integration is also listed. |
| Regions and their price multiplier | REGION; SERVERS | REGION: "A multiplier on top of our base usage pricing will be applied to any Function or Sandbox that has a container region defined." "Broad (e.g. `us`) \| 1.15x"; "Narrow (e.g. `us-west`) \| 1.75x". SERVERS: routing regions "`us-east` (default), `us-west`, `ca-central`, `eu-west`, `ap-south`, and `ap-southeast-2`". |
| Plans | PRICE | Starter "$30 / month free credits", "250 containers + 10 GPU concurrency", "Deployed apps \| 200 \| 1000 \| 1000"; Team "$250 + compute / month", "$100 / month free credits". |
| Card | [Billing](https://modal.com/docs/guide/billing); [Introduction](https://modal.com/docs/guide) | Billing: "Note that you must have a payment method on file in order to use Modal." Introduction: "Using a GPU requires having a valid payment method on file." (Unchanged since worker-hosts.md.) |

**Price of one small always-on container.**

| Fact | Source | Quoted words |
|---|---|---|
| Function and Server rates | PRICE | CPU "$0.0000131 / core / sec", "Physical core (2 vCPU equivalent)", "*minimum of 0.125 cores per container"; Memory "$0.00000222 / GiB / sec", "*minimum of 128 MiB per container". |
| Sandbox rates (3x) | PRICE | "Sandboxes are billed at non-preemptible rates of 3x list price." "CPU (non-preemptible) … 0.00003942 / core / sec"; "Memory (non-preemptible) 0.00000667 / GiB / sec". |
| Billed on request or use, whichever is higher | PRICE (FAQ) | "You'll be charged based on whichever is higher: the amount you request or the amount you actually use." |
| Plan table | PRICE | "Non-preemptible execution \| 3x base prices"; "Region selection \| 1.15 - 1.75x base prices". |

**Worked: 30-day month (2,592,000 seconds), no region pinned, no free credit (our arithmetic).**
Modal's "core" is a physical core, which its page equates to 2 vCPU.

| Request | Function or Server (preemptible) | Same, `nonpreemptible=True`, or a Sandbox (3x) |
|---|---|---|
| 0.25 core, 0.5 GiB | $8.49 + $2.88 = **$11.37** | $25.54 + $8.64 = **$34.19** |
| 0.25 core, 1 GiB | $8.49 + $5.75 = **$14.24** | $25.54 + $17.29 = **$42.83** |
| 0.5 core, 0.5 GiB | $16.98 + $2.88 = **$19.85** | $51.09 + $8.64 = **$59.73** |
| 0.5 core, 1 GiB | $16.98 + $5.75 = **$22.73** | $51.09 + $17.29 = **$68.38** |
| 1 core, 0.5 GiB | $33.96 + $2.88 = **$36.83** | $102.18 + $8.64 = **$110.82** |
| 1 core, 1 GiB | $33.96 + $5.75 = **$39.71** | $102.18 + $17.29 = **$119.47** |

Three programs at 0.25 core and 0.5 GiB each: about $34 a month preemptible, about $103
non-preemptible, before the Starter plan's $30 monthly credit (our arithmetic).

### 1.2 Fly.io Machines

Sources: `FLYPRICE` = [fly.io/pricing](https://fly.io/pricing.md);
`FLYPRICEDOC` = [Resource pricing](https://docs.fly.io/about/pricing);
`FLYBILL` = [Billing](https://docs.fly.io/about/billing);
`FLYCONF` = [App configuration (fly.toml)](https://docs.fly.io/reference/configuration);
`FLYRESTART` = [Machine restart policy](https://docs.fly.io/machines/guides-examples/machine-restart-policy);
`FLYHA` = [High availability](https://docs.fly.io/blueprints/resilient-apps-multiple-machines);
`FLYNET` = [Private Networking](https://docs.fly.io/networking/private-networking);
`FLYCAST` = [Run private apps with Flycast](https://docs.fly.io/blueprints/private-applications-flycast);
`FLYSEC` = [Secrets and Fly Apps](https://docs.fly.io/apps/secrets);
`FLYREG` = [Regions](https://docs.fly.io/reference/regions);
`FLYLOG` = [Logging overview](https://docs.fly.io/monitoring/logging-overview).

| Fact | Source | Quoted words |
|---|---|---|
| Billing | FLYPRICE | "Billed by the second while a Machine runs." "Compute prices are for Ashburn (iad); other regions vary". |
| Always-on prices | FLYPRICE; FLYPRICEDOC | FLYPRICE: "shared-cpu-1x · 256MB \| $0.0030 \| $2.19"; "shared-cpu-2x · 512MB \| $0.0061 \| $4.39"; "shared-cpu-4x · 1GB \| $0.0122 \| $8.78"; "performance-1x · 2GB \| $0.0458 \| $33.00"; "Every preset takes more RAM at $6.00 per GB per month, up to 128GB." FLYPRICEDOC: "If the worker needs more memory, a `shared-cpu-1x` Machine with 512MB costs $3.69 per month when running continuously." "One `shared-cpu-1x` 1GB Machine in Ashburn (`iad`) \| $6.70". |
| Region multiplier | FLYPRICE | "A region's price is the Ashburn price above times its multiplier"; e.g. "Frankfurt, Germany \| fra \| 1.154", "London, United Kingdom \| lhr \| 1.135". |
| Stop signal | FLYCONF | "When shutting down a Fly Machine, Fly.io sends a `SIGINT` signal to the running process by default." `kill_signal` can be "`SIGTERM`, `SIGQUIT`, `SIGUSR1`, `SIGUSR2`, `SIGKILL`, or `SIGSTOP`." |
| Grace period: default 5 s, up to 300 s, best effort | FLYCONF | "This sets how long Fly.io waits (in seconds) after sending the `kill_signal` before moving on to a forced shutdown. … The default is 5 seconds. You can set it up to a maximum of 300 seconds (5 minutes)." "Note: `kill_timeout` settings should be considered best-effort, and your app needs to be prepared to handle shorter stopping times". Applies "When using `fly deploy`", "When using `fly machine stop`", "When a machine stops due to `auto_stop_machines`". |
| Restart policy | FLYRESTART | "**`always`**: Always restart a Machine automatically and never let it enter a `stopped` state, even when the main process exits cleanly. … Recommended for "always-on" apps with no services configured". "**`on-fail`** …: Try up to `max_retries` (default 10) times within a 5-minute window". "`on-fail` is the default when there's no explicit restart policy in a Machine's config, such as Machines created by `fly launch` and `fly deploy`." |
| Host failure | FLYHA | "Each Machine runs on a single physical host. If that host fails, the Machine goes down and does not automatically start again on another host." "create at least two Machines per app or process". |
| Private network | FLYNET | "Fly Apps in an organization are connected by a mesh of WireGuard tunnels using IPv6 called a 6PN. Private networking over your 6PN is always available to apps by default". "applications from other organizations can't". "Your app's service needs to bind to/listen on `fly-local-6pn` to be accessible via its 6PN address." |
| Private address through the proxy (Flycast) | FLYCAST | "With Flycast, your apps are only visible over your organization's private network". "Flycast is not a replacement for authentication in your private applications." |
| Secrets | FLYSEC | "An app's secrets are available as environment variables at runtime on every Machine belonging to that Fly App". "The `fly secrets set` command sets one or more app secrets, then updates each Machine belonging to that Fly App. This involves a restart of the Machine". |
| Regions | FLYREG; FLYPRICE | FLYREG lists regions including "ams", "fra", "cdg", "dfw", "ewr". FLYPRICE region table: 17 regions from "Secaucus, NJ (US)" to "São Paulo, Brazil". |
| Logs | FLYLOG | "We have an app log search feature in Grafana that retains logs for 7 days." |
| Card and free allowance | FLYPRICE; FLYPRICEDOC | FLYPRICE: "Start on the Free plan with $1 of starter credit, no credit card required. Add a card to keep going when it is used up or expires. The Free plan gives $5 of usage every month after you add a card." Free plan: "Up to 3 Machines and 3 Sprites", "Credit card required." FLYPRICEDOC: "All organizations (except for Linked Organizations) require a credit card on file." |

**Worked, 30 days in Ashburn (our arithmetic from the quoted prices).** Fly sells whole shared or
performance vCPUs, not fractions: shared-cpu-1x with 512 MB **$3.69** (page), with 1 GB **$6.70**
(page); shared-cpu-2x with 512 MB **$4.39** (page), with 1 GB $4.39 + 0.5 × $6.00 = **$7.39**;
the smallest performance size, performance-1x with 2 GB, **$33.00** (page). Three shared-cpu-1x
1 GB Machines: about $20 a month.

### 1.3 Railway

Sources: `RWPRICE` = [railway.com/pricing](https://railway.com/pricing) (HTML, stripped);
`RWPLANS` = [Pricing Plans](https://docs.railway.com/pricing/plans);
`RWFREE` = [Free plan](https://docs.railway.com/pricing/free-plan);
`RWFAQ` = [Pricing FAQs](https://docs.railway.com/pricing/faqs);
`RWTEAR` = [Deployment Teardown](https://docs.railway.com/deployments/deployment-teardown);
`RWVARS` = [Variables reference](https://docs.railway.com/variables/reference);
`RWRESTART` = [Restart Policy](https://docs.railway.com/deployments/restart-policy);
`RWNET` = [Private Networking](https://docs.railway.com/networking/private-networking);
`RWSTATIC` = [Static Outbound IPs](https://docs.railway.com/networking/static-outbound-ips);
`RWVAR` = [Variables](https://docs.railway.com/variables);
`RWREG` = [Regions](https://docs.railway.com/deployments/regions);
`RWLOGS` = [Logs](https://docs.railway.com/observability/logs).

| Fact | Source | Quoted words |
|---|---|---|
| Rates (unchanged since worker-hosts.md) | RWPRICE | "Pay only for what your app uses, by the second"; "Memory $ 0.00000386 per GB / sec"; "CPU $ 0.00000772 per vCPU / sec". |
| Rates and metering in the docs | RWPLANS | "RAM \| $10 / GB / month ($0.000231 / GB / minute)"; "CPU \| $20 / vCPU / month ($0.000463 / vCPU / minute)". "You are only charged for the resources you actually use". **Conflict:** the pricing page says "by the second", the [Pricing](https://docs.railway.com/pricing) doc says "You're billed by the minute for compute resources". |
| Plans | RWPLANS | "Hobby \| $5 / month"; "Pro \| $20 / month". "The Hobby plan includes $5 of resource usage per month." "the Pro plan includes $20 of resource usage per month". |
| Free plan sleeps; Hobby needed for always-on | RWFREE | "Services on the Free plan run serverless. A service sleeps after 5 to 10 minutes without outbound traffic and wakes on the next request." "A service that keeps sending traffic, such as a bot with an open WebSocket or a worker polling a queue, stays awake. Hobby runs services always-on for $5 a month." "When the $5 runs out, your services stop until the next billing cycle or until you upgrade." Free: "1 project with up to 3 services, each up to 1 vCPU and 0.5 GB RAM". |
| Card | RWFREE; RWFAQ; RWPRICE | RWFREE: Free and Trial "Credit card \| Not required \| Not required". RWFAQ: "Railway only accepts credit cards for plan subscriptions." RWPRICE feature table: "Credit card required" (in the paid-plan column). |
| Stop signal and grace period | RWTEAR; RWVARS | RWTEAR: "Once the new deployment is active, the previous deployment is sent a SIGTERM signal and given time to gracefully shutdown before being forcefully stopped with a SIGKILL." RWVARS: "`RAILWAY_DEPLOYMENT_DRAINING_SECONDS` \| The SIGTERM to SIGKILL buffer time (in seconds), its default value is 0." Maximum: not found. |
| Overlap of old and new deploy | RWVARS | "`RAILWAY_DEPLOYMENT_OVERLAP_SECONDS` \| How long the old deploy will overlap with the newest one being deployed, its default value is `0`." |
| Restart policy | RWRESTART | "The default is `On Failure` with a maximum of 10 restarts." "`Always`: Railway will automatically restart your service every time it stops, regardless of the reason." Free plan and trial: "`Always` Is not available." "Users on paid plans can set any restart policy with any number of restarts." |
| Private network | RWNET | "Services communicate over encrypted Wireguard tunnels using internal DNS." "Each environment has its own isolated network". "Reference other services using their internal DNS name: `SERVICE_NAME.railway.internal`". |
| Static outbound IPs: Pro | RWSTATIC | "Static Outbound IPs let customers on the Pro plan assign permanent outbound IPv4 addresses to a service." |
| Secrets | RWVAR | "Variables provide a way to manage configuration and secrets across services in Railway." "When a variable is sealed, its value is provided to builds and deployments but is never visible in the UI nor can it be retrieved via the API." "Adding, updating, or removing variables, results in a set of staged changes that you must review and deploy". |
| Regions | RWREG | "US West Metal \| California, USA"; "US East Metal \| Virginia, USA"; "EU West Metal \| Amsterdam, Netherlands"; "Southeast Asia Metal \| Singapore". |
| Logs | RWLOGS | "Hobby \| 7 days"; "Pro \| 30 days". "Railway does not have a log drain setting". |

**Worked, 30 days (our arithmetic from the per-second rates, if the whole request is used all
month; Railway bills use, so idle programs cost less):** 0.25 vCPU + 0.5 GB **$10.01**; 0.25 vCPU
+ 1 GB **$15.01**; 0.5 vCPU + 0.5 GB **$15.01**; 0.5 vCPU + 1 GB **$20.01**; 1 vCPU + 0.5 GB
**$25.01**; 1 vCPU + 1 GB **$30.02**. The Hobby plan's $5 fee counts toward usage.

### 1.4 Comparison

Prices are 30 days, always on, our arithmetic from the quoted rates, with no free credit. "Core"
on Modal is a physical core (2 vCPU on Modal's page); Fly and Railway sell vCPUs.

| | Modal Server or Function | Fly.io Machine | Railway service (Hobby) |
|---|---|---|---|
| Runs a Node image with no Python | Server via `modal server deploy`: yes, if it serves HTTP on a port. Function: needs Python in the image | Yes | Yes |
| Maximum run time | Not found for a warm Server or Function container; each Function input ≤ 24 h; Sandbox ≤ 24 h | Not found (none stated) | Not found (none stated) |
| Stop signal | Server: SIGTERM; Function preemption and `container stop`: SIGINT | SIGINT by default, configurable | SIGTERM |
| Time after the stop signal | 30 s (Server and Function exit handler); a Server's `exit_grace_period` (≤ 3,600 s) is before SIGTERM, for in-flight requests | 5 s default, up to 300 s, "best-effort" | 0 s default, configurable; maximum not found |
| Restart on crash | Deployed Apps: "retried indefinitely" with backoff; Servers replaced on failed health checks | `always` or `on-fail` (10 tries in 5 min) | `On Failure` (10) by default; `Always` on paid plans |
| Host failure | Not stated | Machine "does not automatically start again on another host" | Not stated |
| Preemption (no GPU) | Functions and Servers preemptible unless `nonpreemptible` (3x price); Sandboxes not | Not stated | Not stated |
| Private network | i6pn between Functions/Servers in one region; not offered on `Sandbox.create`; a Server's URL is public but needs a Proxy Token by default | 6PN within the organization; Flycast | `*.railway.internal` within an environment |
| Secrets | Modal Secrets as environment variables | `fly secrets`, environment variables | Variables, sealed variables |
| Logs kept | 1 day (Starter), 30 days (Team) | 7 days | 7 days (Hobby), 30 days (Pro) |
| Static outbound IP | Team plan ($250/month) | Not checked | Pro plan |
| Card | "must have a payment method on file in order to use Modal" | Required for organizations; $1 without a card | Not for Free/Trial; card for subscriptions |
| Free allowance | $30/month credit (Starter) | $5/month after a card, up to 3 Machines | Free $5/month (sleeps); Hobby $5 counts toward use |
| ~0.25 core/vCPU, 0.5 GB | $11.37 (preemptible), $34.19 (3x) | shared-cpu-1x 512 MB $3.69 | $10.01 |
| ~0.5 core/vCPU, 1 GB | $22.73, $68.38 (3x) | shared-cpu-1x 1 GB $6.70; shared-cpu-2x 1 GB $7.39 | $20.01 |
| ~1 core/vCPU, 1 GB | $39.71, $119.47 (3x) | performance-1x 2 GB $33.00 (smallest performance size) | $30.02 |

**What each cannot do for us, on the pages read.**

- **Modal.** No stated always-on product: a Server is meant to answer HTTP, and is replaced if its
  port stops listening, so a worker or scheduler with no HTTP port would need one (inference). The
  time after the stop signal is 30 seconds, not the 60 the worker needs; `exit_grace_period` only
  covers in-flight requests before SIGTERM. A Function needs Python in the image and a Python
  wrapper, and its inputs end at 24 hours. Functions and Servers can be preempted unless the 3x
  non-preemptible rate is paid. A Sandbox cannot run past 24 hours. Sandboxes cannot join the
  private i6pn network (no parameter on `Sandbox.create`), so a Sandbox reaches a proxy on Modal
  only through a public URL guarded by a Proxy Token. Logs kept 1 day on Starter; static outbound
  IPs only on Team. No maximum container lifetime is published, so "up indefinitely" is not
  confirmed either way.
- **Fly.io.** A Machine does not move off a failed host; one Machine per program is a single point
  of failure. `kill_timeout` is "best-effort". CPUs are whole shared or performance vCPUs, not
  fractions. A card is required beyond $1.
- **Railway.** The Free plan sleeps services and does not allow the `Always` restart policy;
  always-on needs Hobby. The maximum draining time is not published, and the default is 0 seconds.
  Static outbound IPs only on Pro. Only four regions. The docs and the pricing page disagree on
  per-minute or per-second metering.

---
## 2. Supabase for real customers

Sources (Markdown copies, `…/page.md`, listed in [supabase.com/llms.txt](https://supabase.com/llms.txt)):
`PAUSE` = [Project Pausing](https://supabase.com/docs/guides/platform/free-project-pausing);
`PAUSEPRO` = [Pause a Pro or Team Plan project](https://supabase.com/docs/guides/platform/project-transfer/pause-project);
`BACKUPS` = [Database Backups](https://supabase.com/docs/guides/platform/backups);
`PITRUSE` = [Manage Point-in-Time Recovery usage](https://supabase.com/docs/guides/platform/manage-your-usage/point-in-time-recovery);
`SMTP` = [Send emails with custom SMTP](https://supabase.com/docs/guides/auth/auth-smtp);
`RATE` = [Auth rate limits](https://supabase.com/docs/guides/auth/rate-limits);
`FILES` = [Storage upload limits](https://supabase.com/docs/guides/storage/uploads/file-limits);
`COMPUTE` = [Compute and Disk](https://supabase.com/docs/guides/platform/compute-and-disk);
`LINK` = [Identity Linking](https://supabase.com/docs/guides/auth/auth-identity-linking);
`IDENT` = [Identities](https://supabase.com/docs/guides/auth/identities);
`CONNECT` = [Connect to your database](https://supabase.com/docs/guides/database/connecting-to-postgres);
`PSQL` = [Connecting with PSQL](https://supabase.com/docs/guides/database/psql);
`SSLENF` = [Postgres SSL Enforcement](https://supabase.com/docs/guides/platform/ssl-enforcement);
`PRICE` = [supabase.com/pricing](https://supabase.com/pricing) (HTML, stripped; the comparison table's
columns are Free, Pro, Team, Enterprise in that order).
One search was made with the Supabase documentation search tool (`search_docs`, read-only), to look
for older wording of the linking rule; it is marked where used.

### 2.1 Free plan: pausing an inactive project

| Fact | Source | Quoted words |
|---|---|---|
| The rule | PAUSE | "Supabase pauses Free Plan projects that show low activity over a 7-day period to save server resources." "A Free plan project is considered inactive if it does not receive sufficient user database activity over the past week." "Typically a few user requests to the database each day over the previous week is enough to keep the project from being paused." |
| Warning | PAUSE | "Supabase sends two emails to the project owner regarding project pausing: 1. A warning email roughly one week before the pause takes effect. 2. A confirmation email once the project has been paused." |
| Resuming | PAUSE | "You can restore a paused project for up to 1 year after it was paused: 1. Open the Supabase Dashboard 2. Select the organization, followed by the paused project 3. Click **Resume project** and confirm". "The project will return to its previous state, including data and configurations." |
| Size limit on resuming on Free | PAUSEPRO | "On the Free Plan, you can resume a paused project only if its database is 1 GB or smaller." |
| Paid plans are never paused | PAUSE; PRICE | PAUSE: "Paid projects cannot be paused and are not subject to pausing for inactivity." PRICE: "Free projects are paused after 1 week of inactivity." "Limit of 2 active projects." Table: "Pausing \| After 1 week of inactivity \| Never \| Never \| Never". |

### 2.2 Backups

| Fact | Source | Quoted words |
|---|---|---|
| Free: no automatic backups | BACKUPS; PRICE | BACKUPS: "We automatically back up all Pro, Team, and Enterprise Plan projects on a daily basis." "We recommend that free tier plan projects regularly export their data using the Supabase CLI `db dump` command and maintain off-site backups." PRICE: "Automatic backups \| Not included in \| free". |
| Pro: daily, 7 days | BACKUPS; PRICE | BACKUPS: "Pro Plan projects can access the last 7 days of daily backups. Team Plan projects can access the last 14 days of daily backups, while Enterprise Plan projects can access up to 30 days of daily backups." PRICE (Pro): "Daily backups stored for 7 days". |
| **Storage files are not in backups** | BACKUPS | "Database backups do not include objects you store via the Storage API, as the database only includes metadata about these objects. Restoring an old backup does not restore objects you deleted after that backup." |
| Deleting a project deletes its backups | BACKUPS | "When you delete a project, we permanently remove all associated data, including any backups stored in S3. This action is irreversible". |
| Custom role passwords | BACKUPS | "daily backups do not store passwords for custom roles … If you restore from a daily backup and use custom roles, you will need to reset their passwords after the restoration completes." |
| How a restore is done | BACKUPS | "You can access daily backups in the **Database** > **Backups** section of the Dashboard and restore a project to any of the backups." "The project is inaccessible during this process, so plan for downtime beforehand. Downtime depends on the size of the database". Management API: `POST …/database/backups/restore-pitr`; backups listed at `GET …/database/backups`. "If your project uses subscriptions or replication slots, you need to drop them before the restoration and re-create them afterwards." |
| Point-in-time recovery | BACKUPS | "Pro, Team and Enterprise Plan projects can enable PITR as an add-on." "in the worst case scenario, PITR achieves a Recovery Point Objective (RPO) of two minutes." "If you enable PITR, we will no longer take Daily Backups." "Restoring to an earlier point in time replaces the current database state." |
| PITR price | BACKUPS; PITRUSE | "7 \| $0.137 \| ~$100"; "14 \| $0.274 \| ~$200"; "28 \| $0.55 \| ~$400" (retention days, hourly, monthly). PITRUSE: "Point-In-Time Recovery add-on is **not** covered by the Spend Cap." "If PITR is active for part of an hour, you are still charged for the full hour." |

### 2.3 The built-in email sender (sign-up and password emails)

| Fact | Source | Quoted words |
|---|---|---|
| **Only to the project's team** | SMTP | "**Send messages only to pre-authorized addresses.** Unless you configure a custom SMTP server for your project, Supabase Auth will refuse to deliver messages to addresses that are not part of the project's team." "All other addresses will fail with the error message *Email address not authorized.*" |
| Hourly limit before custom SMTP | SMTP; RATE | SMTP: "the number of messages your project can send is limited and can change without notice. Currently this value is set to 2 messages per hour." RATE: "Emails sent by Supabase Auth \| All email-sending Auth endpoints \| Project \| Custom SMTP or Send Email hook \| 2 emails per hour with the built-in email provider. You can configure this limit when you use custom SMTP or the Send Email hook." |
| Not for production | SMTP | "This server imposes a few important restrictions and is not meant for production use." "No SLA guarantee on message delivery or uptime for the default SMTP service." "We urge all customers to set up custom SMTP server for all other use cases." |
| When custom SMTP is needed | SMTP | "If you're using Supabase Auth with the following configuration: Email and password accounts; Passwordless accounts using one-time passwords or links sent over email (OTP, magic link, invites); … Social sign-in with email confirmation. You will need to set up a custom SMTP server to handle the delivery of messages to your users." |
| What custom SMTP requires | SMTP | "Supabase Auth works with any email sending service that supports the SMTP protocol. … These include: the SMTP server host, port, user and password. You will also need to choose a default From address". |
| What it changes, and the limit after | SMTP | "Once you save these settings, your project's Auth server will send messages to all addresses. To protect the reputation of your newly set up service a low rate-limit of 30 messages per hour is imposed. To adjust this to an acceptable value for your use case head to the Rate Limits configuration page." |
| Custom SMTP on Free | PRICE | "Custom SMTP server \| Included in \| free". |
| Other Auth limits | RATE | "Password reset request \| `/auth/v1/recover` \| User \| Yes \| Defaults to a 60 seconds window before a new request is allowed for the same user." "Sign-ups and sign-ins … Defaults to 30 requests per 5 minutes, with bursts up to 30 requests." |

### 2.4 Storage file size limit

| Fact | Source | Quoted words |
|---|---|---|
| Per plan | FILES; PRICE | FILES: "For Free projects, the limit can't exceed 50 MB. On the Pro Plan and up, you can set this value to up to 500 GB." "Free \| 50 MB"; "Pro \| 500 GB"; "Team \| 500 GB"; "Enterprise \| Custom". PRICE: "Max file upload size \| 50 MB \| 500 GB \| 500 GB \| Custom". |
| How it is raised | FILES | "You can set the maximum file size across all your buckets by setting the *Global file size limit* value in your Storage Settings." "you can specify the maximum file size on a per bucket level but it can't be higher than this global limit." "If you need more than 500 GB, contact us." |

### 2.5 Pooler connection limits by compute size

| Fact | Source | Quoted words |
|---|---|---|
| Table | COMPUTE | Columns "Compute instance \| Max Replication Slots \| Max WAL Senders \| Database Max Connections \| Connection Pooler Max Clients \| Default Pool Size": "Nano (Free Plan) \| 5 \| 5 \| 60 \| 200 \| 15"; "Micro \| 5 \| 5 \| 60 \| 200 \| 15"; "Small \| 5 \| 5 \| 90 \| 400 \| 15"; "Medium \| 5 \| 5 \| 120 \| 600 \| 15"; "Large \| 8 \| 8 \| 160 \| 800 \| 20"; "XL \| 24 \| 24 \| 240 \| 1,000 \| 20". |
| Compute prices | COMPUTE | "Micro \| $0.01344 \| ~$10 \| Shared \| 1 GB \| 10 GB"; "Small \| $0.0206 \| ~$15 \| Shared \| 2 GB \| 50 GB"; "Medium \| $0.0822 \| ~$60 \| Shared \| 4 GB \| 100 GB" (hourly, monthly, CPU, memory, recommended maximum database size). "You cannot launch Nano instances on paid plans". |

### 2.6 Pro: price and what is included

| Fact | Source | Quoted words |
|---|---|---|
| Price and inclusions | PRICE | "From $ 25 / month"; "First project included. Additional from $10/mo." "100,000 monthly active users then $0.00325 per MAU"; "8 GB disk size per project then $0.125 per GB"; "250 GB egress then $0.09 per GB"; "250 GB cached egress then $0.03 per GB"; "100 GB file storage then $0.0213 per GB"; "Email support"; "Daily backups stored for 7 days"; "7-day log retention". "Paid plans include $10/mo in compute credits, enough to cover one Micro instance." |
| Spend cap | PRICE | "The Pro Plan has a spend cap enabled by default to keep costs under control. If you want to scale beyond the plan's included quota, simply switch off the spend cap to pay for additional resources." |
| Free plan for comparison | PRICE | "50,000 monthly active users"; "500 MB database size"; "5 GB egress"; "1 GB file storage"; "Log retention (API & Database) \| 1 day". |

### 2.7 Account linking: the same email by email-password and by Google

| Fact | Source | Quoted words |
|---|---|---|
| Automatic linking by email | IDENT | "Supabase Auth automatically links identities with the same email address to a single user." "When a new user signs in with OAuth, Auth looks for an existing user with the same email address. If it finds one, it links the new identity to that user." |
| The condition: unconfirmed identities are removed | IDENT | "For automatic linking to find the right user, Auth needs every user's email to be unique. Linking an identity to a user with an unverified email address could lead to pre-account takeover attacks. To prevent this, when Auth can link a new identity to an existing user, it removes any other unconfirmed identities linked to that user." |
| Same rule, older wording (search tool) | LINK, via `search_docs` | "It would also be an insecure practice to automatically link an identity to a user with an unverified email address since that could lead to pre-account takeover attacks. To prevent this from happening, when a new identity can be linked to an existing user, Supabase Auth will remove any other unconfirmed identities linked to an existing user." |
| Manual linking | LINK | "Supabase Auth allows a user to initiate identity linking with a different email address when they are signed in." (`linkIdentity()`, "Manual linking (beta)"). |
| Limits | IDENT | "Users who signed up with SAML SSO aren't considered for identity linking, automatic or manual". "To unlink an identity, the user must be signed in and have at least two linked identities." |
| Order matters? (Google first, then an email-password sign-up with the same address) | — | Not stated. The pages describe the OAuth sign-in case only ("When a new user signs in with OAuth"). Whether Google's own verified-email claim is required is also not stated. |

### 2.8 CA certificate for database connections

| Fact | Source | Quoted words |
|---|---|---|
| Where to get it | CONNECT | "To verify as well as encrypt, download your server root certificate from Database settings in the Supabase Dashboard and point your driver at it. Downloading the certificate on its own changes nothing: the driver has to be told to use it, with `sslmode=verify-full` and `sslrootcert` on a connection string, or the equivalent option in your library." |
| `require` does not verify | CONNECT | "`require` encrypts the connection but doesn't verify the server, so it doesn't stop a man-in-the-middle attack." |
| Used against the pooler | PSQL | "Download your SSL certificate from Database Settings to `/path/to/prod-supabase.cer`." "copy the URL from the `Session pooler` section": `psql "sslmode=verify-full sslrootcert=/path/to/prod-supabase.cer host=[CLOUD_PROVIDER]-0-[REGION].pooler.supabase.com …"`. (Supabase's own example verifies the shared pooler's host with that certificate; no page states it in words. Transaction mode on port 6543: not shown.) |
| Enforcing SSL covers the poolers | SSLENF | "Disabling SSL enforcement only applies to connections to Postgres, the shared pooler (Supavisor), and the dedicated pooler (PgBouncer)". "For the shared pooler, this setting governs both legs of the connection: client to pooler, and pooler to Postgres." |
| Downloading the certificate by API | — | Not found on the pages read (dashboard only). |

### 2.9 Email confirmation at sign-up (added at the owner's request)

Sources: `PASSWORDS` = [Password-based Auth](https://supabase.com/docs/guides/auth/passwords);
`GENCONF` = [General configuration](https://supabase.com/docs/guides/auth/general-configuration);
`USERS` = [Users](https://supabase.com/docs/guides/auth/users);
`SIGNUP` = [`signUp` in the JavaScript reference](https://supabase.com/docs/reference/javascript/auth-signup)
(read in its Markdown copy, [llms/js.txt](https://supabase.com/llms/js.txt));
`ERRCODES` = [Auth error codes](https://supabase.com/docs/guides/auth/debugging/error-codes).

| Fact | Source | Quoted words |
|---|---|---|
| How "Confirm email" works | GENCONF | "**Confirm Email**: Users will need to confirm their email address before signing in for the first time." "Having **Confirm Email** disabled assumes that the user's email does not need to be verified in order to sign in and implicitly confirms the user's email in the database." |
| On by default on hosted projects | PASSWORDS | "You can configure whether users need to verify their email to sign in. On hosted Supabase projects, this is true by default. On self-hosted projects or in local development, this is false by default." "Change this setting on the Auth Providers page". |
| **No session at sign-up while unconfirmed** | SIGNUP | "By default, the user needs to verify their email address before logging in." "If **Confirm email** is enabled, a `user` is returned but `session` is null." "If **Confirm email** is disabled, both a `user` and a `session` are returned." |
| An unconfirmed user cannot sign in | USERS; ERRCODES | USERS: "By default, a user with an unverified email or phone number will not be able to sign in." ERRCODES: "`email_not_confirmed` \| Signing in is not allowed for this user as the email address is not confirmed." |
| Sign-up again for an existing confirmed user | SIGNUP | "When both **Confirm email** and **Confirm phone** (even when phone provider is disabled) are enabled in your project, an obfuscated/fake user object is returned." "When either … is disabled, the error message, `User already registered` is returned." |
| **The field the server reads** | USERS | "`email_confirmed_at` \| `string` \| The timestamp that the user's email was confirmed. If null, it means that the user's email is not confirmed." "`confirmed_at` \| `string` \| The timestamp that either the user's email or phone was confirmed. If null, it means that the user does not have a confirmed email address and phone number." |
| After the link is clicked | SIGNUP; PASSWORDS | SIGNUP: "When the user confirms their email address, they are redirected to the `SITE_URL` by default." PASSWORDS (server-side, PKCE): the confirmation email links to "`{{ .SiteURL }}/auth/confirm?token_hash={{ .TokenHash }}&type=email&next={{ .RedirectTo }}`" and the endpoint calls `supabase.auth.verifyOtp({ token_hash, type })`. "the PKCE flow requires an intermediate token exchange step before you can get the access token." |
| Link lifetime | USERS | "Email OTP Expiration …, which defaults to 1 hour. This is the same value used for email OTPs, magic links, and other email confirmation links." |
| The default sender is not for production | SMTP (2.3) | "Supabase provides an SMTP server for all projects. This server imposes a few important restrictions and is not meant for production use." "Unless you configure a custom SMTP server for your project, Supabase Auth will refuse to deliver messages to addresses that are not part of the project's team." |
| **Steps to connect a custom SMTP service** | SMTP (2.3) | "First you will need to choose a service, create an account (if you already do not have one) and obtain the SMTP server settings and credentials for your account. These include: the SMTP server host, port, user and password. You will also need to choose a default From address, usually something like `no-reply@example.com`." Services named: "Resend", "AWS SES", "Postmark", "Twilio SendGrid", "ZeptoMail", "Brevo". "Once you've set up your account with an email sending service, head to the Authentication settings page to enable and configure custom SMTP." Or by Management API: `PATCH https://api.supabase.com/v1/projects/$PROJECT_REF/config/auth` with `smtp_admin_email`, `smtp_host`, `smtp_port`, `smtp_user`, `smtp_pass`, `smtp_sender_name`. Then "a low rate-limit of 30 messages per hour is imposed. To adjust this … head to the Rate Limits configuration page." |

---
## 3. Plan changes and credits at ElevenLabs

The owner's instruction: where ElevenLabs has a rule, copy it. Help-centre articles were read as
their Markdown copies (`…/article.md`), found through
[help-center/llms.txt](https://elevenlabs.io/docs/help-center/llms.txt) and its section indexes;
API reference pages likewise (`…/page.md`); the
[Terms of Use](https://elevenlabs.io/terms-of-use) and [pricing page](https://elevenlabs.io/pricing)
as HTML, stripped. Short names (all under `https://elevenlabs.io/docs/help-center/account/`
unless a full URL is given):
`UPDOWN` = [What happens to my credits when I upgrade or downgrade my subscription?](https://elevenlabs.io/docs/help-center/account/general/what-happens-to-my-credits-when-i-upgrade-or-downgrade-my-subscription),
`MONTHEND` = [What happens to my subscription and quota at the end of the month?](https://elevenlabs.io/docs/help-center/account/general/what-happens-to-my-subscription-and-quota-at-the-end-of-the-month),
`ROLL` = [How does credit rollover work?](https://elevenlabs.io/docs/help-center/account/general/how-does-credit-rollover-work),
`ANNUAL` = [Can I upgrade my annual subscription?](https://elevenlabs.io/docs/help-center/account/payment-billing/can-i-upgrade-my-annual-subscription),
`RESET` = [When do my credits reset?](https://elevenlabs.io/docs/help-center/account/general/when-do-my-credits-reset),
`DOWN` = [How can I downgrade my subscription?](https://elevenlabs.io/docs/help-center/account/cancellation-refunds/how-can-i-downgrade-my-subscription),
`CANCEL` = [How do I cancel my subscription?](https://elevenlabs.io/docs/help-center/account/cancellation-refunds/how-do-i-cancel-my-subscription),
`LATECANCEL` = [Why am I getting a payment attempt after cancelling my subscription?](https://elevenlabs.io/docs/help-center/account/cancellation-refunds/why-am-i-getting-a-payment-attempt-after-cancelling-my-subscription),
`PAUSESUB` = [Can I pause my subscription?](https://elevenlabs.io/docs/help-center/account/payment-billing/can-i-pause-my-subscription),
`PAYFAIL` = [Why is my payment failing?](https://elevenlabs.io/docs/help-center/account/payment-billing/why-is-my-payment-failing),
`REFUND` = [What is your refund policy?](https://elevenlabs.io/docs/help-center/account/cancellation-refunds/what-is-your-refund-policy),
`REFUNDHOW` = [How can I request a refund?](https://elevenlabs.io/docs/help-center/account/cancellation-refunds/how-can-i-request-a-refund),
`ACCOUNTS` = [Can users have more than one account?](https://elevenlabs.io/docs/help-center/account/general/can-users-have-more-than-one-account),
`PAYGPLAN` = [What happens to my PAYG credits if I change subscription plans?](https://elevenlabs.io/docs/help-center/account/general/what-happens-to-my-payg-credits-if-i-change-subscription-plans),
`PAYG` = [Pay As You Go](https://elevenlabs.io/docs/overview/administration/pay-as-you-go) (quoted in elevenlabs-credits.md, 2026-12-04; not re-read),
`TERMS` = [Terms of Use](https://elevenlabs.io/terms-of-use) §6,
`PRICE` = [elevenlabs.io/pricing](https://elevenlabs.io/pricing) (FAQ),
`APIINTRO` = [API Introduction](https://elevenlabs.io/docs/api-reference/introduction),
`HIST` = [Get history item](https://elevenlabs.io/docs/api-reference/history/get) and [Get generated items](https://elevenlabs.io/docs/api-reference/history/list),
`REQLOG` = [List API requests](https://elevenlabs.io/docs/api-reference/analytics/workspace/requests),
`SUB` = [Get user subscription](https://elevenlabs.io/docs/api-reference/user/subscription/get),
`TTS` = [Create speech](https://elevenlabs.io/docs/api-reference/text-to-speech/convert).

### 3.1 Upgrade in the middle of a billing cycle

| Fact | Source | Quoted words |
|---|---|---|
| **The rule (monthly)** | UPDOWN | "If you upgrade your subscription in the middle of an ongoing subscription cycle, you will pay the fee for your new subscription plan, and begin a new billing cycle. Any unused credits from your previous plan will be added to your new credit quota." |
| Same, second article | MONTHEND | "If you upgrade your subscription in the middle of an ongoing cycle, any remaining unused credits will be added to your new credit quota, and your billing cycle will reset." |
| Same, pricing page | PRICE | "Moving to a higher plan restarts your billing cycle straight away, and any credits you haven't used carry over into the new allowance." |
| Charge: the full new fee or a difference | UPDOWN | The monthly article says "you will pay the fee for your new subscription plan"; no proration, credit for unused time, or difference is mentioned for monthly plans. |
| Annual: prorated | ANNUAL | "You will receive a prorated discount on your new plan. This discount is based on the unused months of your current plan, minus the two free months included in the annual subscription price." "You will be charged the full cost of your new annual plan, which also includes two free months, minus the prorated discount from your previous plan." "Your new annual subscription will begin immediately, resetting your billing cycle." "you can't upgrade from an annual subscription to a monthly subscription." |
| Monthly to annual | ROLL | "If you upgrade to an annual plan while you have an active monthly subscription, this will start a new annual billing cycle. All unused credits from your previous character quota will be added to the first month's quota of your new annual plan." |
| Credits already used | — | Not stated beyond the above: only unused credits are carried over. |
| Cycle date | RESET | "Your subscription renews on the same day each month at around the time you originally signed up." With an upgrade the cycle "will reset" (MONTHEND). |
| Credits reset only after payment | RESET | "Your credits reset after we successfully process the payment for your subscription." |
| PAYG balance on a plan change | PAYGPLAN | "If you upgrade your subscription, this will also result in your remaining dollar amount being converted, but in this case you may see your credit balance increase." |

### 3.2 Downgrade and cancel (confirming elevenlabs-credits.md, still current)

| Fact | Source | Quoted words |
|---|---|---|
| Downgrade | DOWN | "When you downgrade your subscription, this won't take effect until the end of your current billing cycle. At this point, your account will be downgraded to the selected plan, and you will lose any unused credits on your account." "At any time before the end of your billing cycle, you can click **Cancel downgrade** to remain on your current subscription." |
| Cancel | CANCEL | "When you cancel your subscription, this won't take effect until the end of your current billing cycle. At this point, your account will be transferred onto our free plan, and you will lose any unused credits on your account." "you can click **Resume subscription** to cancel the cancellation request." |
| Both, in one sentence | UPDOWN | "If you downgrade or cancel your plan, this will not take effect until the end of your current subscription cycle, and you will lose any unused credits on your account when this happens." |
| PAYG credits are separate | ROLL | "This does not affect PAYG credits, which are handled separately." |
| A cancel that comes after the cycle ended | LATECANCEL | "if you cancel the subscription after the current cycle ends, even if the new invoice hasn't been paid yet, the new cycle has already begun. In this case, the system will not cancel the subscription until the end of the new cycle." |
| No pause | PAUSESUB | "It's not possible to pause your paid subscription". |
| No refund on cancelling | TERMS | "You may cancel a Recurring Subscription at any time, but if you cancel your Recurring Subscription before the end of the current subscription period, we will not refund any subscription fees already paid to us." |

### 3.3 A failed renewal payment

| Fact | Source | Quoted words |
|---|---|---|
| What ElevenLabs may do | TERMS | "In the event that ElevenLabs is unable to charge your payment method(s) as authorized by you when you enrolled in a Recurring Subscription, ElevenLabs may in its sole discretion (i) suspend your access to the Services until payment is received or (ii) seek to update your payment method information through third-party sources (i.e., your bank or a payment processor) to continue charging your payment method as authorized by you." |
| Credits wait for the payment | RESET | "Your credits reset after we successfully process the payment for your subscription." |
| Why payments fail | PAYFAIL | "The payment was not verified on the card holder's side." "The user's bank may decline the payment." "The user had insufficient funds in their account." |
| A visible state | SUB | `status`: "Allowed values: `trialing`, `active`, `incomplete`, `past_due`, `free`, `free_disabled`". |
| Grace period, what the account can do meanwhile, when it drops to Free | — | **Not found.** No help article or term gives a number of days, retries, or the point at which an unpaid account becomes Free. |

### 3.4 Order of spending

| Fact | Source | Quoted words |
|---|---|---|
| Subscription credits first, then PAYG (confirmed in elevenlabs-credits.md 2026-12-04; not re-read today) | PAYG | "If you have both a subscription plan and a PAYG balance, your subscription plan's included credits are consumed first. Once your subscription credits are exhausted, usage is then drawn from your PAYG balance." |
| Terms on prepaid credits | TERMS | "Prepaid Credits are issued upon successful payment." "all Prepaid Credits expire twelve (12) months after the date of purchase or issuance". |

### 3.5 Refunds, and what happens to the credits

| Fact | Source | Quoted words |
|---|---|---|
| **The policy** | REFUND; REFUNDHOW | "You are eligible for a refund if a request is filed within 14 days of payment and no credit quota was used in the period for which you are seeking the refund." REFUNDHOW: "please contact Support by emailing support@elevenlabs.io … Please email directly from your ElevenLabs account email address, and state the reasons for your refund." |
| Refused if credits were used | REFUND | The condition is "no credit quota was used in the period for which you are seeking the refund"; no partial refund for partly used credit is described. |
| What happens to the credits of a refunded payment | — | **Not stated.** No page says whether the credits are removed when the refund is granted. (Under the policy a refund is only given when none of that period's quota was used.) |
| Prepaid credits | TERMS | "Except where required by applicable law, Prepaid Credits purchases are non-refundable, and no refunds or credits will be provided for unused, partially used, expired, or forfeited Prepaid Credits." |
| Terms, general | TERMS | "(e) Refunds and Exchanges. All sales are final. We may offer refunds at our sole discretion." |
| **Conflict** | REFUND; TERMS | The help centre states a 14-day, no-usage refund rule; the Terms say "All sales are final" with refunds "at our sole discretion". |

### 3.6 One subscription per account; duplicate charges

| Fact | Source | Quoted words |
|---|---|---|
| A paid account changes plan, it does not add one | DOWN; CANCEL | Plan changes are made in "the **Modify Plan** section" of the Subscription page, by "**Downgrade**" or "**Cancel Plan**". (No article describes what an account that already has a plan sees if it tries to subscribe again.) |
| Accounts and workspaces | ACCOUNTS | "You can link multiple workspaces to the same account. There is a maximum of one free workspace per account. There is no limit on the number of paid workspaces you can be a member of." "If you need separate accounts instead … Each account must be associated with a different email address". "we only allow one free account per user and IP." |
| "One subscription per account" stated | — | Not found in those words. |
| A duplicate or accidental double charge, and its refund | — | **Not found.** No help article mentions a double or duplicate charge. The only charge-after-cancel case is LATECANCEL above. |

### 3.7 Failed or cut-off requests, and reading a request's cost back

| Fact | Source | Quoted words |
|---|---|---|
| Request log in the dashboard | [How can I see information about API requests for my account?](https://elevenlabs.io/docs/help-center/technical/how-can-i-see-information-about-api-requests-for-my-account) | Metrics include "Total requests", "Success rate", "Average latency". "To search and inspect individual API requests, open the **Request Log** tab." |
| Whether a failed or interrupted API request is billed | — | **Still not found** (as in elevenlabs-credits.md). [How much does it cost to use the API?](https://elevenlabs.io/docs/help-center/technical/how-much-does-it-cost-to-use-the-api) says only: "If you send a request to one of our API endpoints using your API key, it will deduct credits from your account." Error `quota_exceeded`: "You have insufficient quota to complete the request." |
| The cost of a request, in the response | APIINTRO | "## Tracking generation costs" — "Access response headers to retrieve generation metadata including character costs." Code: `char_cost = response.headers.get("character-cost")`; "# Optionally store these for debugging" `request_id = response.headers.get("request-id")`, `trace_id = response.headers.get("x-trace-id")`. The header is not described in the endpoint reference pages or in the published OpenAPI files (searched: no `character-cost`). |
| Per request afterwards: history | HIST | Each history item has "`request_id` (string, optional, nullable) — The ID of the request.", "`character_count_change_from` (integer, required)", "`character_count_change_to` (integer, required)", "`date_unix`", "`source`". List: "Returns a list of your generated audio (e.g. text to speech, speech to speech, Studio, dubbing). Music and SFX generations are not included". |
| History can be off | TTS | "`enable_logging` … When enable_logging is set to false zero retention mode will be used for the request. This will mean history features are unavailable for this request". "Zero retention mode may only be used by enterprise customers." |
| Per request afterwards: request log | REQLOG | `POST /v1/workspace/analytics/requests`: "Returns a list of API requests. Supports filtering by time range, column filters, and search terms." Column units include "`credits`". Which columns exist (status, cost): not listed on the page. |
| Account total | SUB | "`character_count` (integer, required) — The number of characters used by the user." "`next_character_count_reset_unix`". |
| Whether a failed request leaves a history item, or a zero `character-cost` | — | Not stated. |

---
## 4. Video file size for social platforms

Pages were downloaded raw and stripped of tags; Meta's page carries its text inside a script, and
the quotes were cut from that raw text. `docs/evidence/platform-upload-limits.md` (2026-12-04)
quoted several of these pages through a summarising tool; the rows below are verbatim from today's
raw copies and replace those extracts where they overlap.

### 4.1 Each platform's own published specification

| Platform | Fact | Source | Quoted words |
|---|---|---|---|
| TikTok (Content Posting API) | Format, codec | [Media Transfer Guide](https://developers.tiktok.com/doc/content-posting-api-media-transfer-guide) ("Last updated November 26, 2026") | "Supported media formats" "MP4 (recommended)", "WebM", "MOV"; "Supported codecs" "H.264 (recommended)", "H.265", "VP8", "VP9". |
| | Frame rate, size | same | "Framerate restrictions" "Minimum of 23 FPS", "Maximum of 60 FPS"; "Picture size restrictions" "Minimum of 360 pixels for both height and width", "Maximum of 4096 pixels for both height and width". |
| | Length | same | "All TikTok creators can post 3-minute videos, while some have access to post 5-minute or 10-minute videos. The longest video a developer can send via the initialize Upload Video endpoint is 10 minutes." |
| | File size | same | "Size restrictions" "Maximum of 4GB". Chunks: "Each chunk must be at least 5 MB but no greater than 64 MB, except for the final chunk, which can be greater than … (up to 128 MB)". "Videos with a total size greater than 64 MB must be uploaded in multiple chunks." |
| | Pull from URL | same | "TikTok server's ingress bandwidth for file downloads can reach 100 Mbps." |
| | Bitrate, recommended resolution | — | Not stated on the developer page. TikTok's help centre could not be read (below). |
| YouTube | Container, codecs | [Recommended upload encoding settings](https://support.google.com/youtube/answer/1722171) | "Container: MP4", "No Edit Lists (or the video might not get processed correctly)", "moov atom at the front of the file (Fast Start)", "Audio codec: AAC-LC or Opus or Eclipsa Audio", "Sample rate: 48kHz", "Video codec: H.264", "Progressive scan (no interlacing)", "High Profile", "2 consecutive B frames", "Closed GOP. GOP of half the frame rate.", "CABAC", "Chroma subsampling: 4:2:0". (The page's first lines also say: "These features are only available to partners who use YouTube Studio Content Manager.") |
| | Bitrate | same | "Variable bitrate. No bitrate limit is required, though we offer recommended bit rates below for reference". SDR, "1080p" row: "8 Mbps" at "Standard Frame Rate (24, 25, 30)", "12 Mbps" at "High Frame Rate (48, 50, 60)". Audio: "Stereo \| 384 kbps" ("Mono \| 128 kbps"). |
| | Frame rate | same | "Content should be encoded and uploaded in the same frame rate it was recorded. Common frame rates include: 24, 25, 30, 48, 50, 60 frames per second (other frame rates are also acceptable)." |
| | Vertical | same | "When uploading other aspect ratios such as vertical or square, the player automatically adapts itself to the size of the video." |
| YouTube Shorts | Length, resolution | [Get started creating YouTube Shorts](https://support.google.com/youtube/answer/10059070) | "short-form videos that are up to 3 minutes long". "You can upload Short videos with a maximum resolution of 1080p." |
| | File size | [Upload videos longer than 15 minutes](https://support.google.com/youtube/answer/71673) | "The maximum file size you can upload is 256 GB or 12 hours, whichever is less." |
| Instagram Reels (Graph API) | Container, codecs | [IG User Media reference](https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-user/media) | "Container: MOV or MP4 (MPEG-4 Part 14), no edit lists, moov atom at the front of the file." "Audio codec: AAC, 48khz sample rate maximum, 1 or 2 channels (mono or stereo)." "Video codec: HEVC or H264, progressive scan, closed GOP, 4:2:0 chroma subsampling." |
| | Frame rate, picture size | same | "Frame rate: 23-60 FPS." "Maximum columns (horizontal pixels): 1920". "Required aspect ratio is between 0.01:1 and 10:1 but we recommend 9:16 to avoid cropping or blank space." |
| | Bitrate, length, size | same | "Video bitrate: VBR, 25Mbps maximum"; "Audio bitrate: 128kbps"; "Duration: 15 mins maximum, 3 seconds minimum"; "File size: 300MB maximum". |

### 4.2 FFmpeg: a maximum bitrate on libx264 while keeping constant quality

Source: [FFmpeg Codecs Documentation](https://ffmpeg.org/ffmpeg-codecs.html) (raw, stripped). The
FFmpeg wiki's H.264 guide ([trac.ffmpeg.org/wiki/Encode/H.264](https://trac.ffmpeg.org/wiki/Encode/H.264)),
which has a section on constrained encoding, could not be read (below).

| Fact | Section | Quoted words |
|---|---|---|
| Constant quality | 9.20 libx264, options | "crf ( crf ) Set the quality for constant quality mode." |
| A cap works inside CRF mode | same | "crf_max ( crf-max ) In CRF mode, prevents VBV from lowering quality beyond this point." |
| The maximum rate | Codec Options (global) | "maxrate integer (encoding,audio,video) Set max bitrate tolerance (in bits/s). Requires bufsize to be set." |
| The buffer | same | "bufsize integer (encoding,audio,video) Set ratecontrol buffer size (in bits)." |
| Global options reach libx264 | 9.20 libx264 | "Many libx264 encoder options are mapped to FFmpeg global codec options, while unique encoder options are provided through private options. Additionally the x264opts and x264-params private options allows one to pass a list of key=value tuples as accepted by the libx264 x264_param_parse function." Example given: "…:vbv-maxrate=768:vbv-bufsize=2000:…". |
| Units | same | "Note that FFmpeg's b option is expressed in bits/s, while x264's bitrate is in kilobits/s." |
| HRD signalling | same | "nal-hrd ( nal-hrd ) Set signal HRD information (requires vbv-bufsize to be set)." |

So, from these quotes: `-c:v libx264 -crf <q> -maxrate <bits/s> -bufsize <bits>` (or the same via
`-x264-params vbv-maxrate=…:vbv-bufsize=…` in kilobits) keeps CRF and adds a VBV ceiling
(**inference** from the option texts; the page does not show that exact command, and the name of
the global-to-x264 mapping for `maxrate` is not printed in the libx264 section).

### 4.3 File size of a 1080 × 1920 video (our arithmetic)

Size = (video Mbps + 0.128 Mbps audio) × seconds ÷ 8, in decimal megabytes; MiB in brackets.
Container overhead is ignored. With a `maxrate` cap and CRF, the average rate is at or below the
cap, so these are about the most a capped file would weigh (inference).

| Video bitrate | 30 s | 60 s | Supabase Free (50 MB per file, §2.4) | Supabase Pro (500 GB) | Instagram Reels (300 MB) |
|---|---|---|---|---|---|
| 4 Mbps | 15.5 MB (14.8 MiB) | 31.0 MB (29.5 MiB) | Both fit | Fit | Fit |
| 6 Mbps | 23.0 MB (21.9 MiB) | 46.0 MB (43.8 MiB) | Both fit | Fit | Fit |
| 8 Mbps | 30.5 MB (29.1 MiB) | 61.0 MB (58.1 MiB) | **60 s does not fit** | Fit | Fit |
| 12 Mbps | 45.5 MB (43.4 MiB) | 91.0 MB (86.7 MiB) | **60 s does not fit** | Fit | Fit |

Whether Supabase's "50 MB" means 50 × 10⁶ or 50 × 2²⁰ bytes is not stated; no row in the table
changes either way. YouTube's 8 Mbps (1080p, 24–30 fps) recommendation is the 8 Mbps row;
Instagram's ceiling is "25Mbps maximum".

---

## Not found (on the pages read)

- **Modal:** a maximum lifetime for a warm Function or Server container ("the container's max
  runtime" is mentioned, never given); an always-on product for a process with no HTTP port;
  whether the 150-second Web Function request limit applies to a streamed response or to Servers;
  whether Outbound Policies govern a Sandbox's traffic to Modal's own `*.modal.run` addresses;
  any statement on preemption of Servers specifically (they take `nonpreemptible`).
- **Fly.io:** a maximum run time (none is stated); whether a Machine is preempted; a static
  outbound IP (not checked).
- **Railway:** the maximum `RAILWAY_DEPLOYMENT_DRAINING_SECONDS`; host-failure behaviour; whether
  compute is metered per second or per minute (the pages disagree).
- **Supabase:** what happens when Google signs in first and an email-password sign-up with the
  same address follows; whether Google's own verified-email claim is required for automatic
  linking; downloading the CA certificate by API; whether the transaction-mode pooler (port 6543)
  presents a certificate that chains to it (only the session pooler is shown).
- **ElevenLabs:** whether a monthly upgrade charges the full new fee or a prorated difference
  (the article says "the fee for your new subscription plan"); the grace period, retries and the
  point an unpaid renewal drops to Free; what happens to the credits of a refunded payment;
  "one subscription per account" in those words; anything on duplicate or accidental double
  charges; whether a failed or cut-off API request is billed; whether a failed request leaves a
  history item or a `character-cost` of zero; the columns of the request-log API.
- **TikTok:** a recommended resolution or bitrate on the developer page.

## Could not be read

- **TikTok help centre** ([upload videos](https://support.tiktok.com/en/using-tiktok/creating-videos/upload-videos)):
  the page is built in the browser; both a raw download and WebFetch returned only the menu.
- **Instagram help centre** ([help.instagram.com](https://help.instagram.com/1038071743007909)):
  the raw download held no text.
- **FFmpeg wiki** ([trac.ffmpeg.org/wiki/Encode/H.264](https://trac.ffmpeg.org/wiki/Encode/H.264)):
  served a bot-protection challenge that requires JavaScript; not worked around.
- **ElevenLabs Pay As You Go page**: not re-read today; the spending-order quote in §3.4 is from
  `docs/evidence/elevenlabs-credits.md` (read 2026-12-04).
