// Broken on purpose (REQ-TECH-37): building the film throws.
export async function build() {
  throw new Error('fixture: build failed on purpose');
}
