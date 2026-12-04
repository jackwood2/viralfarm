// The finishing pass that gives the look. The scene is drawn as four separate pictures by depth layer
// (background, middle, the hero alone, foreground), the background and foreground blurred, glow taken
// from the background's brightest parts only (so lights glow but the hero and lettering never smear),
// then a colour grade, a vignette and faint grain, all composited in one pass.
// Every object must be on one of these layers; an object left on three.js's default layer 0 is never drawn.
import * as THREE from 'three';

export const LAYER = { BG: 1, MID: 2, FG: 3, YOU: 4 };
/** Puts an object and everything in it on a layer. Children added later must be set again. */
export function setLayer(obj, n) { obj.traverse((o) => o.layers.set(n)); return obj; }

/**
 * The grade's starting values, applied before every picture so a value one shot sets can never carry
 * into another frame. A shot overrides any of them by returning `grade: { ... }` from pose().
 * sat: saturation (a lift of about a quarter makes colours pop); con: contrast; vig: corner darkening;
 * grain: noise strength; glow: strength of the light glow; tint/tintAmt: wash the picture with a colour;
 * dim: overall brightness; lift: gamma lift of the darks; gLo/gHi/gAmt: a two-colour grade (shadows to
 * gLo, highlights to gHi), e.g. a golden late afternoon.
 */
export const GRADE = Object.freeze({ sat: 1.25, con: 1.1, vig: 0.3, grain: 0.028, glow: 0.4, tint: '#2a22a0', tintAmt: 0, dim: 1, lift: 0, gLo: '#000000', gHi: '#ffffff', gAmt: 0 });

