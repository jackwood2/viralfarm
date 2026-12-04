// Run with tsx (tests/render-verify-tool-orphan.spec.ts). Starts a render box (lib/render's SandboxBox on the local Docker
// host, the render's own limits) as the render tool does, runs a long command in it as the render driver would be
// run, prints the container's name, and waits to be killed.
import { DockerHost, hostConfig } from '../../lib/host';
import { SandboxBox } from '../../lib/render';

const [prefix, image] = process.argv.slice(2);
void (async () => {
const box = await SandboxBox.start(new DockerHost(), { jobId: `orphan-${process.pid}`, namePrefix: prefix, image, limits: hostConfig(process.env, 'render').limits });
process.stdout.write(`BOX ${box.name}\n`);
// the render driver stands in as a process that would run for 10 minutes
await box.run(['sleep', '600'], { timeoutMs: 600_000 });
})();
