# Rendering three.js in headless Chromium, encoding, and joining chunks

Research for BUILD-PLAN task 4. Serves `REQ-TECH-12` and `REQ-PROD-47`. Read with our own
measurements in `render-benchmark-2026-12-04.md`. Every source was fetched on **2026-12-04**.
The ffmpeg and Mesa quotes were read from the full page text; the others are short exact quotes
as returned by the fetching tool.

Marked **[own reasoning]** = not a sourced fact. Marked **[tested]** = run once on 2026-12-04
with ffmpeg 9.0.1 on a developer machine, on synthetic frames (details in the last section).

## 1. WebGL without a graphics card

### SwiftShader, and the end of the automatic fallback

Chromium, "SwiftShader" (docs/gpu/swiftshader.md),
https://chromium.googlesource.com/chromium/src/+/main/docs/gpu/swiftshader.md :

- "SwiftShader is an open-source high-performance implementation of the Vulkan and OpenGL ES
  graphics APIs".
- "Allowing automatic fallback to WebGL backed by SwiftShader has been deprecated" and "WebGL
  context creation will soon fail instead of falling back to SwiftShader."
- Why: "SwiftShader is a high security risk due to JIT-ed code running in Chromium's GPU
  process."
- To opt in: `--enable-unsafe-swiftshader`, "To opt-in to lower security guarantees and allow
  SwiftShader for WebGL". The page adds that this "is not intended for running untrusted
  content."
- Flags given there: as the GL driver `--use-gl=angle --use-angle=swiftshader`; as the WebGL
  fallback `--use-gl=angle --use-angle=swiftshader-webgl --enable-unsafe-swiftshader`.

Our benchmark used `--use-angle=swiftshader --enable-unsafe-swiftshader --ignore-gpu-blocklist
--no-sandbox` and it worked (`render-benchmark-2026-12-04.md`).

Security note **[own reasoning]**: the page code is written by the agent, so it is exactly the
"untrusted content" the Chromium page warns about, and we also pass `--no-sandbox`. The isolation
must come from the per-job container (`REQ-TECH-13`): no secrets in it beyond what the job needs,
no route to other jobs. Do not rely on Chromium's own sandbox here.

### Mesa llvmpipe through `--use-angle=gl`

Microlink, "WebGL without a GPU: SwiftShader vs llvmpipe in Chrome" (Kiko Beats, 2026-06-29),
https://microlink.io/blog/webgl-without-a-gpu :

- The change is one flag: `--use-angle=gl` in place of `--use-angle=swiftshader`.
- Flags that silently break it: "--disable-gpu forces SwiftShader on again." and
  "--in-process-gpu kills the GL surface ANGLE needs."
- It needs a display: "Every container therefore boots a virtual display" (Xvfb). Without one,
  "WebGL silently degrades to a flat 2D fallback."
- "LIBGL_ALWAYS_SOFTWARE=1 pinning Mesa to llvmpipe", and "Ubuntu jammy ships a Mesa that is too
  old for this", so they build Mesa themselves. The exact Mesa version needed is not stated
  (not found).
- Their numbers: about 24 s to about 6 s alone (about 4 times), "7–14s (~2×)" under load. Their
  claim, for their page, not ours.

Mesa's own documentation:

- "Environment Variables", https://docs.mesa3d.org/envvars.html : `LIBGL_ALWAYS_SOFTWARE` "if set
  to true, always use software rendering"; `GALLIUM_DRIVER` is "useful in combination with
  LIBGL_ALWAYS_SOFTWARE = true for choosing one of the software renderers softpipe or llvmpipe";
  `LP_NUM_THREADS` is "an integer indicating how many threads to use for rendering ... The default
  value is the number of CPU cores present."
- "LLVMpipe", https://docs.mesa3d.org/drivers/llvmpipe.html : "a software rasterizer that uses
  LLVM to do runtime code generation", "multithreaded to take advantage of multiple CPU cores (up
  to 32 at this time)". The page does not mention ARM (not found), which matters if workers are
  ARM machines.

### Asserting which renderer is in use

MDN, `WEBGL_debug_renderer_info`,
https://developer.mozilla.org/en-US/docs/Web/API/WEBGL_debug_renderer_info : it "exposes two
constants with information about the graphics driver for debugging purposes":
`UNMASKED_VENDOR_WEBGL` and `UNMASKED_RENDERER_WEBGL`, read with
`gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL)`. It "might only be available to privileged
contexts or not work at all" depending on browser privacy settings (the example given is Firefox).