// W, H: the frame in 1080 x 1920 units, in which blur sizes are given; PW, PH: the pixels actually drawn (the
// drawing scale). Blur offsets are fractions of the frame, so a smaller drawing blurs the same share of it.
export function makePost(renderer, W, H, PW = W, PH = H) {
  const rt = (w = PW, h = PH, samples = 4) => new THREE.WebGLRenderTarget(w, h, { samples, depthBuffer: true, type: THREE.HalfFloatType });
  const bg = rt(), mid = rt(), fg = rt(), you = rt();
  const h2 = () => rt(Math.round(PW / 2), Math.round(PH / 2), 0), h4 = () => rt(Math.round(PW / 4), Math.round(PH / 4), 0);
  const m1 = h2(), m2 = h2(), a = h2(), b = h2(), c = h2(), d = h2(), e = h4(), f = h4();
  const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1), quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2)), scene = new THREE.Scene(); scene.add(quad);
  const vs = `varying vec2 uv_; void main(){ uv_ = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`;
  // A Gaussian along `dir` (7 linearly filtered samples covering 13 pixels), run across and then down.
  // Offsets and weights are those of blur13 from glsl-fast-gaussian-blur, Copyright (c) 2015 Jam3, MIT licence:
  // see engine/THIRD-PARTY.md for the notice.
  const blurM = new THREE.ShaderMaterial({ uniforms: { t: { value: null }, dir: { value: new THREE.Vector2() } }, vertexShader: vs,
    fragmentShader: `uniform sampler2D t; uniform vec2 dir; varying vec2 uv_; void main(){ vec4 s = texture2D(t, uv_) * 0.1964825501511404;
      s += (texture2D(t, uv_ + dir * 1.411764705882353) + texture2D(t, uv_ - dir * 1.411764705882353)) * 0.2969069646728344;
      s += (texture2D(t, uv_ + dir * 3.2941176470588234) + texture2D(t, uv_ - dir * 3.2941176470588234)) * 0.09447039785044732;
      s += (texture2D(t, uv_ + dir * 5.176470588235294) + texture2D(t, uv_ - dir * 5.176470588235294)) * 0.010381362401148057; gl_FragColor = s; }` });
  const brightM = new THREE.ShaderMaterial({ uniforms: { t: { value: null }, thr: { value: 0.9 } }, vertexShader: vs,
    fragmentShader: `uniform sampler2D t; uniform float thr; varying vec2 uv_; void main(){ vec4 s = texture2D(t, uv_); float l = max(s.r, max(s.g, s.b)); gl_FragColor = vec4(s.rgb * smoothstep(thr, thr + 0.08, l), 1.0); }` });
  const U = { bg: { value: null }, mid: { value: null }, fg: { value: null }, you: { value: null }, glowT: { value: null }, seed: { value: 0 },
    glowAmt: { value: 0 }, vig: { value: 0 }, grain: { value: 0 }, sat: { value: 1 }, tint: { value: new THREE.Color() }, tintAmt: { value: 0 }, dim: { value: 1 }, lift: { value: 0 },
    gLo: { value: new THREE.Color() }, gHi: { value: new THREE.Color() }, gAmt: { value: 0 }, con: { value: 1 } };
  const outM = new THREE.ShaderMaterial({ uniforms: U, vertexShader: vs,
    fragmentShader: `uniform sampler2D bg, mid, fg, glowT, you; uniform float glowAmt, vig, grain, seed, sat, tintAmt, dim, lift, gAmt, con; uniform vec3 gLo, gHi, tint; varying vec2 uv_;
      float h(vec2 p){ return fract(sin(dot(p, vec2(12.9898, 78.233)) + seed) * 43758.5453); }
      void main(){ vec4 B = texture2D(bg, uv_), M = texture2D(mid, uv_), F = texture2D(fg, uv_); vec3 G = texture2D(glowT, uv_).rgb;
        vec3 c = B.rgb + G * glowAmt; c = M.rgb + c * (1.0 - M.a); c += G * glowAmt * 0.12;
        float l = dot(c, vec3(0.299, 0.587, 0.114)); c = mix(vec3(l), c, sat); c = max((c - 0.5) * con + 0.5, 0.0);
        c = mix(c, tint * (0.55 + 0.9 * l), tintAmt) * dim; c = pow(max(c, 0.0), vec3(1.0 / (1.0 + lift)));
        { float l2 = dot(c, vec3(0.299, 0.587, 0.114)); vec3 tg = mix(gLo, gHi, smoothstep(0.0, 0.75, l2)); c = mix(c, tg + (c - vec3(l2)) * 0.55, gAmt); }
        vec4 Y = texture2D(you, uv_); c = Y.rgb + c * (1.0 - Y.a); c = F.rgb + c * (1.0 - F.a);
        vec2 q = uv_ - 0.5; q.x *= 0.5625; float r = length(q) / 0.574; c *= 1.0 - vig * smoothstep(0.6, 1.0, r);
        c += (h(gl_FragCoord.xy) - 0.5) * grain; gl_FragColor = vec4(c, 1.0); }` });
  const pass = (mat, target) => { quad.material = mat; renderer.setRenderTarget(target); renderer.render(scene, cam); };
  const blur = (src, tmp, dst, px, iters = 1) => { let s = src; for (let i = 0; i < iters; i++) { blurM.uniforms.t.value = s.texture; blurM.uniforms.dir.value.set(px / 5.2 / W, 0); pass(blurM, tmp); blurM.uniforms.t.value = tmp.texture; blurM.uniforms.dir.value.set(0, px / 5.2 / H); pass(blurM, dst); s = dst; } return dst; };
  const clear = new THREE.Color(0, 0, 0);
  const setGrade = (g) => { for (const k of Object.keys(g)) if (!(k in GRADE)) throw new Error(`grade: unknown setting "${k}"; the settings are ${Object.keys(GRADE).join(', ')}`);
    const v = { ...GRADE, ...g };
    U.glowAmt.value = v.glow; U.vig.value = v.vig; U.grain.value = v.grain; U.sat.value = v.sat; U.con.value = v.con; U.tint.value.set(v.tint); U.tintAmt.value = v.tintAmt;
    U.dim.value = v.dim; U.lift.value = v.lift; U.gLo.value.set(v.gLo); U.gHi.value.set(v.gHi); U.gAmt.value = v.gAmt; };
  return {
    /**
     * Draws one finished picture of `world` from `camera` into `target` (null: the screen).
     * opts: bgBlur and fgBlur (pixels; defaults 5 and 20), midBlur (0), grade (see GRADE), seed (grain pattern).
     */
    render(world, camera, { bgBlur = 5, fgBlur = 20, midBlur = 0, grade = {}, seed = 0 } = {}, target = null) {
      setGrade(grade); U.seed.value = seed;
      renderer.setClearColor(clear, 0);
      const keep = camera.layers.mask;
      for (const [layer, t] of [[LAYER.BG, bg], [LAYER.MID, mid], [LAYER.FG, fg], [LAYER.YOU, you]]) { renderer.setRenderTarget(t); renderer.clear(); camera.layers.set(layer); renderer.render(world, camera); }
      camera.layers.mask = keep;
      const bgB = bgBlur > 0.5 ? blur(bg, a, b, bgBlur, 2) : bg, fgB = fgBlur > 0.5 ? blur(fg, c, d, fgBlur, 2) : fg, midB = midBlur > 0.5 ? blur(mid, m1, m2, midBlur, 2) : mid;
      // glow from the background's brightest parts, spread in three rising steps (one wide blur looks like fog)
      brightM.uniforms.t.value = bg.texture; pass(brightM, e); blur(e, f, e, 14, 1); blur(e, f, e, 26, 1); blur(e, f, e, 40, 1);
      U.bg.value = bgB.texture; U.mid.value = midB.texture; U.you.value = you.texture; U.fg.value = fgB.texture; U.glowT.value = e.texture;
      pass(outM, target);
    },
  };
}
