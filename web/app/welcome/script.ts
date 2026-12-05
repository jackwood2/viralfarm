// The landing page's script: scene paging, the playhead and the scene transitions. It touches only the page's own markup.
export const LANDING_SCRIPT = `(function () {
    // Captions land word by word: one word every 8 frames at 30 fps, each settling from 1.28x over about 3 frames.
    var FPS = 30, GAP = 8;
    var reduce = window.matchMedia("(prefers-reduced-motion: reduce)");

    function split(el) {
      var words = [];
      (function wrap(node) {
        Array.prototype.slice.call(node.childNodes).forEach(function (n) {
          if (n.nodeType === 3) {
            var frag = document.createDocumentFragment();
            n.textContent.split(/(\\s+)/).forEach(function (part) {
              if (!part.trim()) { frag.append(part); return; }
              var s = document.createElement("span");
              s.className = "cw-word"; s.textContent = part; s.setAttribute("aria-hidden", "true");
              frag.append(s); words.push(s);
            });
            n.replaceWith(frag);
          } else if (n.nodeType === 1) wrap(n);
        });
      })(el);
      el.classList.add("is-split");
      el._words = words;
      return words;
    }

    function hide(el) {
      if (reduce.matches) return;
      cancelAnimationFrame(el._raf || 0);
      el._words.forEach(function (w) { w.style.opacity = 0; w.style.transform = ""; });
      el.classList.add("is-waiting");
      el._played = false;
    }

    function land(el) {
      if (el._played) return;
      el._played = true;
      el.classList.remove("is-waiting");
      var words = el._words;
      if (reduce.matches) { words.forEach(function (w) { w.style.opacity = 1; w.style.transform = ""; }); return; }
      var t0 = performance.now();
      var tick = function (now) {
        var frame = ((now - t0) / 1000) * FPS;
        var done = true;
        words.forEach(function (w, i) {
          var t = frame - i * GAP;
          if (t < 0) { w.style.opacity = 0; done = false; return; }
          w.style.opacity = Math.min(1, t / 2);
          w.style.transform = "scale(" + (1 + 0.28 * Math.exp(-t / 3)).toFixed(3) + ")";
          if (t < 20) done = false;
        });
        if (!done) el._raf = requestAnimationFrame(tick);
        else words.forEach(function (w) { w.style.transform = ""; });
      };
      el._raf = requestAnimationFrame(tick);
    }

    var caps = Array.prototype.slice.call(document.querySelectorAll("[data-land]"));
    caps.forEach(function (c) { split(c); hide(c); });

    if ("IntersectionObserver" in window) {
      var io = new IntersectionObserver(function (entries) {
        entries.forEach(function (e) {
          var cap = e.target.querySelector("[data-land]");
          if (!cap) return;
          if (e.intersectionRatio >= 0.55) land(cap);
          else if (!e.isIntersecting) hide(cap);
        });
      }, { threshold: [0, 0.55] });
      caps.forEach(function (c) { io.observe(c.closest("section")); });
    } else {
      caps.forEach(land);
    }


    // Scene transitions: play when a scene enters from below, cut when it enters from above
    var scenes = Array.prototype.slice.call(document.querySelectorAll(".scene[data-tx]"));
    function cut(s, fn) { s.classList.add("is-cut"); fn(); requestAnimationFrame(function () { requestAnimationFrame(function () { s.classList.remove("is-cut"); }); }); }
    if (!reduce.matches && "IntersectionObserver" in window) {
      document.documentElement.classList.add("tx");
      // Direction of the last scroll: forward plays the edit, backward cuts
      var lastY = window.scrollY, dir = 0;
      window.addEventListener("scroll", function () { var y = window.scrollY; if (y !== lastY) { dir = y > lastY ? 1 : -1; lastY = y; } }, { passive: true });
      var tio = new IntersectionObserver(function (entries) {
        entries.forEach(function (e) {
          var s = e.target, below = e.boundingClientRect.top > 0;
          if (e.isIntersecting && e.intersectionRatio >= 0.3) {
            if (s.classList.contains("is-in")) return;
            if (dir > 0) s.classList.add("is-in");
            else cut(s, function () { s.classList.add("is-in"); });
          } else if (!e.isIntersecting && below && s.classList.contains("is-in")) {
            cut(s, function () { s.classList.remove("is-in"); });
          }
        });
      }, { threshold: [0, 0.3] });
      scenes.forEach(function (s) { tio.observe(s); });
    }

    // Scene paging for mouse and trackpad: one deliberate scroll moves one scene.
    // CSS snap alone snapped small flicks back and let big ones stop between scenes.
    // Touch keeps native mandatory snap, which already feels right on phones.
    var pages = Array.prototype.slice.call(document.querySelectorAll(".scene"));
    var fine = window.matchMedia("(pointer: fine)");
    var target = 0, lockUntil = 0, animEnd = 0, lastWheel = 0, acc = 0;
    function nearest() {
      var mid = window.scrollY + window.innerHeight / 2, idx = 0;
      pages.forEach(function (s, k) { if (s.offsetTop <= mid) idx = k; });
      return idx;
    }
    // While a page turn is still moving, count from where it is heading
    function base() { return performance.now() < animEnd ? target : nearest(); }
    function go(i) {
      target = Math.max(0, Math.min(pages.length - 1, i));
      lockUntil = performance.now() + (reduce.matches ? 250 : 750);
      animEnd = performance.now() + 1200;
      window.scrollTo({ top: pages[target].offsetTop, behavior: reduce.matches ? "auto" : "smooth" });
    }
    window.addEventListener("scrollend", function () { if (Math.abs(window.scrollY - pages[target].offsetTop) < 2) animEnd = 0; });
    function pagingOn() { return fine.matches && window.innerHeight >= 620; }
    window.addEventListener("wheel", function (e) {
      if (!pagingOn() || e.ctrlKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      e.preventDefault();
      var now = performance.now(), gap = now - lastWheel;
      lastWheel = now;
      if (now < lockUntil) {
        // Trackpad momentum keeps firing after a swipe: hold the lock while it streams
        if (gap < 120) lockUntil = Math.max(lockUntil, now + 120);
        return;
      }
      if (gap > 200) acc = 0;
      acc += e.deltaY;
      if (Math.abs(acc) >= 24) { go(base() + (acc > 0 ? 1 : -1)); acc = 0; }
    }, { passive: false });
    window.addEventListener("keydown", function (e) {
      if (!pagingOn() || e.altKey || e.ctrlKey || e.metaKey) return;
      var el = document.activeElement;
      if (el && (el.tagName === "TEXTAREA" || el.tagName === "INPUT" || el.isContentEditable)) return;
      var from = base(), to = null;
      if (e.key === "ArrowDown" || e.key === "PageDown" || (e.key === " " && !e.shiftKey)) to = from + 1;
      else if (e.key === "ArrowUp" || e.key === "PageUp" || (e.key === " " && e.shiftKey)) to = from - 1;
      else if (e.key === "Home") to = 0;
      else if (e.key === "End") to = pages.length - 1;
      if (to === null) return;
      e.preventDefault();
      go(to);
    });

    // Voice track: a fixed waveform drawn from code
    var wave = document.getElementById("wave");
    if (wave) {
      var ns = "http://www.w3.org/2000/svg", out = "";
      for (var i = 0; i < 75; i++) {
        var a = Math.abs(Math.sin(i * 0.61) * 0.6 + Math.sin(i * 0.23 + 1) * 0.4);
        var gap = (i % 19 === 18) ? 0.08 : 1;
        var h = Math.max(2, Math.round(30 * a * gap));
        out += '<rect x="' + (i * 4) + '" y="' + ((32 - h) / 2) + '" width="2" height="' + h + '" rx="1"/>';
      }
      wave.innerHTML = out;
    }

    // Scroll is the playhead
    var bar = document.getElementById("ph-bar"), time = document.getElementById("ph-time");
    var inside = document.getElementById("inside"), tracks = document.getElementById("tracks"), solo = document.getElementById("solo-progress");
    var clips = Array.prototype.slice.call(document.querySelectorAll(".lane.pics svg"));
    var LENGTH = 40, queued = false;
    function fmt(s) { s = Math.floor(s); return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0"); }
    function update() {
      queued = false;
      var max = document.documentElement.scrollHeight - window.innerHeight;
      var p = max > 0 ? Math.min(1, Math.max(0, window.scrollY / max)) : 0;
      bar.style.transform = "scaleX(" + p.toFixed(4) + ")";
      time.textContent = fmt(p * LENGTH) + " / " + fmt(LENGTH);
      var r = inside.getBoundingClientRect();
      var q = Math.min(1, Math.max(0, (window.innerHeight - r.top) / (window.innerHeight + r.height)));
      tracks.style.setProperty("--p", q.toFixed(4));
      solo.style.transform = "scaleX(" + q.toFixed(4) + ")";
      var on = Math.min(clips.length - 1, Math.floor(q * clips.length));
      clips.forEach(function (c, i) { c.classList.toggle("is-on", i === on); });
    }
    window.addEventListener("scroll", function () { if (!queued) { queued = true; requestAnimationFrame(update); } }, { passive: true });
    window.addEventListener("resize", update);
    update();
  })();`;
