/* Motion and gesture primitives for the TRIPOD app.
 *
 * Springs use Apple's two designer parameters from "Designing Fluid Interfaces" (WWDC 2018):
 * damping ratio (1 = no overshoot) and response (seconds, not a duration). A spring keeps its
 * current value and velocity, so a new target or a grab mid-flight continues from what is on
 * screen instead of jumping. Gestures hand their release velocity to the spring, project
 * momentum to choose where to land, and rubber-band past their limits. */
(function () {
'use strict';

var mqMotion = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
function reduced() { return !!mqMotion.matches; }

// ------------------------------------------------------------------ spring
function Spring(onUpdate, opt) {
  opt = opt || {};
  this.x = opt.from || 0;
  this.v = 0;
  this.target = this.x;
  this.response = opt.response || 0.35;
  this.damping = opt.damping == null ? 1 : opt.damping;
  this.eps = opt.eps || 0.5;
  this.onUpdate = onUpdate;
  this.onRest = null;
  this.raf = 0;
  this.last = 0;
  this._tick = this._tick.bind(this);
}
Spring.prototype.running = function () { return this.raf !== 0; };
Spring.prototype.stop = function () {
  if (this.raf) cancelAnimationFrame(this.raf);
  this.raf = 0;
  this.onRest = null;
};
// Jump to a value (used while a finger drives it 1:1).
Spring.prototype.set = function (x) {
  this.stop();
  this.x = this.target = x;
  this.v = 0;
  this.onUpdate(x, true);
};
Spring.prototype.to = function (target, o) {
  o = o || {};
  if (o.response) this.response = o.response;
  if (o.damping != null) this.damping = o.damping;
  if (o.velocity != null) this.v = o.velocity;
  this.target = target;
  this.onRest = o.onRest || null;
  if (o.instant || reduced()) {
    var cb = this.onRest;
    this.stop();
    this.x = target;
    this.v = 0;
    this.onUpdate(target, true);
    if (cb) cb();
    return this;
  }
  if (!this.raf) {
    this.last = performance.now();
    this.raf = requestAnimationFrame(this._tick);
  }
  return this;
};
Spring.prototype._tick = function (now) {
  var dt = Math.min((now - this.last) / 1000, 1 / 30);
  this.last = now;
  if (dt > 0) {
    var w = 2 * Math.PI / this.response;
    var k = w * w;
    var c = 2 * this.damping * w; // = 4 * PI * damping / response
    var n = Math.ceil(dt / 0.004);
    var h = dt / n;
    for (var i = 0; i < n; i++) {
      this.v += (-k * (this.x - this.target) - c * this.v) * h;
      this.x += this.v * h;
    }
    if (Math.abs(this.x - this.target) < this.eps && Math.abs(this.v) < this.eps * 20) {
      var cb = this.onRest;
      this.x = this.target;
      this.v = 0;
      this.raf = 0;
      this.onRest = null;
      this.onUpdate(this.x, true);
      if (cb) cb();
      return;
    }
    this.onUpdate(this.x, false);
  }
  this.raf = requestAnimationFrame(this._tick);
};

// ------------------------------------------------------------------ gesture math
// Velocity from the last ~100 ms of samples, in px per second.
function Tracker() { this.s = []; }
Tracker.prototype.add = function (p, t) {
  this.s.push([p, t]);
  if (this.s.length > 10) this.s.shift();
};
Tracker.prototype.velocity = function (now) {
  var s = this.s;
  if (s.length < 2) return 0;
  var last = s[s.length - 1];
  if (now - last[1] > 90) return 0; // the finger stopped before lifting
  var i = s.length - 1;
  while (i > 0 && last[1] - s[i - 1][1] <= 100) i--;
  var first = s[i];
  var dt = last[1] - first[1];
  if (dt < 10) return 0;
  return (last[0] - first[0]) / dt * 1000;
};
// Where a flick would come to rest (Apple's sample code). 0.998 = scroll feel, 0.99 = snappier.
function project(v, rate) {
  rate = rate || 0.998;
  return (v / 1000) * rate / (1 - rate);
}
// Progressive resistance past a boundary.
function rubberband(over, dim, c) {
  c = c || 0.55;
  return (over * dim * c) / (dim + c * Math.abs(over));
}
function clamp(x, a, b) { return Math.max(a, Math.min(b, x)); }

// Haptics only where they mean something (Android; iOS Safari has no Vibration API).
function haptic(kind) {
  if (!navigator.vibrate || reduced()) return;
  try { navigator.vibrate(kind === 'err' ? [14, 70, 14] : kind === 'tick' ? 4 : 9); } catch (e) { /* ignore */ }
}

// ------------------------------------------------------------------ bottom sheet
/* A <dialog> that fills the viewport holds a scrim and the sheet. The sheet rises on a
 * critically damped spring, follows the finger 1:1 when dragged, and on release projects
 * the flick: past half its height it leaves downward with the finger's velocity, otherwise
 * it springs home. Grabbing it while it moves continues from the on-screen position. When
 * the form has unsaved input, dragging down resists and the scrim only nudges it. */
function Sheet(dlg, opt) {
  opt = opt || {};
  var sheet = dlg.querySelector('.sheet');
  var scrim = dlg.querySelector('.scrim');
  var body = dlg.querySelector('.db');
  var msgEl = dlg.querySelector('.dmsg');
  var H = 480;
  var closing = false;
  var gen = 0;
  var dirty = false;
  var drag = null;
  var suppressClickUntil = 0;
  var self = this;

  var sp = new Spring(function (y) {
    sheet.style.transform = 'translate3d(0,' + y.toFixed(2) + 'px,0)';
    scrim.style.opacity = clamp(1 - y / H, 0, 1).toFixed(3);
  }, { from: 0, eps: 0.4 });

  function measure() {
    var h = dlg.clientHeight - sheet.offsetTop;
    if (h > 40) H = h;
  }
  function updateScroll() {
    body.classList.toggle('scrolls', body.scrollHeight > body.clientHeight + 1);
  }
  function finish() {
    closing = false;
    drag = null;
    sheet.classList.remove('lifted');
    dlg.classList.remove('xfade', 'xin');
    if (dlg.open) dlg.close();
    if (opt.onClosed) opt.onClosed();
  }
  function nudge() {
    // Resist: a short push down that springs back, the way an unsaved sheet refuses to leave.
    if (reduced()) return;
    sp.to(0, { velocity: 520, damping: 0.55, response: 0.32 });
  }

  this.isOpen = function () { return dlg.open && !closing; };
  this.setDirty = function (d) { dirty = !!d; };
  this.msg = function (text, kind) {
    if (!msgEl) return;
    msgEl.textContent = text || '';
    msgEl.className = 'dmsg' + (kind ? ' ' + kind : '');
    msgEl.hidden = !text;
    if (text) {
      updateScroll();
      if (kind === 'err') haptic('err');
    }
  };
  this.open = function () {
    gen++;
    dirty = false;
    self.msg('');
    body.scrollTop = 0;
    var fresh = !dlg.open;
    if (fresh) {
      closing = false;
      if (dlg.showModal) dlg.showModal(); else dlg.setAttribute('open', '');
      measure();
      sp.set(H);
    } else {
      closing = false; // reopened mid-exit: continue from where it is
      measure();
    }
    updateScroll();
    if (reduced()) {
      // Gentle equivalent: a short cross-fade instead of a slide.
      sp.set(0);
      dlg.classList.add('xfade');
      if (fresh) {
        dlg.classList.remove('xin');
        void sheet.offsetWidth;
      }
      dlg.classList.add('xin');
      return;
    }
    sp.to(0, { damping: 1, response: 0.38 });
  };
  this.close = function (velocity) {
    if (!dlg.open || closing) return;
    closing = true;
    var g = gen;
    drag = null;
    var a = document.activeElement;
    if (a && sheet.contains(a) && a.blur) a.blur();
    if (reduced()) {
      dlg.classList.add('xfade');
      dlg.classList.remove('xin');
      setTimeout(function () { if (g === gen && closing) finish(); }, 190);
      return;
    }
    measure();
    sp.to(H + 24, {
      damping: 1, response: 0.3, velocity: velocity || 0,
      onRest: function () { if (g === gen && closing) finish(); }
    });
  };
  // Escape key or dismiss intent from outside the sheet.
  this.dismiss = function () {
    if (dirty) { nudge(); self.msg(opt.dirtyHint || '', 'info'); return; }
    self.close();
  };

  scrim.addEventListener('click', function () { self.dismiss(); });
  dlg.addEventListener('cancel', function (e) { e.preventDefault(); self.dismiss(); });
  dlg.addEventListener('input', function (e) { if (body.contains(e.target)) dirty = true; });
  window.addEventListener('resize', function () { if (dlg.open && !closing) { measure(); updateScroll(); } });

  // A drag that ended over a button must not also press it.
  sheet.addEventListener('click', function (e) {
    if (performance.now() < suppressClickUntil) { e.stopPropagation(); e.preventDefault(); }
  }, true);

  function listen(on) {
    var f = on ? 'addEventListener' : 'removeEventListener';
    window[f]('pointermove', move);
    window[f]('pointerup', release);
    window[f]('pointercancel', release);
  }
  sheet.addEventListener('pointerdown', function (e) {
    if (e.button) return;
    if (e.target.closest('input,select,textarea,label')) return;
    if (body.classList.contains('scrolls') && body.contains(e.target)) return;
    // A tap on a button must always reach the button, even while the sheet is still settling.
    // A second tap on a button of a sheet that is already leaving does nothing.
    var onControl = !!e.target.closest('button,a');
    if (closing && onControl) return;
    drag = { id: e.pointerId, x0: e.clientX, y0: e.clientY, start: sp.x, active: false, tr: new Tracker() };
    drag.tr.add(e.clientY, e.timeStamp);
    listen(true);
    if (closing || (sp.running() && !onControl)) {
      // Caught mid-flight: hold it where it is and let the finger take over.
      sp.stop();
      closing = false;
      gen++;
      drag.start = sp.x;
      drag.active = true;
      sheet.classList.add('lifted');
      try { sheet.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    }
  });
  function move(e) {
    if (!drag || e.pointerId !== drag.id) return;
    if (!drag.active) {
      var dx = e.clientX - drag.x0, dy = e.clientY - drag.y0;
      if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
      if (Math.abs(dx) > Math.abs(dy)) { drag = null; listen(false); return; }
      drag.active = true;
      sp.stop(); // if it was still settling, continue from what is on screen
      drag.start = sp.x;
      drag.y0 = e.clientY; // start 1:1 from here so the threshold does not show as a jump
      sheet.classList.add('lifted');
      try { sheet.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    }
    drag.tr.add(e.clientY, e.timeStamp);
    var raw = drag.start + (e.clientY - drag.y0);
    var y = raw < 0 ? -rubberband(-raw, H) : dirty ? rubberband(raw, H, 0.35) : raw;
    sp.set(y);
  }
  function release(e) {
    if (!drag || e.pointerId !== drag.id) return;
    var d = drag;
    drag = null;
    listen(false);
    sheet.classList.remove('lifted');
    if (!d.active) return;
    suppressClickUntil = performance.now() + 350;
    var v = e.type === 'pointercancel' ? 0 : d.tr.velocity(e.timeStamp);
    var y = sp.x;
    var landing = y + project(v, 0.998);
    if (!dirty && y > 0 && landing > H * 0.5) {
      haptic();
      self.close(v);
      return;
    }
    if (dirty && y > 24) self.msg(opt.dirtyHint || '', 'info');
    // Home again: a touch of bounce only because the finger threw it.
    sp.to(0, { velocity: v, damping: Math.abs(v) > 300 ? 0.82 : 1, response: 0.32 });
  }
}

// ------------------------------------------------------------------ tab bar
/* The selection lens springs between tabs on tap. Press and drag the lens to scrub: it
 * follows the finger 1:1, rubber-bands at the ends, and on release lands on the tab nearest
 * the projected flick with the finger's velocity. The view changes when the finger lifts. */
function TabBar(bar, o) {
  var lens = bar.querySelector('.lens');
  var btns = Array.prototype.slice.call(bar.querySelectorAll('[role=tab]'));
  var n = btns.length;
  var PAD = 4;
  var w = 0;
  var idx = 0;
  var scrub = null;
  var hover = -1;
  var suppressClickUntil = 0;
  var sx = new Spring(function (x) { lens.style.transform = 'translate3d(' + x.toFixed(2) + 'px,0,0)'; }, { eps: 0.3 });

  function geom() {
    var r = bar.getBoundingClientRect();
    w = (r.width - PAD * 2) / n;
    lens.style.width = w.toFixed(2) + 'px';
    return r;
  }
  function xOf(i) { return i * w; }
  function setHover(i) {
    if (i === hover) return;
    if (hover >= 0 && btns[hover]) btns[hover].classList.remove('hov');
    hover = i;
    if (i >= 0 && btns[i]) btns[i].classList.add('hov');
  }

  this.select = function (i, opt) {
    opt = opt || {};
    geom();
    if (i < 0) { lens.classList.add('off'); idx = -1; return; }
    var wasOff = lens.classList.contains('off');
    lens.classList.remove('off');
    if (wasOff || opt.instant) sx.set(xOf(i));
    else sx.to(xOf(i), { damping: opt.damping || 1, response: 0.34, velocity: opt.velocity });
    idx = i;
  };
  window.addEventListener('resize', function () { if (idx >= 0) { geom(); sx.set(xOf(idx)); } });

  bar.addEventListener('click', function (e) {
    var b = e.target.closest('[role=tab]');
    if (!b) return;
    if (performance.now() < suppressClickUntil) { e.preventDefault(); return; }
    var i = btns.indexOf(b);
    if (i === idx) { if (o.onReselect) o.onReselect(i); } else o.onSelect(i, 'tap');
  });
  bar.addEventListener('pointerdown', function (e) {
    if (e.button || idx < 0) return;
    var r = geom();
    var lx = e.clientX - r.left - PAD;
    if (lx < sx.x - 6 || lx > sx.x + w + 6) return; // only the lens itself can be grabbed
    sx.stop();
    scrub = { id: e.pointerId, x0: e.clientX, grab: lx - sx.x, left: r.left, active: false, tr: new Tracker() };
    scrub.tr.add(e.clientX, e.timeStamp);
    listen(true);
  });
  function listen(on) {
    var f = on ? 'addEventListener' : 'removeEventListener';
    window[f]('pointermove', move);
    window[f]('pointerup', release);
    window[f]('pointercancel', release);
  }
  function move(e) {
    if (!scrub || e.pointerId !== scrub.id) return;
    if (!scrub.active) {
      if (Math.abs(e.clientX - scrub.x0) < 10) return;
      scrub.active = true;
      lens.classList.add('lift');
      bar.classList.add('scrubbing');
      try { bar.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    }
    scrub.tr.add(e.clientX, e.timeStamp);
    var max = xOf(n - 1);
    var raw = e.clientX - scrub.left - PAD - scrub.grab;
    var x = raw < 0 ? -rubberband(-raw, w) : raw > max ? max + rubberband(raw - max, w) : raw;
    sx.set(x);
    var near = clamp(Math.round(x / w), 0, n - 1);
    if (near !== hover) { if (hover >= 0) haptic('tick'); setHover(near); }
  }
  function release(e) {
    if (!scrub || e.pointerId !== scrub.id) return;
    var s = scrub;
    scrub = null;
    listen(false);
    lens.classList.remove('lift');
    bar.classList.remove('scrubbing');
    setHover(-1);
    if (!s.active) { sx.to(xOf(idx), { response: 0.3 }); return; }
    suppressClickUntil = performance.now() + 350;
    var v = e.type === 'pointercancel' ? 0 : s.tr.velocity(e.timeStamp);
    var target = clamp(Math.round((sx.x + project(v, 0.99)) / w), 0, n - 1);
    sx.to(xOf(target), { velocity: v, damping: Math.abs(v) > 250 ? 0.8 : 1, response: 0.32 });
    var changed = target !== idx;
    idx = target;
    if (changed) { haptic(); o.onSelect(target, 'scrub'); }
  }
}

// ------------------------------------------------------------------ sliding pill
/* A selection pill behind a row of options; it travels to the chosen option on a spring. */
function Pill(track, pill) {
  var sx, sw;
  function paint() { pill.style.transform = 'translate3d(' + sx.x.toFixed(2) + 'px,0,0)'; pill.style.width = sw.x.toFixed(2) + 'px'; }
  sx = new Spring(paint, { eps: 0.3 });
  sw = new Spring(paint, { eps: 0.3 });
  this.to = function (btn, instant) {
    if (!btn) { pill.style.opacity = '0'; return; }
    pill.style.opacity = '1';
    var x = btn.offsetLeft, wd = btn.offsetWidth;
    if (instant || !sw.x) { sx.set(x); sw.set(wd); return; }
    sx.to(x, { response: 0.34 });
    sw.to(wd, { response: 0.34 });
  };
}

window.TripodUI = {
  Spring: Spring, Tracker: Tracker, project: project, rubberband: rubberband,
  Sheet: Sheet, TabBar: TabBar, Pill: Pill, haptic: haptic, reduced: reduced
};
})();
