// The landing page's markup, ported from the design system prototype (no inline styles, no inline handlers).
// It is fixed text written by us, never anything a visitor sent, so it is set as HTML.
export const LANDING_MARKUP = `<header class="top" data-theme="stage">
  <a class="cw-wordmark" href="#make" aria-label="Clipwell, back to the start">
    <svg viewBox="-4 -6 42 72" aria-hidden="true">
      <defs>
        <mask id="hm-t" maskUnits="userSpaceOnUse" x="-10" y="-10" width="60" height="80"><rect x="-10" y="-10" width="60" height="80" fill="#fff"/><path d="M12 21 L25.5 30 L12 39 Z" fill="#000"/></mask>
        <clipPath id="hm-l"><rect x="-10" y="-10" width="25.6" height="80"/></clipPath>
        <clipPath id="hm-r"><rect x="18" y="-10" width="30" height="80"/></clipPath>
      </defs>
      <g transform="rotate(-12 17 30)">
        <g transform="translate(0 3)"><g clip-path="url(#hm-l)"><rect width="34" height="60" rx="7" fill="#ECEAF2" mask="url(#hm-t)"/></g></g>
        <g transform="translate(0 -3)"><g clip-path="url(#hm-r)"><rect width="34" height="60" rx="7" fill="#6E4BFF" mask="url(#hm-t)"/></g></g>
      </g>
    </svg>
    <span aria-hidden="true">clipwell<span class="cw-wordmark-dot"></span></span>
  </a>
  <div class="cw-playhead" aria-hidden="true"><div class="cw-playhead-bar"><i id="ph-bar"></i></div><time id="ph-time">0:00 / 0:40</time></div>
  <a class="cw-btn is-text" href="/sign-in">Log in</a>
</header>

<nav class="cw-rail page-rail" aria-label="Page">
  <a class="cw-rail-item" href="#make"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>Make</a>
  <a class="cw-rail-item" href="#formats"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="12" rx="2"/><rect x="14" y="9" width="7" height="12" rx="2"/></svg>Formats</a>
  <a class="cw-rail-item" href="#pricing"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8Z"/><circle cx="7.5" cy="7.5" r="1.5"/></svg>Pricing</a>
</nav>

<main>

<!-- 1. Opening: the idea box -->
<section class="cw-scene scene" id="make" data-theme="stage" aria-label="Make a video">
  <div class="band" aria-hidden="true">
    <div class="floor"></div>
    <div class="art">
      <svg class="cw-figure" viewBox="0 0 200 200">
  <circle class="orbit" cx="100" cy="100" r="92"/>
  <!-- drapery: chest lit, folds cut in the darker tones -->
  <path class="s2" d="M34 200C40 176 64 164 92 162L138 162C162 164 178 178 184 200Z"/>
  <path class="s1" d="M34 200C40 176 64 164 92 162L104 162L86 200Z"/>
  <path class="s3" d="M138 162C156 164 170 172 178 186L150 200L132 200Z"/>
  <path class="s3" d="M98 172L120 168L104 200L92 200Z"/>
  <path class="s1" d="M120 168L138 165L118 200L104 200Z"/>
  <!-- neck -->
  <path class="s1" d="M92 134L96 166L134 166L130 128Z"/>
  <path class="s2" d="M112 132L114 166L134 166L130 128Z"/>
  <path class="s3" d="M98 143L114 139L113 152Z"/>
  <!-- head in profile, facing left -->
  <path class="s1" d="M106 40C88 40 79 50 77 62L74 80L64 103L72 107L71 112L74 116L72 120L76 125L74 133C76 139 83 142 92 143L114 140C122 132 132 124 140 114C146 104 149 94 149 82C149 56 130 40 106 40Z"/>
  <!-- shadow side of the skull and jaw -->
  <path class="s2" d="M114 74C126 76 136 86 140 100C140 108 138 114 136 118C130 126 122 134 114 140L108 140C112 128 112 112 110 98Z"/>
  <!-- ear -->
  <path class="s1" d="M112 88C120 86 124 94 123 102C122 110 116 114 112 110Z"/>
  <path class="s3" d="M114 94C118 94 119 100 118 104C116 104 115 100 114 94Z"/>
  <!-- brow, eye, mouth -->
  <path class="s2" d="M75 78C81 74 90 74 96 78L96 81C90 79 82 79 76 82Z"/>
  <path class="s3" d="M77 88C81 85 87 85 91 88C87 90 81 90 77 88Z"/>
  <path class="s2" d="M72 112L80 113L79 115L72 115Z"/>
  <!-- hair: carved locks under a laurel wreath -->
  <path class="s3" d="M77 70C76 52 92 38 112 38C136 38 152 56 151 82C151 96 148 106 142 116a5 5 0 0 1 -8 -2a5 5 0 0 1 -6 -6a5 5 0 0 1 -2 -8a5 5 0 0 1 -4 -8a5 5 0 0 1 -2 -8a5 5 0 0 1 -6 -6a5 5 0 0 1 -8 -2a5 5 0 0 1 -8 -2a5 5 0 0 1 -8 -2a5 5 0 0 1 -8 -2Z"/>
  <path class="l2" stroke-width="2.5" stroke-linecap="round" d="M88 66C92 62 98 61 102 63M106 68C110 64 116 64 120 67M124 76C128 74 132 76 134 80M136 92C140 92 143 96 144 100M86 50C90 46 96 44 102 45M124 44C132 46 140 52 144 60"/>
  <!-- laurel: pairs of leaves along the crown -->
  <g class="s2">
    <ellipse cx="86" cy="60" rx="7" ry="2.8" transform="rotate(-18 86 60)"/>
    <ellipse cx="98" cy="55" rx="7" ry="2.8" transform="rotate(-10 98 55)"/>
    <ellipse cx="110" cy="54" rx="7" ry="2.8" transform="rotate(4 110 54)"/>
    <ellipse cx="122" cy="57" rx="7" ry="2.8" transform="rotate(20 122 57)"/>
    <ellipse cx="132" cy="64" rx="7" ry="2.8" transform="rotate(38 132 64)"/>
    <ellipse cx="139" cy="74" rx="7" ry="2.8" transform="rotate(58 139 74)"/>
  </g>
  <g class="s1">
    <ellipse cx="92" cy="62" rx="6" ry="2.4" transform="rotate(14 92 62)"/>
    <ellipse cx="104" cy="60" rx="6" ry="2.4" transform="rotate(22 104 60)"/>
    <ellipse cx="116" cy="61" rx="6" ry="2.4" transform="rotate(34 116 61)"/>
    <ellipse cx="127" cy="66" rx="6" ry="2.4" transform="rotate(48 127 66)"/>
  </g>
  <!-- wreath ribbon at the nape -->
  <path class="s2" d="M140 80C146 86 150 96 150 108L144 120L140 104Z"/>
</svg>
    </div>
  </div>
  <div class="copy">
    <h1 class="cw-caption is-xl boxed" data-land aria-label="Type one idea. Get a 40-second video.">Type one idea. Get a <em>40-second video.</em></h1>
    <form class="cw-prompt" action="/sign-up" method="get">
      <label for="idea-1">Your idea</label>
      <textarea id="idea-1" name="idea" rows="1" placeholder="Type an idea for a video"></textarea>
      <button class="cw-btn is-primary" type="submit">Make it</button>
    </form>
    <p class="note">Free to start.</p>
  </div>
</section>

<!-- 2. Formats: a fan of three Frames on solid ultraviolet -->
<section class="cw-scene scene is-uv" id="formats" data-tx data-theme="stage" aria-label="Formats">
  <div class="fan">
    <article class="cw-frame is-small f-left" data-theme="history" aria-label="History video: This emperor declared war on the ocean.">
      <div class="cw-frame-top"><span class="cw-label">The Daily Discovery</span><svg class="cw-frame-sound" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5 6 9H3v6h3l5 4V5Z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13"/></svg></div>
      <div class="cw-frame-art">
        <svg class="cw-figure" viewBox="0 0 200 200" width="78%" aria-hidden="true">
  <path class="s3" d="M20 128q5.0 -4 10.0 0t10.0 0q5.0 -4 10.0 0t10.0 0q5.0 -4 10.0 0t10.0 0q5.0 -4 10.0 0t10.0 0q5.0 -4 10.0 0t10.0 0q5.0 -4 10.0 0t10.0 0q5.0 -4 10.0 0t10.0 0q5.0 -4 10.0 0t10.0 0V170H20Z"/><path class="s2" d="M20 140q8.0 -4 16.0 0t16.0 0q8.0 -4 16.0 0t16.0 0q8.0 -4 16.0 0t16.0 0q8.0 -4 16.0 0t16.0 0q8.0 -4 16.0 0t16.0 0V170H20Z"/><path class="s3" d="M20 150q4.0 -3 8.0 0t8.0 0q4.0 -3 8.0 0t8.0 0q4.0 -3 8.0 0t8.0 0q4.0 -3 8.0 0t8.0 0q4.0 -3 8.0 0t8.0 0q4.0 -3 8.0 0t8.0 0q4.0 -3 8.0 0t8.0 0q4.0 -3 8.0 0t8.0 0q4.0 -3 8.0 0t8.0 0q4.0 -3 8.0 0t8.0 0V170H20Z"/>
  <path class="s2" d="M20 162C50 154 80 156 110 162C140 168 160 166 180 160V180H20Z"/>
  <path class="s1" d="M20 170C50 162 84 164 112 170C140 176 160 174 180 170V180H20Z"/>
  <path class="s1" d="M52 178L40 176.2A12 12 0 0 1 64 176.2Z"/><path class="l2" stroke-width="1.8" stroke-linecap="round" d="M52 178L43.2 170.7 M52 178L48.1 167.3 M52 178L53.9 166.8 M52 178L59.3 169.2"/><path class="s2" d="M47.8 178H56.2L54.4 181.6H49.6Z"/>
  <path class="s1" d="M76 181L68 179.8A8 8 0 0 1 84 179.8Z"/><path class="l2" stroke-width="1.8" stroke-linecap="round" d="M76 181L70.1 176.1 M76 181L73.4 173.9 M76 181L77.3 173.6 M76 181L80.9 175.1"/><path class="s2" d="M73.2 181H78.8L77.6 183.4H74.4Z"/>
  <rect x="95" y="58" width="4" height="116" class="s3"/>
  <rect x="97" y="58" width="2" height="116" class="s2"/>
  <rect x="72" y="76" width="50" height="4" class="s3"/>
  <path class="s1" d="M76 80H100V114H76Z"/><path class="s2" d="M100 80H118V114H100Z"/>
  <path class="s3" d="M76 114a3 3 0 0 0 6 0a3 3 0 0 0 6 0a3 3 0 0 0 6 0a3 3 0 0 0 6 0a3 3 0 0 0 6 0a3 3 0 0 0 6 0a3 3 0 0 0 6 0V118H76Z"/>
  <circle cx="97" cy="96" r="8" class="l3" stroke-width="2.5"/>
  <rect x="88" y="54" width="18" height="5" class="s2"/>
  <path class="s1" d="M97 50L70 26L76 24L84 30L84 22L90 30L90 20L97 36Z"/>
  <path class="s2" d="M97 50L124 26L118 24L110 30L110 22L104 30L104 20L97 36Z"/>
  <ellipse cx="97" cy="46" rx="6" ry="9" class="s1"/>
  <path class="s2" d="M97 37A6 9 0 0 1 97 55Z"/>
  <path class="s1" d="M92 36C92 30 96 28 99 30L91 34Z"/>
  <path class="s3" d="M90 33L86 35L91 36Z"/>
</svg>
      </div>
      <div class="cw-frame-caption"><span class="cw-chapter is-s">54 AD</span><p class="cw-caption">This emperor declared war on <em>the ocean.</em></p></div>
      <div class="cw-rail" aria-hidden="true">
        <span class="cw-rail-item"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 14c1.5-1.5 3-3.2 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.8 0-3 .5-4.5 2-1.5-1.5-2.7-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4 3 5.5l7 7Z"/></svg>24.8k</span>
        <span class="cw-rail-item"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/></svg>312</span>
        <span class="cw-rail-item"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2Z"/></svg></span>
      </div>
      <div class="cw-frame-handle" aria-hidden="true"><span class="cw-avatar">d</span><div><b>@daily.discovery</b><span>Original stories. A new perspective.</span></div></div>
      <div class="cw-frame-progress"><i class="is-p42"></i></div>
    </article>

    <article class="cw-frame f-mid" data-theme="myth" aria-label="Myth video: This myth is busted.">
      <div class="cw-frame-top"><span class="cw-label">Roblox Myth Busters</span><svg class="cw-frame-sound" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5 6 9H3v6h3l5 4V5Z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13"/></svg></div>
      <div class="cw-frame-art">
        <svg class="cw-figure" viewBox="0 0 200 200" width="80%" aria-hidden="true">
  <path class="s1" d="M22 142L62 122.0L102 142L62 162.0Z"/><path class="s2" d="M22 142L62 162.0L62 184.0L22 164Z"/><path class="s3" d="M102 142L62 162.0L62 184.0L102 164Z"/>
  <path class="s1" d="M120 108L148 94.0L176 108L148 122.0Z"/><path class="s2" d="M120 108L148 122.0L148 138.0L120 124Z"/><path class="s3" d="M176 108L148 122.0L148 138.0L176 124Z"/>
  <path class="l1" stroke-width="2.5" stroke-linecap="round" stroke-dasharray="1 8" d="M70 132C84 70 128 56 146 100"/>
  <g transform="rotate(18 106 78)">
    <rect x="96" y="62" width="20" height="34" rx="10" class="s1"/>
    <path class="s2" d="M106 62a10 10 0 0 1 10 10V86a10 10 0 0 1 -10 10Z"/>
    <rect x="99" y="70" width="10" height="5" rx="2.5" class="s3"/>
  </g>
  <ellipse cx="62" cy="142" rx="12" ry="5" class="s2"/>
</svg>
      </div>
      <div class="cw-frame-caption"><span class="cw-chapter is-s">Myth #027</span><p class="cw-caption">This myth is <em>busted.</em></p></div>
      <div class="cw-rail" aria-hidden="true">
        <span class="cw-rail-item"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 14c1.5-1.5 3-3.2 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.8 0-3 .5-4.5 2-1.5-1.5-2.7-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4 3 5.5l7 7Z"/></svg>18.2k</span>
        <span class="cw-rail-item"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/></svg>96</span>
        <span class="cw-rail-item"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2Z"/></svg></span>
      </div>
      <div class="cw-frame-handle" aria-hidden="true"><span class="cw-avatar">m</span><div><b>@myth.tested</b><span>Tested so you don't have to.</span></div></div>
      <div class="cw-frame-progress"><i class="is-p68"></i></div>
    </article>

    <article class="cw-frame is-small f-right" data-theme="stats" aria-label="Stats video: Let's talk numbers.">
      <div class="cw-frame-top"><span class="cw-label">Stat Battles</span><svg class="cw-frame-sound" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5 6 9H3v6h3l5 4V5Z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13"/></svg></div>
      <div class="cw-frame-art is-low">
        <div class="bars" aria-hidden="true">
          <div><span>Messi</span><b>91</b><i class="is-w100"></i></div>
          <div><span>Ronaldo</span><b>69</b><i class="is-w76"></i></div>
        </div>
      </div>
      <div class="cw-frame-caption"><span class="cw-chapter is-s">Chances created</span><p class="cw-caption">Let's talk <em>numbers.</em></p></div>
      <div class="cw-rail" aria-hidden="true">
        <span class="cw-rail-item"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 14c1.5-1.5 3-3.2 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.8 0-3 .5-4.5 2-1.5-1.5-2.7-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4 3 5.5l7 7Z"/></svg>9.1k</span>
        <span class="cw-rail-item"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/></svg>204</span>
      </div>
      <div class="cw-frame-handle" aria-hidden="true"><span class="cw-avatar">s</span><div><b>@stat.battles</b><span>The numbers settle it.</span></div></div>
      <div class="cw-frame-progress"><i class="is-p20"></i></div>
    </article>
  </div>
  <div class="copy">
    <h2 class="cw-caption is-l boxed" data-land aria-label="History, myths, stat battles or your own story.">History, myths, stat battles or <em>your own story.</em></h2>
  </div>
</section>

<!-- 3. Inside a video: one idea becomes script, voice and picture -->
<section class="cw-scene scene" id="inside" data-tx data-theme="history" aria-label="A finished video">
  <div class="solo">
    <article class="cw-frame" data-theme="history" aria-label="History video: This lighthouse guided ships for 1,500 years.">
      <div class="cw-frame-top"><span class="cw-label">The Daily Discovery</span><svg class="cw-frame-sound" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5 6 9H3v6h3l5 4V5Z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13"/></svg></div>
      <div class="cw-frame-art">
        <svg class="cw-figure" viewBox="0 0 200 200" width="78%" aria-hidden="true">
  <path class="s3" d="M20 162q5.0 -5 10.0 0t10.0 0q5.0 -5 10.0 0t10.0 0q5.0 -5 10.0 0t10.0 0q5.0 -5 10.0 0t10.0 0q5.0 -5 10.0 0t10.0 0q5.0 -5 10.0 0t10.0 0q5.0 -5 10.0 0t10.0 0q5.0 -5 10.0 0t10.0 0V200H20Z"/>
  <path class="s2" d="M20 176q8.0 -4 16.0 0t16.0 0q8.0 -4 16.0 0t16.0 0q8.0 -4 16.0 0t16.0 0q8.0 -4 16.0 0t16.0 0q8.0 -4 16.0 0t16.0 0V200H20Z"/>
  <path class="s3" d="M20 188q4.0 -3 8.0 0t8.0 0q4.0 -3 8.0 0t8.0 0q4.0 -3 8.0 0t8.0 0q4.0 -3 8.0 0t8.0 0q4.0 -3 8.0 0t8.0 0q4.0 -3 8.0 0t8.0 0q4.0 -3 8.0 0t8.0 0q4.0 -3 8.0 0t8.0 0q4.0 -3 8.0 0t8.0 0q4.0 -3 8.0 0t8.0 0V200H20Z"/>
  <path class="s1" d="M56 172L70 150L100 150L96 172Z"/><path class="s2" d="M96 172L100 150L130 150L146 172Z"/>
  <path class="s3" d="M120 172L130 150L146 172Z"/>
  <rect x="74" y="94" width="30" height="58" class="s1"/><rect x="104" y="94" width="22" height="58" class="s2"/>
  <g class="s3"><rect x="84" y="106" width="6" height="10"/><rect x="84" y="126" width="6" height="10"/><rect x="112" y="106" width="5" height="10"/><rect x="112" y="126" width="5" height="10"/></g>
  <rect x="70" y="88" width="34" height="6" class="s1"/><rect x="104" y="88" width="26" height="6" class="s2"/>
  <path class="s1" d="M83 88L87 60L100 60L100 88Z"/><path class="s2" d="M100 88L100 60L111 60L117 88Z"/>
  <g class="s3"><rect x="92" y="68" width="4" height="12"/><rect x="104" y="68" width="4" height="12"/></g>
  <rect x="80" y="55" width="20" height="5" class="s1"/><rect x="100" y="55" width="20" height="5" class="s2"/>
  <rect x="90" y="38" width="10" height="17" class="s1"/><rect x="100" y="38" width="10" height="17" class="s2"/>
  <g class="s3"><rect x="94" y="41" width="2" height="12"/><rect x="104" y="41" width="2" height="12"/></g>
  <rect x="88" y="35" width="24" height="3" class="s3"/>
  <path class="s1" d="M100 14C106 22 108 28 106 33C104 35 96 35 94 33C92 28 94 22 100 14Z"/>
  <path class="s2" d="M100 22C103 26 104 30 102 33L98 33C96 30 97 26 100 22Z"/>
  <path class="s2" d="M150 166L178 166L172 173L154 173Z"/>
  <path class="s1" d="M163 140L163 163L150 163Z"/><path class="s2" d="M165 144L165 163L176 163Z"/>
  <rect x="163" y="138" width="2" height="28" class="s3"/>
</svg>
      </div>
      <div class="cw-frame-caption"><span class="cw-chapter is-s">280 BC</span><p class="cw-caption">This lighthouse guided ships for <em>1,500 years.</em></p></div>
      <div class="cw-rail" aria-hidden="true">
        <span class="cw-rail-item"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 14c1.5-1.5 3-3.2 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.8 0-3 .5-4.5 2-1.5-1.5-2.7-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4 3 5.5l7 7Z"/></svg>24.8k</span>
        <span class="cw-rail-item"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/></svg>312</span>
        <span class="cw-rail-item"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2Z"/></svg></span>
      </div>
      <div class="cw-frame-handle" aria-hidden="true"><span class="cw-avatar">d</span><div><b>@daily.discovery</b><span>Original stories. A new perspective.</span></div></div>
      <div class="cw-frame-progress"><i id="solo-progress"></i></div>
    </article>
  </div>
  <div class="side">
    <figure class="tracks" id="tracks" role="img" aria-label="The video's timeline: a script track, a voice track and a picture track.">
      <div class="ruler" aria-hidden="true"></div>
      <div class="track"><span>Script</span><div class="lane script"><i class="is-f22"></i><i class="is-f30"></i><i class="is-f14"></i><i class="is-f26"></i></div></div>
      <div class="track"><span>Voice</span><div class="lane voice"><svg id="wave" viewBox="0 0 300 32" preserveAspectRatio="none"></svg></div></div>
      <div class="track"><span>Picture</span><div class="lane pics">
        <svg class="cw-figure" viewBox="0 0 120 40" preserveAspectRatio="xMidYMid slice"><rect class="s3" width="120" height="40"/><rect class="s1" x="54" y="12" width="12" height="28"/><rect class="s2" x="60" y="12" width="6" height="28"/><rect class="s1" x="56" y="5" width="8" height="7"/></svg>
        <svg class="cw-figure" viewBox="0 0 120 40" preserveAspectRatio="xMidYMid slice"><rect class="s3" width="120" height="40"/><path class="s2" d="M0 24c15-6 25 6 40 0s25-6 40 0 25 6 40 0v16H0Z"/><path class="s1" d="M0 31c15-5 25 5 40 0s25-5 40 0 25 5 40 0v9H0Z"/></svg>
        <svg class="cw-figure" viewBox="0 0 120 40" preserveAspectRatio="xMidYMid slice"><rect class="s3" width="120" height="40"/><rect class="s2" x="30" y="12" width="8" height="28"/><rect class="s2" x="56" y="8" width="8" height="32"/><rect class="s2" x="82" y="12" width="8" height="28"/><rect class="s1" x="30" y="12" width="4" height="28"/><rect class="s1" x="56" y="8" width="4" height="32"/><rect class="s1" x="82" y="12" width="4" height="28"/></svg>
        <svg class="cw-figure" viewBox="0 0 120 40" preserveAspectRatio="xMidYMid slice"><rect class="s3" width="120" height="40"/><rect class="s2" y="30" width="120" height="10"/><path class="s1" d="M60 8V27H46Z"/><path class="s2" d="M62 12V27H72Z"/><path class="s1" d="M44 28H76L72 33H48Z"/></svg>
      </div></div>
      <b class="tl-head" aria-hidden="true"></b>
    </figure>
    <div class="copy">
      <h2 class="cw-caption is-l" data-land aria-label="A finished video, ready to post.">A finished video, <em>ready to post.</em></h2>
    </div>
  </div>
</section>

<!-- 4. Pricing: placeholders, said plainly -->
<section class="cw-scene scene" id="pricing" data-tx data-theme="stats" aria-label="Pricing">
  <dl class="plans">
    <div><dt>Free</dt><dd>£0</dd></div>
    <div><dt>Paid plans</dt><dd class="unset">Price not set yet</dd></div>
  </dl>
  <div class="copy">
    <h2 class="cw-caption is-l" data-land aria-label="Make your first videos for free.">Make your first videos <em>for free.</em></h2>
    <a class="cw-btn is-primary" href="/sign-up">Start free</a>
  </div>
  <!-- The footer is the last scene's end bar, so it is always on screen with it -->
  <footer class="foot" role="contentinfo">
    <a class="cw-wordmark" href="#make" aria-label="Clipwell, back to the start">
      <svg viewBox="-4 -6 42 72" aria-hidden="true">
        <defs>
          <mask id="fm-t" maskUnits="userSpaceOnUse" x="-10" y="-10" width="60" height="80"><rect x="-10" y="-10" width="60" height="80" fill="#fff"/><path d="M12 21 L25.5 30 L12 39 Z" fill="#000"/></mask>
          <clipPath id="fm-l"><rect x="-10" y="-10" width="25.6" height="80"/></clipPath>
          <clipPath id="fm-r"><rect x="18" y="-10" width="30" height="80"/></clipPath>
        </defs>
        <g transform="rotate(-12 17 30)">
          <g transform="translate(0 3)"><g clip-path="url(#fm-l)"><rect width="34" height="60" rx="7" fill="#ECEAF2" mask="url(#fm-t)"/></g></g>
          <g transform="translate(0 -3)"><g clip-path="url(#fm-r)"><rect width="34" height="60" rx="7" fill="#6E4BFF" mask="url(#fm-t)"/></g></g>
        </g>
      </svg>
      <span aria-hidden="true">clipwell<span class="cw-wordmark-dot"></span></span>
    </a>
    <p>Earnings are never guaranteed.</p>
    <nav aria-label="Footer">
      <a href="#pricing">Pricing</a>
      <a href="/sign-in">Log in</a>
      <a href="/privacy">Privacy</a>
      <a href="/terms">Terms</a>
    </nav>
  </footer>
</section>


</main>`;