Microlink asserts in CI that the type is `software` and the device `llvmpipe`, using their own
report call, not this extension.

**[own reasoning]**: before frame 0, the page reads the unmasked renderer string and the worker
fails the job at once unless it contains the expected word (`SwiftShader` or `llvmpipe`, per the
image). Also fail if `getContext('webgl2')` returns null. Log the string with the job. This
catches both silent failures named above (falling back to flat 2D; quietly switching renderer)
and keeps "one film, one kind of machine" true (benchmark: chunks only match when drawn the same
way).

## 2. How Remotion does it

### Frames from headless Chrome

- Remotion, `renderMedia()`, https://www.remotion.dev/docs/renderer/render-media : `imageFormat`
  "jpeg is the default and is fastest"; `concurrency` "Default is half of the CPU threads
  available, capped at 8"; `frameRange` "Specify a single frame ... or a range of frames"; a
  `disableSharedMemoryCapture` option "Disables shared-memory capture and uses regular JPEG or PNG
  screenshots instead."
- Remotion, "Shared-memory capture", https://www.remotion.dev/docs/shared-memory-capture : "the
  bitmap is shared directly with Remotion's FFmpeg binary, which encodes it into a video". It
  needs "a special build of Chromium 157.0.8080.0" and Remotion v4.0.534 or later; Linux "x64 or
  ARM64 with glibc 2.35 or later". It gives no speed figure: "Overall render speed depends on your
  composition, encoder and machine." Not usable with a stock Chromium **[own reasoning]**.
- Remotion, "GL options", https://www.remotion.dev/docs/gl-options : "On a machine with no GPU,
  swangle is recommended. Rendering might be slow." and `swangle` is the "default on Lambda and
  Cloud Run".

### Lambda: split, render in parallel, join

Remotion, "How Lambda works", https://www.remotion.dev/docs/lambda/how-lambda-works :

- "Based on the determined duration of the video and the concurrency, the video is split into
  chunks." "Normally, a renderer function is invoked for each chunk."
- "As soon as all chunks have arrived in the main function, they get seamlessly concatenated."
  "The concatenation algorithm is not a public API at the moment."
- For your own distributed renderer, render chunks with `frameRange` and `audioCodec: "pcm-16"`,
  "which you can concatenate using FFmpeg". And: "Building a distributed renderer is hard, and not
  recommended for most."

### Why audio is the hard part of joining

- Remotion blog, "Faster Lambda" (2024-03-21), https://www.remotion.dev/blog/faster-lambda : "an
  AAC packet is not self-contained. The waveform also depends on the previous and next packets!"
  "Each packet contains exactly 1024 samples." "each AAC file has a silence of 512 samples at the
  beginning of the file." For seamless joins, "Each audio segment needs to have a sample count
  divisible by 1024", and "Video chunks should not contain the padding, hence audio and video need
  to be separated."
- Apple, Technical Note TN2258, "AAC Audio - Encoder Delay and Synchronization",
  https://developer.apple.com/library/archive/technotes/tn2258/_index.html : priming is "the
  number of silent sample frames (also called priming frames) added to the front of an AAC encoded
  bitstream"; "the most common delay used was 2112 audio samples"; if a player does not trim it,
  "the audio and video will be out of synchronization by 2112 samples". Remainder: "silent samples
  (padding) added to the end of an AAC bitstream to round up to the AAC access unit size."
  (Remotion's 512 and Apple's 2112 are different figures from different encoders; both say the
  same thing: every AAC file has silence at the edges.)

What this means for us **[own reasoning]**: if each chunk carried its own AAC audio, every join
would add priming silence and padding, shifting the voice against the picture a little more at
each seam (`REQ-PROD-47` needs sync). Our voiceover is one file anyway. So: chunks are video only;
the voice is encoded to AAC **once**, at the end, over the joined video.

### Licence

Remotion, "License & Pricing", https://www.remotion.dev/docs/license/pricing : free "For
individuals and companies of up to 3 people"; otherwise a company licence is "Required if you do
not qualify for the Free License". Prices on that page: "Remotion for Automators" "$0.01 per
render, charged in increments of 1000 renders ($10), with a minimum of $100 per month";
"Remotion for Creators" "$25 per month per seat"; Enterprise "Starting at $500 per month".
Not adopted here. Anyone proposing it must check the team size against this first.

