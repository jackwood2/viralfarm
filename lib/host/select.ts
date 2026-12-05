// Which worker host the control plane uses (REQ-TECH-89): JOB_HOST=docker (also when unset) for the local Docker host
// (./docker.ts: tests, development), JOB_HOST=modal for Modal Sandboxes (./modal.ts: production, DECISIONS-PENDING 89).
// Any other value throws, naming it. The Modal host loads Modal's npm package only when it starts its first container,
// so choosing Docker needs nothing of Modal's.
import { DockerHost } from './docker';
import { ModalHost } from './modal';
import type { WorkerHost } from './types';

export type HostKind = 'docker' | 'modal';

export function hostKind(env: Record<string, string | undefined> = process.env): HostKind {
  const raw = (env.JOB_HOST ?? '').trim();
  if (raw === '' || raw === 'docker') return 'docker';
  if (raw === 'modal') return 'modal';
  throw new Error(`config: JOB_HOST must be docker (or unset) or modal, not "${raw}"`);
}

/**
 * The worker host JOB_HOST names. The Modal host reads its settings (MODAL_*, and the limits JOB_*) from `env`; Modal's
 * token is read by Modal's own package from the process's environment. The Docker host reads the process's environment.
 */
export function hostFromEnv(env: Record<string, string | undefined> = process.env): WorkerHost {
  return hostKind(env) === 'modal' ? new ModalHost({ env }) : new DockerHost();
}
