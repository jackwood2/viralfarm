// What a second of a container costs on Modal, from what the container asks for and Modal's rates (REQ-TECH-80;
// DECISIONS-PENDING 88). Every rate is a SETTING with no default (no product value is written here): the values in
// docs/evidence/provider-costs.md section 3 are what Modal published on 2026-12-05, and the team sets them, and changes
// them when Modal does, without a code change. Tests use stated test values.
//
//   MODAL_CPU_USD_PER_CORE_SECOND          dollars per physical core per second, Modal's list rate. Evidence §3.1: "CPU |
//                                          $0.0000131 / core / sec | Physical core (2 vCPU equivalent)".
//   MODAL_MEMORY_USD_PER_GIB_SECOND        dollars per GiB of memory per second, list rate. Evidence §3.1: "Memory |
//                                          $0.00000222 / GiB / sec".
//   MODAL_GPU_USD_PER_SECOND               dollars per second per card, by Modal's card name: `T4:0.000150,L4:0.000206`.
//                                          Evidence §3.1: "Nvidia T4 | $0.000150 / sec", "Nvidia L4 | $0.000206", ...
//   MODAL_SANDBOX_CPU_MEMORY_MULTIPLIER    what CPU and memory cost in a Sandbox WITHOUT a card, as a multiple of the
//                                          list rates. Evidence §3.1: "Sandboxes are billed at non-preemptible rates of 3x
//                                          list price"; "CPU (non-preemptible) ... $0.00003942 / core / sec".
//
// A Sandbox WITH a card is priced at the list CPU and memory rates plus the card. Evidence §3.4 says this is "not stated
// outright; the pages point both ways"; it is what Modal billed on 2026-12-04 and 05 (docs/research/modal-probe-2026-12-04.md,
// docs/research/modal-function-probe-2026-12-05.md). If Modal's bill shows otherwise, tools/modal/costs.mjs shows the gap.
//
// What a container asks for is what it pays for: Modal bills "whichever is higher: the amount you request or the amount
// you actually use" (evidence §3.1), and lib/host/modal.ts requests exactly its limits (cpu = cpuLimit, memory =
// memoryLimit), so the request is the bound. No disk is requested (evidence §3.1: disk would be billed as memory).
//
// NOT in the price (measured, not charged; how they enter the price is the owner's open decision, REQ-TECH-80): network
// egress (the job containers have no network; the files our side copies out through Modal's exec stream are not stated
// by Modal to be metered as egress, evidence §3.1), the image's storage (no price found), and Supabase's storage and
// transfer (counted per creator in project_files and project_media_links, lib/projects).
//
// Arithmetic: exact, in integers. Rates are read as decimal strings into pico-dollars (10^-12 USD); a container's price
// per second is the fraction num/den pico-dollars; a span's cost is rounded UP to a whole micro-dollar, once.

export type Env = Record<string, string | undefined>;

export class PriceConfigError extends Error {
  constructor(message: string) { super(message); this.name = 'PriceConfigError'; }
}

export interface ModalRates {
  /** pico-dollars per physical core-second (list). */
  cpuPicos: bigint;
  /** pico-dollars per GiB-second (list). */
  memoryPicos: bigint;
  /** pico-dollars per card-second, by Modal's card name. */
  gpuPicos: Map<string, bigint>;
  /** The multiplier of CPU and memory for a Sandbox without a card, in millionths (3 -> 3,000,000). */
  noCardMultiplierMillionths: bigint;
}

/** A decimal string as an integer count of 10^-scale units; throws naming the setting. */
function decimal(name: string, raw: string, scale: number): bigint {
  const s = raw.trim();
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) throw new PriceConfigError(`${name} must be a plain decimal number (e.g. 0.0000131), not ${JSON.stringify(raw)}`);
  const frac = m[2] ?? '';
  if (frac.length > scale) throw new PriceConfigError(`${name} has more than ${scale} decimal places: ${JSON.stringify(raw)}`);
  return BigInt(m[1]) * 10n ** BigInt(scale) + BigInt((frac + '0'.repeat(scale)).slice(0, scale) || '0');
}

function required(env: Env, name: string): string {
  const v = env[name];
  if (v === undefined || v.trim() === '') throw new PriceConfigError(`${name} is not set: Modal's rate has no default (docs/evidence/provider-costs.md section 3; lib/host/price.ts)`);
  return v;
}