## 3. Faster capture than a page screenshot

What is documented:

- Puppeteer `ScreenshotOptions`, https://pptr.dev/api/puppeteer.screenshotoptions : `type`
  default `'png'`; `quality` "Not applicable to png images"; `optimizeForSpeed` default `false`
  (no description on the page); `fromSurface` "Capture the screenshot from the surface, rather
  than the view" (default `true`). No speed figures (not found).
- Chrome DevTools Protocol, `HeadlessExperimental`,
  https://raw.githubusercontent.com/ChromeDevTools/devtools-protocol/master/pdl/domains/HeadlessExperimental.pdl
  : the domain is marked `experimental` and "provides experimental commands only supported in
  headless mode". `beginFrame` "Sends a BeginFrame to the target and returns when the frame was
  completed", "Requires that the target was created with enabled BeginFrameControl", and its
  `screenshot` parameter means "a screenshot of the frame will be captured and returned in the
  response." Chrome's blog, https://developer.chrome.com/blog/chrome-headless-shell : the old
  headless mode is "now available as a standalone chrome-headless-shell binary" (from Chrome 120).
  Which headless mode supports `beginFrame` today: not found on the pages read.
- Reading the canvas in the page. MDN `toBlob()`,
  https://developer.mozilla.org/en-US/docs/Web/API/HTMLCanvasElement/toBlob : "creates a Blob
  object representing the image contained in the canvas"; default type `image/png`. MDN
  `getContext()`,
  https://developer.mozilla.org/en-US/docs/Web/API/HTMLCanvasElement/getContext : with
  `preserveDrawingBuffer` true, "the buffers will not be cleared and will preserve their values
  until cleared or overwritten by the author." No speed comparison with screenshots found.
- WebCodecs. MDN `VideoEncoder`, https://developer.mozilla.org/en-US/docs/Web/API/VideoEncoder :
  "encodes VideoFrame objects into EncodedVideoChunks"; "available only in secure contexts";
  "Limited availability ... not Baseline". Whether headless Chromium on Linux can encode H.264
  with it in our image: not found; not tested.
- Remotion's shared-memory capture (section 2): proven by them, but needs their patched Chromium.

Honest summary **[own reasoning]**: in our benchmark the cost is drawing (about 10 s per heavy
frame in software on 2 cores), not capture. Capture tricks shave the small part. The proven path
is a PNG screenshot per frame with a long per-frame timeout (the benchmark's Playwright 30-second
default failed runs). Reading the canvas with `toBlob` is a reasonable experiment once the
pipeline works, because it avoids compositing the page; measure before adopting. Do not build on
`beginFrame` or WebCodecs tonight.

## 4. ffmpeg: encode, join, attach audio

### Encoding an image sequence to H.264

From ffmpeg's own documentation (https://ffmpeg.org/ffmpeg-formats.html,
https://ffmpeg.org/ffmpeg-codecs.html, https://ffmpeg.org/ffmpeg.html):

- `image2` input: `-framerate` "Set the frame rate for the video stream. It defaults to 25." A
  sequence pattern "may contain the string "%d" or "%0Nd"".
- libx264 `crf` "Set the quality for constant quality mode." `preset` "Set the encoding preset."
  `profile` "Set profile restrictions." `keyint_min` "Minimum GOP size." `sc_threshold` "Sets the
  threshold for the scene change detection." Generic `g`: "Set the group of picture (GOP) size.
  Default value is 12."
- Closed GOP: the `flags` option "can be used to disable closed GOP and enable open GOP by setting
  it to -cgop", that is, closed is what you get unless you ask otherwise.
- `-pix_fmt` "Set pixel format." "If the selected pixel format can not be selected, ffmpeg will
  print a warning and select the best pixel format supported by the encoder."
- `faststart` (mp4 muxer): "Run a second pass moving the index (moov atom) to the beginning of
  the file. This operation can take a while, and will not work in various situations such as
  fragmented output, thus it is not enabled by default."

What YouTube asks for, "Recommended upload encoding settings",
https://support.google.com/youtube/answer/1722171 : MP4 with "moov atom at the front of the file
(Fast Start)" and "No Edit Lists"; H.264 "Progressive scan (no interlacing)", High Profile, "2
consecutive B frames", "Closed GOP. GOP of half the frame rate", CABAC, variable bitrate, "Chroma
subsampling: 4:2:0"; audio AAC-LC, stereo, 48 kHz; 1080p SDR at standard frame rates about 8 Mbps.

