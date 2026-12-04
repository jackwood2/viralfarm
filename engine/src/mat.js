// Materials for the flat-shaded look: two tones per surface and no smooth shading; a dark edge drawn
// as a slightly fatter copy of the shape, back faces only; plain unlit colour; additive glow.
import * as THREE from 'three';

// The key light's direction and colour, shared by every flat() material. It only places the thin
// coloured band on lit edges; which side of a shape is the shade side is fixed on screen (lower left
// in shade), so the tones read the same from any camera. If a film changes KEY, it sets it in every
// frame (a value set by one shot would otherwise leak into the next frame drawn).
export const KEY = { dir: new THREE.Vector3(0.5, 0.45, -0.75).normalize(), col: new THREE.Color('#ffd2a1') };

/**
 * Two-tone flat material. lit: colour facing the light; shade: the other side; tint: how much of the
 * key's colour shows as a band on lit, rounded edges (keep 0 on big flat faces: at a grazing angle the
 * whole face turns the key's colour). opts.soft: a ramp of that width between the tones instead of a
 * step, for big faces that tilt slightly (a 3 degree tilt can flip a stepped face's tone).
 * uniforms.fade (0..1) fades it out; set it every frame if you use it.
 */
export function flat(lit, shade, tint = 0, opts = {}) {
  return new THREE.ShaderMaterial({
    uniforms: { lit: { value: new THREE.Color(lit) }, shade: { value: new THREE.Color(shade) }, keyDir: { value: KEY.dir }, keyCol: { value: KEY.col }, tint: { value: tint }, fade: { value: 1 }, soft: { value: opts.soft ?? 0 } },
    vertexShader: `varying vec3 vW; varying vec3 vV; void main(){ vec4 p = vec4(position, 1.0); vec3 nn = normal;
      #ifdef USE_INSTANCING
      p = instanceMatrix * p; nn = mat3(instanceMatrix) * nn;
      #endif
      vW = normalize(mat3(modelMatrix) * nn); vV = normalize(normalMatrix * nn); gl_Position = projectionMatrix * modelViewMatrix * p; }`,
    fragmentShader: `uniform vec3 lit, shade, keyDir, keyCol; uniform float tint, fade, soft; varying vec3 vW; varying vec3 vV;
      void main(){ float d = dot(normalize(vW), keyDir), e = dot(normalize(vV), normalize(vec3(-0.8, -0.45, 0.25)));
        vec3 c = mix(lit, shade, soft > 0.0 ? smoothstep(0.5 - soft, 0.5 + soft, e) : step(0.5, e));
        float rim = 1.0 - abs(normalize(vV).z); c = mix(c, keyCol, tint * step(0.25, d) * smoothstep(0.62, 0.7, rim));
        gl_FragColor = vec4(c * fade, fade); }`,
    transparent: !!opts.transparent, side: opts.side ?? THREE.FrontSide,
  });
}

/** A flat material from one colour, its shade side darker by k. */
export const two = (c, k = 0.76) => flat(c, new THREE.Color(c).multiplyScalar(k).getStyle());

/** The dark edge: the same shape pushed out along its normals by `width` (in the shape's units), back faces only. */
export function edge(width, col = '#0b0a10') {
  return new THREE.ShaderMaterial({
    uniforms: { w: { value: width }, col: { value: new THREE.Color(col) } },
    vertexShader: `uniform float w; void main(){ vec4 p = vec4(position + normal * w, 1.0);
      #ifdef USE_INSTANCING
      p = instanceMatrix * vec4(position, 1.0); p.xyz += normalize(mat3(instanceMatrix) * normal) * w;
      #endif
      gl_Position = projectionMatrix * modelViewMatrix * p; }`,
    fragmentShader: `uniform vec3 col; void main(){ gl_FragColor = vec4(col, 1.0); }`,
    side: THREE.BackSide,
  });
}

/** Unlit single colour (small parts, windows, lights). */
export const plain = (col, opts = {}) => new THREE.MeshBasicMaterial({ color: new THREE.Color(col), ...opts });

/**
 * Makes a material add light without writing alpha. Lights, flashes and glows use it: in the layered
 * composite an additive thing that also wrote alpha darkened whatever was behind it.
 */
export function glow(mat) {
  mat.blending = THREE.CustomBlending; mat.blendEquation = THREE.AddEquation; mat.blendSrc = THREE.SrcAlphaFactor; mat.blendDst = THREE.OneFactor;
  mat.blendSrcAlpha = THREE.ZeroFactor; mat.blendDstAlpha = THREE.OneFactor; mat.depthWrite = false; mat.transparent = true; mat.needsUpdate = true; return mat;
}
