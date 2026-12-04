# Third-party code in engine/

## glsl-fast-gaussian-blur (blur13), MIT

`engine/src/post.js`, the blur shader (`blurM`): its sample offsets (1.411764705882353,
3.2941176470588234, 5.176470588235294) and weights (0.1964825501511404, 0.2969069646728344,
0.09447039785044732, 0.010381362401148057) are those of `blur13` in
https://github.com/Jam3/glsl-fast-gaussian-blur (file `13.glsl`), compared digit for digit with the
published file on 2026-12-04. The engine this was extracted from carried no attribution, so the shader is
treated as derived from that project and its notice is reproduced here:

```
The MIT License (MIT)
Copyright (c) 2015 Jam3

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE
OR OTHER DEALINGS IN THE SOFTWARE.
```

## three.js, MIT

The page loads three.js (`three` 0.186.1) from the repository's `node_modules`; it is not copied into
`engine/`. Licence: MIT, "Copyright © 2010-2026 three.js authors" (`node_modules/three/LICENSE`).

## playwright-core, Apache-2.0

`engine/tools/` uses `playwright-core` 1.63.0 from `node_modules` (not copied in).

## Everything else

The rest of `engine/` was written by the engine's author for his own films, or for this repository (the
sample film). Under what terms it is included in this repository is not stated anywhere yet; that is for
the repository's owners to decide.