**[own reasoning]**: screenshots are RGB; without `-pix_fmt yuv420p`, libx264 may pick a 4:4:4
format that many phone players and the platforms' "4:2:0" advice do not expect. Always set it.

### Joining chunks without re-encoding

ffmpeg-formats, "concat" demuxer: it "reads a list of files and other directives from a text file
and demuxes them one after the other, as if all their packets had been muxed together." Condition:
"All files must have the same streams (same codecs, same time base, etc.)." Timing: "The
timestamps in the files are adjusted so that the first file starts at 0 and each next file starts
where the previous one finishes. Note that it is done globally and may cause gaps if all streams
do not have exactly the same length." And "if the duration is incorrect ... it can cause
artifacts." `safe`: "If set to 1, reject unsafe file paths and directives" (default 1).

ffmpeg manual: "-c copy selects the copy encoder, i.e. streamcopy with no decoding or encoding."

Conditions for a safe `-c copy` join **[own reasoning, from the quotes]**:

1. Every chunk from the same encoder, the same command and the same settings: codec, profile,
   resolution, pixel format, frame rate.
2. The same time base in every chunk: set it, do not leave it to the muxer
   (`-video_track_timescale`).
3. Each chunk starts on a keyframe. A fresh encode always starts with one; forcing a fixed GOP
   with scene-cut detection off (`-sc_threshold 0`) keeps the structure predictable.
