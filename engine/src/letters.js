// Lettering drawn over the picture on a 2D canvas: heavy sans capitals with a dark outline and a soft shadow,
// white with yellow for the words that matter. Every helper saves and restores the canvas's drawing state,
// and the driver resets the canvas completely before every frame: a setting left behind by one frame
// (a letter spacing, a line join) changed how the next frame's lettering was drawn, so frames drawn in a
// different order came out different.
// Each helper records the box it drew in `boxes`, so a check can find lettering over the subject.
import { clamp, pop } from './math.js';

export const INK = '#0b0a10', YEL = '#ffd60a';
// Helvetica on a Mac; Arial or its metric twin Liberation Sans on Linux; any sans-serif as the last resort.
export const SANS = '"Helvetica Neue", Helvetica, Arial, "Liberation Sans", "Nimbus Sans", sans-serif';

// S: the drawing scale. The driver scales the canvas's transform by S, so lettering is placed in 1080 x 1920
// units; shadows are not transformed by the canvas, so their sizes are scaled here.
export function makeLetters(o, W = 1080, H = 1920, S = 1) {
  const boxes = [];
  const note = (kind, text, x0, y0, x1, y1) => boxes.push({ kind, text, box: [x0, y0, x1, y1].map(Math.round) });

  /** One line of text, outlined. align 'center' | 'left' | 'right'; spacing as a share of the size. Returns its width. */
  function txt(s, x, y, size, col = '#fff', align = 'center', spacing = 0.06, kind = 'text') {
    o.save();
    o.font = `800 ${size}px ${SANS}`; o.textAlign = align; o.textBaseline = 'alphabetic'; o.letterSpacing = `${size * spacing}px`; o.lineJoin = 'round'; o.miterLimit = 2;
    const w = o.measureText(s).width, x0 = align === 'center' ? x - w / 2 : align === 'right' ? x - w : x;
    o.shadowColor = 'rgba(0,0,0,0.35)'; o.shadowBlur = size * 0.18 * S; o.shadowOffsetY = size * 0.05 * S; o.strokeStyle = INK; o.lineWidth = size * 0.16; o.strokeText(s, x, y);
    o.shadowColor = 'transparent'; o.fillStyle = col; o.fillText(s, x, y);
    o.restore();
    note(kind, s, x0, y - size * 0.78, x0 + w, y + size * 0.12);
    return w;
  }

  /** The hook: one or two big lines at the top, the second in yellow, on screen from frame one. */
  function hook(lines, alpha = 1) {
    if (!Array.isArray(lines) || !lines.length || lines.length > 2 || !lines.every((x) => typeof x === 'string')) throw new Error(`L.hook(lines, alpha): lines is a list of one or two texts, e.g. ['WHAT IF ONE JUMP', 'CLEARED A TOWER?'], not ${JSON.stringify(lines)}`);
    if (alpha <= 0) return; o.save(); o.globalAlpha = alpha;
    lines.forEach((s, i) => { const size = s.length > 18 ? 64 : 76; txt(s, W / 2, 200 + i * 92, size, i ? YEL : '#fff', 'center', 0.06, 'hook'); });
    o.restore();
  }

  /** The running readout at the top: a small label over a big yellow value. */
  function readout(label, value, alpha = 1, y = 170) {
    if (typeof label !== 'string' || typeof value !== 'string') throw new Error(`L.readout(label, value, alpha): label and value are texts, e.g. L.readout('HEIGHT', '63 M'), not ${JSON.stringify([label, value])}`);
    if (alpha <= 0) return; o.save(); o.globalAlpha = alpha;
    txt(label, W / 2, y, 34, '#fff', 'center', 0.16, 'readout');
    txt(value, W / 2, y + 96, value.length > 12 ? 64 : 92, YEL, 'center', 0.06, 'readout');
    o.restore();
  }

  /**
   * The word being said, big, in the caption band, landing with a small pop. yellow: a Set of bare
   * lower-case words shown in yellow. Captions sit at y = 1430 so nothing sits in the bottom fifth.
   */
  function caption(t, words, { yellow = new Set(), y = 1430 } = {}) {
    if (!words || typeof words.current !== 'function') throw new Error('L.caption(t, words, { yellow }): words must come from E.loadWords(url)');
    // matched without punctuation or case: 'Car.' and 'car' both highlight "car."
    const hi = new Set([...yellow].map((w) => words.bare(String(w))));
    const cur = words.current(t); if (!cur) return;
    const k = clamp((t - cur.s) / 0.08), word = cur.w.replace(/[.,:;!?"]/g, '').toUpperCase(), size = 84 * (0.86 + 0.14 * pop(k));
    txt(word, W / 2, y, size, hi.has(words.bare(cur.w)) ? YEL : '#fff', 'center', 0.08, 'caption');
  }

  /** A label with a line to the point it names (screen pixels px, py); the box never leaves the frame. */
  function tag(text, px, py, dx = 150, dy = -40, alpha = 1, colour = '#fff') {
    if (typeof text !== 'string' || ![px, py, dx, dy].every(Number.isFinite)) throw new Error(`L.tag(text, x, y, dx, dy, alpha): text and the point's screen pixels (from E.project), not ${JSON.stringify([text, px, py])}`);
    if (alpha <= 0) return; o.save(); o.globalAlpha = alpha; o.font = `800 44px ${SANS}`; o.letterSpacing = '4px';
    const w = o.measureText(text).width + 44, ty = py + dy; let bx = px + dx - (dx < 0 ? w : 0);
    bx = Math.min(Math.max(bx, 54), W - 54 - w);
    const lx = dx < 0 ? bx + w : bx;
    o.lineCap = 'round'; o.strokeStyle = INK; o.lineWidth = 10; o.beginPath(); o.moveTo(px, py); o.lineTo(lx, ty); o.stroke(); o.strokeStyle = colour; o.lineWidth = 5; o.stroke();
    o.fillStyle = colour; o.beginPath(); o.arc(px, py, 9, 0, 7); o.fill();
    o.fillStyle = 'rgba(16,14,48,0.92)'; o.beginPath(); o.roundRect(bx, ty - 38, w, 76, 22); o.fill(); o.strokeStyle = colour; o.lineWidth = 3; o.stroke();
    o.fillStyle = '#fff'; o.textAlign = 'left'; o.textBaseline = 'middle'; o.fillText(text, bx + 22, ty + 2); o.restore();
    note('tag', text, bx, ty - 38, bx + w, ty + 38);
  }

  return { txt, hook, readout, caption, tag, boxes, INK, YEL, SANS };
}

/** Puts a 2D canvas back to its state when new: transform, styles, alpha, shadow, clip, text settings and pixels. */
export function resetCanvas(o) {
  if (typeof o.reset === 'function') { o.reset(); return; }
  o.setTransform(1, 0, 0, 1, 0, 0); o.globalAlpha = 1; o.globalCompositeOperation = 'source-over';
  o.clearRect(0, 0, o.canvas.width, o.canvas.height);
  Object.assign(o, { fillStyle: '#000', strokeStyle: '#000', lineWidth: 1, lineCap: 'butt', lineJoin: 'miter', miterLimit: 10, lineDashOffset: 0, shadowBlur: 0, shadowColor: 'rgba(0,0,0,0)', shadowOffsetX: 0, shadowOffsetY: 0, font: '10px sans-serif', textAlign: 'start', textBaseline: 'alphabetic', direction: 'inherit', letterSpacing: '0px', wordSpacing: '0px', filter: 'none', imageSmoothingEnabled: true });
  o.setLineDash([]);
}
