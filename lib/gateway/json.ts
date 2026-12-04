// Risk (a) of docs/verification/credits-gateway-2-2026-12-04.md: the gateway checks the PARSED body, the provider
// reads the raw bytes. The only way the two can disagree about a key's value, for a text JSON.parse accepts, is a key
// given twice in one object (JSON.parse keeps the last; another parser may keep the first; RFC 8259 leaves it open).
// So a body with a duplicate key in ANY object, at any depth, is refused; keys are compared after their escapes are
// decoded ("speed" and "speed" are the same key). With no duplicate, every conforming parser builds the same
// object, so the raw bytes are forwarded unchanged (REQ-TECH-72) and the check judges what the provider will see.
// Numbers are not compared: no field the check reads is a number it accepts.
//
// Iterative and linear in the text; called only on a text JSON.parse has accepted, so the text is valid JSON.

/** The first duplicated key, as a path ("tools[0].type"), or null. */
export function duplicateKey(text: string): string | null {
  type Frame = { obj: true; keys: Set<string>; expectKey: boolean; path: string; last: string } | { obj: false; index: number; path: string };
  const stack: Frame[] = [];
  const childPath = (): string => {
    const top = stack[stack.length - 1];
    if (!top) return '';
    return top.obj ? (top.path ? `${top.path}.${top.last}` : top.last) : `${top.path}[${top.index}]`;
  };
  const n = text.length;
  let i = 0;
  while (i < n) {
    const ch = text.charCodeAt(i);
    if (ch === 0x22 /* " */) {
      // A string: find its closing quote, skipping escaped characters.
      let j = i + 1;
      let escaped = false;
      for (;;) {
        const q = text.indexOf('"', j);
        if (q === -1) return null; // not valid JSON; JSON.parse would have refused it
        let b = q - 1;
        let slashes = 0;
        while (b > i && text.charCodeAt(b) === 0x5c) { slashes++; b--; }
        if (slashes % 2 === 0) { j = q; break; }
        escaped = true;
        j = q + 1;
      }
      const top = stack[stack.length - 1];
      if (top && top.obj && top.expectKey) {
        let raw = text.slice(i + 1, j);
        if (escaped || raw.includes('\\')) raw = JSON.parse(text.slice(i, j + 1)) as string;
        const path = top.path ? `${top.path}.${raw}` : raw;
        if (top.keys.has(raw)) return path.slice(0, 200);
        top.keys.add(raw);
        top.last = raw;
        top.expectKey = false;
      }
      i = j + 1;
      continue;
    }
    if (ch === 0x7b /* { */) { stack.push({ obj: true, keys: new Set(), expectKey: true, path: childPath(), last: '' }); i++; continue; }
    if (ch === 0x5b /* [ */) { stack.push({ obj: false, index: 0, path: childPath() }); i++; continue; }
    if (ch === 0x7d /* } */ || ch === 0x5d /* ] */) { stack.pop(); i++; continue; }
    if (ch === 0x2c /* , */) {
      const top = stack[stack.length - 1];
      if (top) { if (top.obj) top.expectKey = true; else top.index++; }
      i++;
      continue;
    }
    i++;
  }
  return null;
}
