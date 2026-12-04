// Broken on purpose (REQ-TECH-37): build() never finishes, so the page never becomes ready.
export async function build() {
  console.warn('fixture: waiting for something that never comes');
  await new Promise(() => {});
}
