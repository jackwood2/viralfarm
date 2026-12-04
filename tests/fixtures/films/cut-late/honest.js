// The cut-late film with its cut declared where the picture makes it (1.3 s): the control for film.js.
export async function build(E) {
  globalThis.cutLateHonest = true;
  const { build: b } = await import('./film.js');
  return b(E);
}