/** Modal's rates from the settings; throws naming the first one missing or malformed. */
export function modalRates(env: Env = process.env): ModalRates {
  const cpuPicos = decimal('MODAL_CPU_USD_PER_CORE_SECOND', required(env, 'MODAL_CPU_USD_PER_CORE_SECOND'), 12);
  const memoryPicos = decimal('MODAL_MEMORY_USD_PER_GIB_SECOND', required(env, 'MODAL_MEMORY_USD_PER_GIB_SECOND'), 12);
  const gpuPicos = new Map<string, bigint>();
  for (const part of required(env, 'MODAL_GPU_USD_PER_SECOND').split(',').map((x) => x.trim()).filter(Boolean)) {
    const m = /^([A-Za-z0-9][A-Za-z0-9-]{0,31}):(.+)$/.exec(part);
    if (!m) throw new PriceConfigError(`MODAL_GPU_USD_PER_SECOND is card:rate pairs separated by commas (T4:0.000150,L4:0.000206), not ${JSON.stringify(part)}`);
    gpuPicos.set(m[1].toUpperCase(), decimal(`MODAL_GPU_USD_PER_SECOND (${m[1]})`, m[2], 12));
  }
  if (!gpuPicos.size) throw new PriceConfigError('MODAL_GPU_USD_PER_SECOND names no card');
  const mult = decimal('MODAL_SANDBOX_CPU_MEMORY_MULTIPLIER', required(env, 'MODAL_SANDBOX_CPU_MEMORY_MULTIPLIER'), 6);
  if (mult < 1_000_000n) throw new PriceConfigError('MODAL_SANDBOX_CPU_MEMORY_MULTIPLIER must be at least 1');
  return { cpuPicos, memoryPicos, gpuPicos, noCardMultiplierMillionths: mult };
}

/** What a container asks for. `gpu`: Modal's card name (with an optional `:count`), or null for none. */
export interface Resources { cpus: number; memoryMb: number; gpu: string | null }

/** A price per second: num/den pico-dollars. */
export interface PricePerSecond { num: bigint; den: bigint }

const DEN = 1024n * 1000n * 1_000_000n;   // MiB -> GiB, millicores -> cores, the multiplier's millionths

/** A container's price per second on Modal: (cores x CPU + GiB x memory) x the multiplier (no card) + the card(s). */
export function modalPricePerSecond(r: Resources, rates: ModalRates): PricePerSecond {
  const milli = Math.round(r.cpus * 1000);
  if (!Number.isFinite(r.cpus) || milli <= 0 || Math.abs(r.cpus * 1000 - milli) > 1e-6) throw new PriceConfigError(`a container's cores must be a positive multiple of 0.001, not ${r.cpus}`);
  if (!Number.isSafeInteger(r.memoryMb) || r.memoryMb <= 0) throw new PriceConfigError(`a container's memory must be a positive whole number of MiB, not ${r.memoryMb}`);
  // cores x rate = milli x rate / 1000; GiB x rate = MiB x rate / 1024: both over 1,024,000
  const cpuMem = BigInt(milli) * rates.cpuPicos * 1024n + BigInt(r.memoryMb) * rates.memoryPicos * 1000n;
  let gpu = 0n;
  if (r.gpu) {
    const [name, count] = r.gpu.toUpperCase().split(':');
    const one = rates.gpuPicos.get(name);
    if (one === undefined) throw new PriceConfigError(`MODAL_GPU_USD_PER_SECOND has no rate for the card ${name}`);
    gpu = one * BigInt(count ? Number(count) : 1);
  }
  const mult = r.gpu ? 1_000_000n : rates.noCardMultiplierMillionths;
  return { num: cpuMem * mult + gpu * DEN, den: DEN };
}

/** The cost of `seconds` at `price`, in micro-dollars, rounded up. */
export function costUsdMicros(price: PricePerSecond, seconds: number): number {
  if (!(Number.isFinite(seconds) && seconds >= 0)) throw new PriceConfigError(`seconds must be 0 or more, not ${seconds}`);
  // seconds to the millisecond, exactly
  const ms = BigInt(Math.round(seconds * 1000));
  const d = price.den * 1_000_000n * 1000n;   // pico -> micro, ms -> s
  const n = price.num * ms;
  return Number((n + d - 1n) / d);
}

/** The price per second in whole pico-dollars, rounded up (for a record). */
export function picosPerSecond(price: PricePerSecond): bigint {
  return (price.num + price.den - 1n) / price.den;
}