4. Closed GOPs, so no frame refers across a seam (x264's default, above).
5. Chunks video-only, so "all streams ... exactly the same length" holds trivially; the
   chunk's duration is exactly its frame count / 30.
6. Chunk boundaries are frame numbers, and each chunk's frames are drawn from time alone
   (benchmark: a scene must depend only on the time).

The concat **filter** (re-encode) is the fallback if any condition cannot be met; it costs a full
encode of the film.

### Audio once, at the end

- `-shortest` "Finish encoding when the shortest output stream ends."
- The AAC reasons are in section 2 (packets depend on neighbours; priming silence; 1024-sample
  frames).

## 5. What TikTok and YouTube Shorts accept

- **YouTube Shorts**, "Upload YouTube Shorts",
  https://support.google.com/youtube/answer/12779649 : "Up to 3 minutes." "With a square or
  vertical aspect ratio". No resolution given on that page (not found). Encoding advice: the
  YouTube page in section 4.
- **TikTok**, Content Posting API "Media Transfer Guide",
  https://developers.tiktok.com/doc/content-posting-api-media-transfer-guide : formats "MP4
  (recommended)", "WebM", "MOV"; codecs "H.264 (recommended)", "H.265", "VP8", "VP9"; frame rate
  "Minimum of 23 FPS" and "Maximum of 60 FPS"; picture "Minimum of 360 pixels for both height and
  width" and "Maximum of 4096 pixels for both height and width"; "The longest video a developer can
  send via the initialize Upload Video endpoint is 10 minutes."; "Maximum of 4GB".
- **TikTok ads** (not organic posts), "Video ads specifications",
  https://ads.tiktok.com/help/article/video-ads-specifications : "Vertical (recommended): 9:16,
  more than or equal to 540*960px."
- TikTok's in-app upload length for organic posts: TikTok's help page redirected and returned no
  text to the fetching tool. A search snippet attributed "up to 60 minutes" to TikTok Support,
  but the page itself could not be read: **not confirmed**. A posting provider (`A2`) may have
  its own limits; those belong in `docs/evidence/`.

**[own reasoning]**: 1080 × 1920, 30 fps, H.264 High, yuv420p, AAC-LC 48 kHz stereo, MP4 with the
index at the front, under 3 minutes, fits every limit quoted above at once.

## Recommended design for our requirements

All **[own reasoning]** on the sources above, except where marked **[tested]**.

### Rendering a chunk

1. One worker image, one Chromium build, one font set, for every chunk and the draft of a film
   (benchmark).
2. Launch flags (SwiftShader, as measured): `--use-angle=swiftshader --enable-unsafe-swiftshader
   --ignore-gpu-blocklist --no-sandbox`. Never `--disable-gpu` or `--in-process-gpu` (Microlink).
   Run llvmpipe (`--use-angle=gl`, Xvfb, `LIBGL_ALWAYS_SOFTWARE=1`, recent Mesa) as a separate
   measured experiment before switching.
3. Before frame 0: assert WebGL2 exists and the unmasked renderer string contains the expected
   renderer; fail the job with the page's own error otherwise (benchmark: fail fast).
4. For each frame `n` of the chunk: `await window.renderAt({ t: n / 30 })`, then a PNG screenshot
   of the 1080 × 1920 canvas element, with a per-frame timeout well above the slowest frame
   measured (benchmark: 12–16 s on 2 cores; use for example 120 s), written as
   `frames/%06d.png` with the **global** frame number.
5. Chunk size: whole seconds of frames (for example 30 × k), so chunks start on a GOP boundary.

### Encoding a chunk (video only) **[tested]**

```sh
ffmpeg -framerate 30 -start_number $FIRST -i frames/%06d.png -frames:v $COUNT \
  -c:v libx264 -preset medium -crf 18 -pix_fmt yuv420p -profile:v high \
  -g 15 -keyint_min 15 -sc_threshold 0 -bf 2 \
  -video_track_timescale 15360 -an chunk_$K.mp4
```

Why each part: `-framerate 30` (image2 defaults to 25, which would change the film's length);
CRF for constant quality (size follows content); `yuv420p` and `high` (YouTube 4:2:0, High
Profile); `-g 15` = "GOP of half the frame rate" at 30 fps; `-keyint_min 15 -sc_threshold 0`
fixes the GOP so every chunk has the same structure; `-bf 2` = "2 consecutive B frames";
`-video_track_timescale 15360` gives every chunk the same time base; `-an` keeps chunks
video-only. CRF 18 and `medium` are a starting point **(pending)**: compare file size against
YouTube's 8 Mbps guide once a real film is encoded.

### Joining chunks (no re-encode) **[tested]**

```sh
printf "file '%s'\n" chunk_*.mp4 > list.txt      # in frame order; names zero-padded
ffmpeg -f concat -safe 0 -i list.txt -c copy video.mp4
```

Keep `-safe 0` only because the list is written by our own code with plain relative names; the
default `safe=1` refuses some paths.

### Attaching the voice (audio encoded once) **[tested]**

```sh
ffmpeg -i video.mp4 -i voice.wav -map 0:v:0 -map 1:a:0 \
  -c:v copy -af apad -c:a aac -b:a 192k -ar 48000 -ac 2 \
  -shortest -movflags +faststart final.mp4
```

Why: the video is copied (no second encode); the voice becomes AAC once (section 2); 48 kHz
stereo AAC-LC (YouTube); `apad` plus `-shortest` makes the film end with the picture even if the
voice is shorter. The frame count should be `ceil(voice_seconds × 30)` so the picture is never
shorter than the voice. `+faststart` puts the index first (YouTube "Fast Start").

### Checks the pipeline should run on every film (`REQ-PROD-47`)

- `ffprobe` on `final.mp4`: one H.264 High `yuv420p` stream at 1080 × 1920, 30/1 fps, frame count
  equal to the frames rendered; one AAC stream at 48 kHz; duration within one frame of the
  expected; the `moov` box before `mdat`.
- Keyframes at every chunk start (decode one frame either side of each seam and compare with the
  PNGs drawn for those frame numbers: they should match within encoder noise).
- One frame drawn both mid-run and by a fresh Chrome is identical (benchmark's time-only rule).
- Sync: the voice's beat times (from the timeline) against the frame numbers that show each beat;
  any offset above one frame fails.

### What was tested tonight, and how

On 2026-12-04, ffmpeg 9.0.1 (Homebrew, macOS, arm64): 60 synthetic PNG frames (1080 × 1920, from
ffmpeg's `testsrc2`), encoded as two 30-frame chunks with the chunk command above, joined with the
concat command, and muxed with a 2.0 s and a 1.7 s sine-wave WAV. Results from `ffprobe`: both
chunks and the result H.264 High, `yuv420p`, 1080 × 1920, 30/1, time base 1/15360; the joined file
had 60 frames and 2.000 s; keyframes (I) at frames 0, 15, 30, 45; audio AAC-LC 48 kHz; the `moov`
box at byte 36, before `mdat`. With the 1.7 s voice, `apad` gave audio 1.984 s against video
2.000 s (within one AAC frame). Not tested: real rendered frames, the Linux worker image's
ffmpeg build, playback on phones, upload to either platform.
