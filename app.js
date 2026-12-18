/* TRIPOD 2.0 app: reads the daily judgment from the private repo's 'state' branch,
 * keeps the trade ledger in data/ledger.json (main branch) through the GitHub API. */
(function () {
'use strict';
var C = window.TripodCore;
var UI = window.TripodUI;
var $ = function (s, r) { return (r || document).querySelector(s); };
var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };
var WEEK = ['일', '월', '화', '수', '목', '금', '토'];
var STAGE_COLOR = { TRIPOD: '#1846b8', BIPOD: '#2f6fed', MONOPOD: '#5f93ef', NOPOD: '#7d8aa3' };
var STAGE_GRAD = { TRIPOD: 'linear-gradient(150deg,#2f6fed,#0f2f7a)', BIPOD: 'linear-gradient(150deg,#4a86f5,#1846b8)', MONOPOD: 'linear-gradient(150deg,#78a6f6,#2f5fc2)', NOPOD: 'linear-gradient(150deg,#8d9ab3,#4a5872)' };
var LEGS = { TRIPOD: 3, BIPOD: 2, MONOPOD: 1, NOPOD: 0 };
var TICK_COLOR = { TQQQ: '#0f2f7a', UPRO: '#4a86f5', SGOV: '#dbe7fb', QLD: '#0f2f7a', SSO: '#4a86f5', QNDX: '#8fb6ff', SPYM: '#bcd3fb' };
var TICK_TEXT = { SGOV: '#123a8a', QNDX: '#0f2f7a', SPYM: '#0f2f7a' };
var ICON = {
  check: '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
  alert: '<svg viewBox="0 0 24 24"><path d="M12 6.5v7"/><path d="M12 17.5h.01"/></svg>',
  plus: '<svg viewBox="0 0 24 24"><path d="M12 6v12M6 12h12"/></svg>'
};
var REDIRECT = location.origin + location.pathname.replace(/index\.html$/, '');

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

// ------------------------------------------------------------------ format
function isNum(x) { return typeof x === 'number' && isFinite(x); }
var fmt = {
  usd: function (x, d) {
    if (!isNum(x)) return '-';
    d = d === undefined ? 2 : d;
    return (x < 0 ? '-$' : '$') + Math.abs(x).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
  },
  krw: function (x) { return isNum(x) ? Math.round(x).toLocaleString('ko-KR') + '원' : '-'; },
  pct: function (x, d, plain) {
    if (!isNum(x)) return '-';
    d = d === undefined ? 1 : d;
    var t = (x * 100).toFixed(d);
    if (+t === 0) return (0).toFixed(d) + '%';
    return (!plain && x > 0 ? '+' : '') + t + '%';
  },
  n: function (x, d) { return isNum(x) ? x.toLocaleString('en-US', { minimumFractionDigits: d || 0, maximumFractionDigits: d || 0 }) : '-'; },
  sh: function (x) { return isNum(x) ? (Math.abs(x - Math.round(x)) < 1e-9 ? String(Math.round(x)) : x.toFixed(4).replace(/0+$/, '')) : '-'; },
  day: function (iso) {
    if (!iso) return '-';
    var p = iso.split('-').map(Number);
    return p[1] + '/' + p[2] + '(' + WEEK[new Date(Date.UTC(p[0], p[1] - 1, p[2])).getUTCDay()] + ')';
  },
  kst: function (iso) {
    if (!iso) return '-';
    var k = kst(new Date(iso));
    return k.m + '/' + k.d + '(' + WEEK[k.w] + ') ' + k.hh + ':' + k.mm;
  }
};
function kst(t) {
  var k = new Date(t.getTime() + 9 * 3600e3);
  return { y: k.getUTCFullYear(), m: k.getUTCMonth() + 1, d: k.getUTCDate(), w: k.getUTCDay(),
    hh: String(k.getUTCHours()).padStart(2, '0'), mm: String(k.getUTCMinutes()).padStart(2, '0') };
}
function usSessionDate() {
  var ns = nextSession();
  return ns ? ns.s.date : todayKST();
}
function todayKST() {
  var k = kst(new Date());
  return k.y + '-' + String(k.m).padStart(2, '0') + '-' + String(k.d).padStart(2, '0');
}
function ym(iso) { return iso ? iso.slice(2, 4) + '.' + iso.slice(5, 7) : ''; }
function ymd(iso) { return iso ? iso.slice(2, 4) + '.' + iso.slice(5, 7) + '.' + iso.slice(8, 10) : ''; }
function cls(x, d) { return !isNum(x) || Math.abs(x) < 0.5 * Math.pow(10, -((d === undefined ? 2 : d) + 2)) ? '' : x > 0 ? 'up' : 'down'; }
function parseNum(s) {
  if (s == null) return NaN;
  var v = String(s).replace(/[,\s원$]/g, '');
  return v === '' ? NaN : Number(v);
}

// ------------------------------------------------------------------ storage
var store = {
  get: function (k, d) { try { var v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
  set: function (k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* full or blocked */ } },
  del: function (k) { try { localStorage.removeItem(k); } catch (e) { /* blocked */ } }
};
var CFG_KEY = 'tripod.cfg.v1';
var cfg = Object.assign({ owner: 'gusdn8255-code', repo: 'tripod', token: '', kakaoKey: '' }, store.get(CFG_KEY, {}));
// 'repo': the owner's GitHub repository (token on this device).
// 'local': no token. The owner's daily job publishes the market signal and prices (no personal data),
//          and this person's records and settings stay only on this device.
// 'demo': fixed sample data.
var mode = location.hash === '#demo' ? 'demo' : cfg.token ? 'repo' : 'local';

// ------------------------------------------------------------------ GitHub API
function gh(path, opt) {
  opt = opt || {};
  var headers = { Authorization: 'Bearer ' + cfg.token, Accept: opt.accept || 'application/vnd.github+json' };
  if (opt.body) headers['Content-Type'] = 'application/json';
  return fetch('https://api.github.com' + path, { method: opt.method || 'GET', headers: headers, body: opt.body, cache: 'no-store' })
    .then(function (r) {
      if (r.ok) return r;
      return r.text().then(function (t) {
        var msg = t;
        try { msg = JSON.parse(t).message || t; } catch (e) { /* text */ }
        var err = new Error('GitHub ' + r.status + ': ' + String(msg).slice(0, 140));
        err.status = r.status;
        throw err;
      });
    });
}
function repoPath() { return '/repos/' + encodeURIComponent(cfg.owner) + '/' + encodeURIComponent(cfg.repo); }
function ghRaw(path, ref) {
  return gh(repoPath() + '/contents/' + path + '?ref=' + ref, { accept: 'application/vnd.github.raw+json' }).then(function (r) { return r.json(); });
}
function b64enc(str) {
  var bytes = new TextEncoder().encode(str);
  var bin = '';
  for (var i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function b64dec(b64) {
  var bin = atob(b64.replace(/\s/g, ''));
  var bytes = new Uint8Array(bin.length);
  for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}
function getFile(path) {
  return gh(repoPath() + '/contents/' + path + '?ref=main').then(function (r) { return r.json(); })
    .then(function (j) { return { json: JSON.parse(b64dec(j.content)), sha: j.sha }; });
}
function putFile(path, obj, sha, message) {
  var body = { message: message, content: b64enc(JSON.stringify(obj, null, 1) + '\n'), branch: 'main' };
  if (sha) body.sha = sha;
  return gh(repoPath() + '/contents/' + path, { method: 'PUT', body: JSON.stringify(body) })
    .then(function (r) { return r.json(); }).then(function (j) { return j.content.sha; });
}
function dispatch(wf, inputs) {
  return gh(repoPath() + '/actions/workflows/' + wf + '/dispatches', { method: 'POST', body: JSON.stringify({ ref: 'main', inputs: inputs || {} }) });
}

// ------------------------------------------------------------------ state
var D = { state: null, prices: null, compare: null, ledger: { version: 1, entries: [] }, settings: null, kakao: null, loadedAt: null, err: null };
var DEMO_LEDGER_KEY = 'tripod.demo.ledger.v1';
var CACHE_KEY = 'tripod.cache.v1';
var LOCAL_LEDGER_KEY = 'tripod.local.ledger.v1';
var LOCAL_SETTINGS_KEY = 'tripod.local.settings.v1';
// Public bundle on the app repository's 'pub' branch, refreshed by the owner's daily job.
var PUB_BASE = (function () {
  var m = /^([^.]+)\.github\.io$/.exec(location.hostname);
  var owner = m ? m[1] : 'gusdn8255-code';
  var repo = (m && location.pathname.split('/')[1]) || 'tripod-app';
  return 'https://raw.githubusercontent.com/' + owner + '/' + repo + '/pub/';
})();

function orderOpts() {
  var o = (D.settings && D.settings.orders) || {};
  var r = {};
  for (var k in o) r[k] = o[k];
  r.tier = (D.settings && D.settings.tier) || 'Max';
  return r;
}
function tier() { return (D.settings && D.settings.tier) || 'Max'; }
function pricesLast() {
  var out = {};
  var last = (D.prices && D.prices.last) || {};
  for (var t in last) out[t] = last[t].close;
  return out;
}

function pubGet(name) {
  return fetch(PUB_BASE + name + '?t=' + Math.floor(Date.now() / 60000), { cache: 'no-store' }).then(function (r) {
    if (r.ok) return r.json();
    var e = new Error(r.status === 404 ? '판정 데이터가 아직 없습니다' : '판정 데이터를 받지 못했습니다 (' + r.status + ')');
    e.status = r.status;
    throw e;
  });
}
function localSettings() {
  var s = store.get(LOCAL_SETTINGS_KEY, null) || {};
  return { tier: s.tier || 'Max', orders: s.orders || null };
}
function loadLocal() {
  D.ledger = store.get(LOCAL_LEDGER_KEY, null) || { version: 1, entries: [] };
  if (!D.ledger.entries) D.ledger.entries = [];
  D.settings = localSettings();
  D.kakao = { status: 'local' };
  return Promise.all([pubGet('state.json'), pubGet('prices.json'), pubGet('history.json').catch(function () { return null; })])
    .then(function (a) {
      D.state = a[0]; D.prices = a[1]; D.history = a[2];
      D.err = null;
      D.loadedAt = new Date();
    });
}
function loadDemo() {
  return Promise.all(['state', 'prices', 'ledger', 'settings'].map(function (n) {
    return fetch('demo/' + n + '.json', { cache: 'no-store' }).then(function (r) { return r.json(); });
  })).then(function (a) {
    D.state = a[0]; D.prices = a[1]; D.settings = a[3];
    D.ledger = store.get(DEMO_LEDGER_KEY, null) || a[2];
    D.kakao = { status: 'demo' };
    D.loadedAt = new Date();
    return fetch('demo/history.json', { cache: 'no-store' }).then(function (r) { return r.ok ? r.json() : null; }).then(function (h) { D.history = h; }, function () { D.history = null; });
  });
}

function accessError(e) {
  if (e && (e.status === 401 || e.status === 403 || e.status === 404)) {
    var x = new Error('비공개 저장소 ' + cfg.owner + '/' + cfg.repo + '에 접근할 수 없습니다. 토큰 값, 저장소 선택(tripod), 권한(Contents와 Actions 읽기 쓰기)을 확인해 주세요.');
    x.status = e.status;
    return x;
  }
  return e;
}
function loadRepo() {
  return gh(repoPath()).then(function (r) { return r.json(); }, function (e) { throw accessError(e); }).then(loadRepoFiles);
}
function loadRepoFiles() {
  var jobs = [
    ghRaw('out/state.json', 'state'),
    ghRaw('out/prices.json', 'state'),
    getFile('data/ledger.json'),
    getFile('data/settings.json'),
    ghRaw('out/kakao.json', 'state'),
    ghRaw('out/history.json', 'state')
  ];
  return Promise.all(jobs.map(function (p) { return p.then(function (v) { return { ok: true, v: v }; }, function (e) { return { ok: false, e: e }; }); }))
    .then(function (r) {
      if (r[2].ok) D.ledger = r[2].v.json; else if (r[2].e.status !== 404) throw r[2].e;
      if (!D.ledger.entries) D.ledger.entries = [];
      if (r[3].ok) D.settings = r[3].v.json;
      if (r[0].ok) D.state = r[0].v;
      if (r[1].ok) D.prices = r[1].v;
      if (r[4].ok) D.kakao = r[4].v;
      if (r[5].ok) D.history = r[5].v;
      D.err = !r[0].ok ? (r[0].e.status === 404 ? '아직 첫 판정 결과가 없습니다. 매일 아침 자동으로 만들어집니다.' : r[0].e.message) : null;
      D.loadedAt = new Date();
      store.set(CACHE_KEY, { state: D.state, prices: D.prices, ledger: D.ledger, settings: D.settings, kakao: D.kakao, history: D.history, at: Date.now() });
    });
}

// Status feedback: the refresh icon turns while loading and finishes its turn before stopping.
function spin(on) {
  var b = $('#btnRefresh');
  if (on) { b.classList.add('spin'); b.setAttribute('aria-busy', 'true'); return; }
  b.removeAttribute('aria-busy');
  if (UI.reduced() || !b.classList.contains('spin')) { b.classList.remove('spin'); return; }
  var svg = b.querySelector('svg');
  var done = function () { b.classList.remove('spin'); svg.removeEventListener('animationiteration', done); };
  svg.addEventListener('animationiteration', done);
  setTimeout(done, 1000);
}
function load(quiet) {
  if (!quiet) $('#meta').textContent = '불러오는 중';
  spin(true);
  var p = mode === 'repo' ? loadRepo() : mode === 'local' ? loadLocal() : loadDemo();
  return p.then(renderAll).then(maybeSelfHeal).catch(function (e) {
    banner('err', '불러오기 실패: ' + e.message, '설정', function () { show('settings'); });
    renderAll();
  }).then(function () { spin(false); });
}

// ------------------------------------------------------------------ ledger writes
var saving = false;
function setSave(t, bad) {
  var el = $('#saveState');
  el.textContent = t;
  el.style.color = bad ? 'var(--up)' : '';
}
function mutate(fn, message) {
  if (mode !== 'repo') {
    var key = mode === 'local' ? LOCAL_LEDGER_KEY : DEMO_LEDGER_KEY;
    fn(D.ledger);
    D.ledger.updated_at = new Date().toISOString();
    store.set(key, D.ledger);
    var back = store.get(key, null);
    renderAll();
    if (!back || !back.entries || back.entries.length !== D.ledger.entries.length) {
      setSave('이 휴대폰에 저장하지 못했습니다', true);
      toast('이 휴대폰에 저장하지 못했습니다. 저장 공간이나 개인정보 보호 설정을 확인해 주세요', 'err');
      return Promise.resolve(false);
    }
    if (mode === 'demo') toast('샘플 모드라 이 기기에만 저장했습니다');
    else { var k0 = kst(new Date()); setSave('이 휴대폰에 저장됨 ' + k0.hh + ':' + k0.mm); }
    return Promise.resolve(true);
  }
  if (saving) { toast('저장 중입니다. 잠시 뒤 다시 눌러 주세요'); return Promise.resolve(false); }
  saving = true;
  setSave('저장 중');
  var attempt = 0;
  function go() {
    attempt++;
    return getFile('data/ledger.json').catch(function (e) {
      if (e.status === 404) return { json: { version: 1, entries: [] }, sha: null };
      throw e;
    }).then(function (f) {
      var led = f.json;
      if (!led.entries) led.entries = [];
      fn(led);
      led.updated_at = new Date().toISOString();
      return putFile('data/ledger.json', led, f.sha, message || 'ledger update').then(function () { return led; });
    }).catch(function (e) {
      if ((e.status === 409 || e.status === 422) && attempt < 3) return go();
      throw e;
    });
  }
  return go().then(function (led) {
    D.ledger = led;
    saving = false;
    var k = kst(new Date());
    setSave('저장됨 ' + k.hh + ':' + k.mm);
    store.set(CACHE_KEY, { state: D.state, prices: D.prices, ledger: D.ledger, settings: D.settings, kakao: D.kakao, history: D.history, at: Date.now() });
    renderAll();
    return true;
  }, function (e) {
    saving = false;
    setSave('저장 실패: ' + e.message, true);
    toast('저장 실패. 네트워크나 토큰을 확인해 주세요');
    return false;
  });
}
function addEntry(led, e) {
  e.id = e.id || C.uid();
  e.ts = new Date().toISOString();
  led.entries.push(e);
}

// ------------------------------------------------------------------ ui helpers
/* Feedback comes in kinds: completion (ok), error (err) and status (info). An error raised
 * while a sheet is open is shown inline in the sheet, next to what needs fixing. The toast
 * is a popover so it also shows above an open sheet. */
var TOAST_ICON = {
  ok: '<svg viewBox="0 0 24 24"><path d="M6.5 12.5l3.5 3.5 7.5-8"/></svg>',
  err: '<svg viewBox="0 0 24 24"><path d="M12 7v6"/><path d="M12 16.8h.01"/></svg>',
  info: '<svg viewBox="0 0 24 24"><path d="M12 11v5.5"/><path d="M12 7.6h.01"/></svg>'
};
function toastKind(t) {
  if (/실패|막혀|아닙니다|없습니다|확인해 주세요|넣어 주세요|먼저/.test(t)) return 'err';
  if (/했습니다|됐습니다|바꿨습니다|고쳤습니다|불러왔습니다|같습니다/.test(t)) return 'ok';
  return 'info';
}
var toastTimer = null, toastOff = null;
function toast(t, kind) {
  kind = kind || toastKind(t);
  if (kind === 'err' && sheet && sheet.isOpen()) { sheet.msg(t, 'err'); return; }
  var el = $('#toast');
  var pop = typeof el.showPopover === 'function';
  clearTimeout(toastTimer);
  clearTimeout(toastOff);
  el.className = 'toast ' + kind + (pop ? '' : ' nopop');
  $('.ti', el).innerHTML = TOAST_ICON[kind] || TOAST_ICON.info;
  $('.tt', el).textContent = t;
  if (pop) {
    try { if (el.matches(':popover-open')) el.hidePopover(); el.showPopover(); } catch (e) { el.classList.add('nopop'); }
  }
  void el.offsetWidth; // start from the resting state so the capsule materializes each time
  el.classList.add('shown');
  if (kind !== 'info') UI.haptic(kind);
  toastTimer = setTimeout(hideToast, kind === 'err' ? 4200 : 3000);
}
function hideToast() {
  var el = $('#toast');
  el.classList.remove('shown');
  toastOff = setTimeout(function () {
    try { if (el.matches(':popover-open')) el.hidePopover(); } catch (e) { /* no popover support */ }
    el.classList.remove('nopop');
  }, 280);
}
function banner(kind, text, btnText, onBtn) {
  var wrap = $('#banner');
  var d = document.createElement('div');
  d.className = 'ban ' + (kind || '');
  var s = document.createElement('span');
  s.textContent = text;
  d.appendChild(s);
  if (btnText) {
    var b = document.createElement('button');
    b.className = 'btn sm';
    b.textContent = btnText;
    b.onclick = onBtn;
    d.appendChild(b);
  }
  wrap.appendChild(d);
}
function clearBanners() { $('#banner').innerHTML = ''; }

var sheet = null;
function openDialog(title, bodyHtml, buttons, onOpen) {
  $('#dlgTitle').textContent = title;
  $('#dlgBody').innerHTML = bodyHtml;
  var foot = $('#dlgFoot');
  foot.innerHTML = '';
  buttons.forEach(function (b) {
    var el = document.createElement('button');
    el.type = 'button';
    el.className = 'btn' + (b.cls ? ' ' + b.cls : '');
    el.textContent = b.text;
    el.onclick = function () {
      if (!sheet.isOpen()) return;
      var r = b.onClick ? b.onClick() : true;
      if (r !== false) sheet.close();
    };
    foot.appendChild(el);
  });
  if (onOpen) onOpen($('#dlgBody'));
  labelReturnKeys();
  sheet.open();
}
// Return on the keyboard moves to the next field, and on the last one presses the main button.
function sheetFields() {
  return $$('input,select,textarea', $('#dlgBody')).filter(function (x) { return !x.disabled && x.type !== 'hidden' && x.offsetParent !== null; });
}
function labelReturnKeys() {
  var f = sheetFields().filter(function (x) { return x.tagName === 'INPUT'; });
  f.forEach(function (x, i) { x.setAttribute('enterkeyhint', i === f.length - 1 ? 'done' : 'next'); });
}
function sheetReturn(from) {
  var fields = sheetFields();
  var i = fields.indexOf(from);
  if (i >= 0 && i < fields.length - 1) { fields[i + 1].focus(); return; }
  var main = $('#dlgFoot .pri') || $('#dlgFoot .acc');
  if (main) main.click();
}
function bindSheetForm() {
  $('#dlgForm').addEventListener('submit', function (e) { e.preventDefault(); sheetReturn(document.activeElement); });
  $('#dlgBody').addEventListener('keydown', function (e) {
    if (e.key !== 'Enter' || e.isComposing || e.target.tagName !== 'INPUT') return;
    e.preventDefault();
    sheetReturn(e.target);
  });
}
function confirmBox(title, text, okText, onOk) {
  openDialog(title, '<p>' + esc(text) + '</p>', [{ text: '취소' }, { text: okText || '확인', cls: 'acc', onClick: onOk }]);
}

/* Wayfinding: each screen carries a large title that tucks into the header as you scroll.
 * Tabs keep their own scroll position, the way iOS tab bars do, and tapping the current
 * tab again returns to its top. */
var TABS = ['today', 'orders', 'records', 'perf', 'compare'];
var TITLES = { today: '오늘', orders: '주문', records: '기록', perf: '성과', compare: '비교', settings: '설정' };
var current = 'today', lastTab = 'today', tabs = null, headerSync = function () {};
var scrollMem = {};
function show(v, opt) {
  opt = opt || {};
  if (v !== current) scrollMem[current] = window.scrollY;
  current = v;
  if (TABS.indexOf(v) >= 0) lastTab = v;
  $$('.view').forEach(function (el) { el.classList.toggle('on', el.id === 'v-' + v); });
  $$('nav.tabs [role=tab]').forEach(function (b) { b.setAttribute('aria-selected', String(b.dataset.v === v)); });
  if (tabs && opt.from !== 'scrub') tabs.select(TABS.indexOf(v));
  $('#btnSettings').setAttribute('aria-pressed', String(v === 'settings'));
  $('#ltTitle').textContent = TITLES[v] || '';
  $('#hTitle').textContent = TITLES[v] || '';
  document.title = (TITLES[v] || '') + ' - TRIPOD 2.0';
  if (v === 'compare') ensureCompare();
  if (v === 'settings') renderSettings();
  window.scrollTo(0, opt.restore ? (scrollMem[v] || 0) : 0);
  headerSync();
  if (location.hash.replace('#', '') !== v && v !== 'today' && location.hash !== '#demo') history.replaceState(null, '', '#' + v);
  else if (v === 'today' && location.hash && location.hash !== '#demo') history.replaceState(null, '', location.pathname);
}

// ------------------------------------------------------------------ session timing
function nextSession() {
  var st = D.state;
  if (!st || !st.sessions) return null;
  var now = Date.now();
  for (var i = 0; i < st.sessions.length; i++) {
    if (Date.parse(st.sessions[i].close_utc) > now) return { s: st.sessions[i], i: i };
  }
  return null;
}
function openKst(s) {
  var close = Date.parse(s.close_utc);
  return new Date(close - (s.early_close ? 3.5 : 6.5) * 3600e3).toISOString();
}
function isStale() {
  var st = D.state;
  if (!st || mode === 'demo') return false;
  var ns = nextSession();
  return st.stale || (ns && ns.s.date > st.trade_date);
}

// ------------------------------------------------------------------ today
function renderToday() {
  var st = D.state;
  var hero = $('#hero');
  if (!st) {
    hero.style.background = 'var(--s0)';
    hero.innerHTML = '<div class="lbl">판정 대기</div><div class="stage">-</div><div class="sub">' + esc(D.err || '데이터가 없습니다') + '</div>';
    ['#todo', '#lines', '#vixMeter', '#alerts', '#whatif', '#history', '#status'].forEach(function (s) { $(s).innerHTML = ''; });
    return;
  }
  var t = tier();
  var w = st.weights[t];
  var lev = st.tier_mult[t][st.stage_idx];
  hero.style.background = STAGE_GRAD[st.stage];
  var bar = Object.keys(w).map(function (k) {
    return '<div style="flex:' + w[k] + ';background:' + TICK_COLOR[k] + ';color:' + (TICK_TEXT[k] || '#fff') + '">' + esc(k) + ' ' + Math.round(w[k] * 100) + '</div>';
  }).join('');
  var nLegs = LEGS[st.stage];
  var legs = '<div class="legs" role="img" aria-label="다리 ' + nLegs + '개">' + [0, 1, 2].map(function (i) { return '<i class="' + (i < nLegs ? 'on' : '') + '"></i>'; }).join('') + '</div>';
  hero.innerHTML =
    '<div class="top"><div><div class="lbl">' + fmt.day(st.data_date) + ' 종가 판정, ' + esc(t) + '</div>' +
    '<div class="stage">' + esc(st.stage) + '</div>' +
    '<div class="sub">' + (st.changed ? '오늘 바뀜' : fmt.day(st.since) + '부터 유지') + ', 목표 레버리지 ' + lev + '배</div>' +
    (st.changed ? '<span class="chg">' + esc(st.prev_stage) + '에서 ' + esc(st.stage) + '로</span>' : '') + '</div>' +
    '<div>' + legs + '<div class="legcap">' + (nLegs ? nLegs + '개 다리' : '다리 없음') + '</div></div></div>' +
    '<div class="wbar">' + bar + '</div>';

  // to-do
  var pos = C.positions(D.ledger);
  var pend = pendingNow(pos);
  var ns = nextSession();
  var when = ns ? fmt.day(ns.s.date) + ' 종가 (한국 ' + fmt.kst(ns.s.close_kst) + ')' : '-';
  var need = ['rebalance', 'initial', 'invest'].indexOf(pend.mode) >= 0;
  var title = {
    none: '오늘은 매매 없음',
    empty: '첫 입금부터 시작하세요',
    initial: '첫 매수 주문이 있습니다',
    rebalance: '리밸런싱 주문이 있습니다',
    invest: '예수금 투자 주문이 있습니다',
    error: '주문 계산 오류'
  }[pend.mode] || '';
  var sub = pend.mode === 'none' ? '보유 비중이 ' + esc(st.stage) + ' 기준입니다. 다음 반기 점검: ' + (st.next_semiannual ? fmt.day(st.next_semiannual.check_date) : '-')
    : pend.mode === 'empty' ? '주문 탭에서 입금 금액과 환율을 넣으면 살 수량을 계산합니다'
    : pend.reason ? esc(pend.reason) : esc(pend.error || '');
  $('#todo').innerHTML =
    '<div class="todo' + (need ? ' need' : '') + '"><span class="dot">' + (need ? ICON.alert : pend.mode === 'empty' ? ICON.plus : ICON.check) + '</span><div style="flex:1"><div class="t">' + title + '</div>' +
    '<div class="small mute">' + sub + '</div>' +
    (need ? '<div class="small" style="margin-top:4px">매매 시점: <b>' + when + '</b></div>' : '') + '</div>' +
    (need || pend.mode === 'empty' ? '<button class="btn sm pri" id="goOrders">주문 보기</button>' : '') + '</div>';
  var go = $('#goOrders');
  if (go) go.onclick = function () { show('orders'); };
  fixNotice($('#todo'));
  renderDrift(pos);
  renderSignal();

  var c = st.components;
  $('#basisDate').textContent = 'NDX ' + fmt.n(c.ndx, 2);
  $('#lines').innerHTML = c.lines.map(function (l) {
    var above = l.state === '위';
    return '<div class="lnc"><div class="h"><span>' + esc(l.name) + '</span><span class="st ' + (above ? 'above' : 'below') + '">' + esc(l.state) + '</span></div>' +
      '<div class="r"><span>선</span><b class="num">' + fmt.n(l.ma, 0) + '</b></div>' +
      '<div class="r"><span>NDX 차이</span><b class="num ' + cls(l.gap, 1) + '">' + fmt.pct(l.gap, 1) + '</b></div>' +
      '<div class="r" title="내일 종가 기준"><span>' + (above ? '아래 전환' : '위 전환') + '</span><b class="num">' + fmt.n(above ? l.tomorrow_down : l.tomorrow_up, 0) + (above ? ' 미만' : ' 초과') + '</b></div>' +
      '<div class="r"><span>이 선 판정</span><span class="pill" style="background:' + STAGE_COLOR[l.stage] + '">' + esc(l.stage) + '</span></div></div>';
  }).join('');

  var vmax = Math.max(40, Math.ceil((c.vix10 + 5) / 10) * 10);
  var pctOf = function (v) { return Math.min(100, Math.max(0, v / vmax * 100)); };
  $('#vixNow').textContent = fmt.n(c.vix10, 2) + ' (오늘 VIX ' + fmt.n(c.vix, 2) + ')';
  $('#vixMeter').innerHTML = '<div class="fill" style="width:' + pctOf(c.vix10) + '%"></div>' +
    '<div class="tick" style="left:' + pctOf(c.vix_lo) + '%"><span>' + c.vix_lo + '</span></div>' +
    '<div class="tick" style="left:' + pctOf(c.vix_hi) + '%"><span>' + c.vix_hi + '</span></div>' +
    '<div class="val" style="left:' + pctOf(c.vix10) + '%">' + fmt.n(c.vix10, 1) + '</div>';
  $('#ddNow').textContent = fmt.pct(c.dd, 1);
  $('#ddText').innerHTML = '1년 최고 ' + fmt.n(c.hi252, 0) + '(' + c.hi252_date.slice(5).replace('-', '/').replace(/^0/, '') + ') 대비. ' +
    (c.ddflag ? '<b>-15% 이탈 표시 켜짐</b>: 선 위로 올라가도 TRIPOD 대신 MONOPOD, 꺼지려면 NDX ' + fmt.n(c.dd_recover_level, 0) + ' 초과 마감(-8% 회복)'
      : '-15% 이탈 표시 꺼짐. NDX ' + fmt.n(c.dd_break_level, 0) + ' 미만 마감 시 켜짐');
  var a = c.alerts;
  var al = [
    ['거품', a.bubble.on, 'NDX가 4년 평균의 ' + fmt.n(a.bubble.ratio, 2) + '배 (2배 이상이 3년 안에 있으면 켜짐)'],
    ['금리 역전', a.inversion.on, '10년물-2년물 ' + (isNum(a.inversion.spread) ? (a.inversion.spread > 0 ? '+' : '') + a.inversion.spread.toFixed(2) + '%p' : '-') + ', 마지막 역전 ' + (a.inversion.last_hit ? a.inversion.last_hit.replace(/-/g, '.') : '없음') + (a.inversion.on && a.inversion.days_left ? ', ' + a.inversion.days_left + '거래일 뒤 해제' : '')],
    ['3개월물 급등', a.m3.on, '1년 전 대비 ' + (isNum(a.m3.chg) ? (a.m3.chg > 0 ? '+' : '') + a.m3.chg.toFixed(2) + '%p' : '-') + ' (1%p 이상이 1년 안에 있으면 켜짐)'],
    ['비상 차단기', a.breaker.on, a.breaker.on ? '250일선 x1.01 위이면서 낙폭 -8% 이내로 회복하면 꺼짐' : 'NDX ' + fmt.n(a.breaker.on_level, 0) + ' 이하 마감(-25%) 시 켜짐']
  ];
  $('#alerts').innerHTML = al.map(function (x) {
    return '<div class="al' + (x[1] ? ' on' : '') + '"><div class="h">' + x[0] + '<i>' + (x[1] ? '켜짐' : '꺼짐') + '</i></div><p>' + esc(x[2]) + '</p></div>';
  }).join('');
  var ex = [];
  ex.push('두 선 평균 ' + esc(c.combined) + (c.bubble_cap ? ', 거품 상한으로 BIPOD' : ''));
  ex.push(c.reentry.active ? '재진입 예외 적용 중(NOPOD를 MONOPOD로)' : '재진입 예외 없음' + (c.reentry.trigger ? ' (VIX 조건은 충족, NOPOD가 아니라 해당 없음)' : ''));
  $('#except').textContent = ex.join('. ');

  $('#whatif').innerHTML = c.what_if.length ? c.what_if.map(function (x) {
    return '<li><span style="flex:1">' + esc(x.cond) + '</span><b><span class="pill" style="background:' + STAGE_COLOR[x.stage] + '">' + esc(x.stage) + '</span></b></li>';
  }).join('') : '<li>단일 조건 변화로 바뀌지 않는 상태입니다</li>';

  $('#history').innerHTML = st.history.slice(-8).reverse().map(function (h) {
    return '<span class="small mute num">' + esc(h.date) + '</span><span><span class="pill" style="background:' + STAGE_COLOR[h.stage] + '">' + esc(h.stage) + '</span>' +
      (h.prev ? ' <span class="small mute">' + esc(h.prev) + '에서</span>' : '') + '</span>';
  }).join('');

  var k = D.kakao || st.kakao || {};
  var kText = { ok: '정상', not_configured: '비밀값 미설정', auth_needed: '카카오 연결 필요', error: '오류', auth_failed: '연결 실패', disabled: '꺼짐', demo: '샘플' }[k.status] || '-';
  var fails = (st.data_status.fetch || []).filter(function (n) { return !n.ok; }).map(function (n) { return n.source; });
  $('#status').innerHTML =
    '<div>판정 기준일 <b>' + esc(st.data_date) + '</b>, 계산 ' + fmt.kst(st.generated_at) + '</div>' +
    '<div>금리 기준일 ' + esc(Object.values(st.rates_asof || {}).sort().slice(-1)[0] || '-') + ', 환율 ' + fmt.n(st.fx.usdkrw, 2) + '원 (' + esc(st.fx.date || '-') + ')</div>' +
    '<div>카카오톡 ' + kText + (k.last_sent_at ? ', 마지막 발송 ' + fmt.kst(k.last_sent_at) : '') + '</div>' +
    (st.data_status.issues.length ? '<div class="err">' + st.data_status.issues.map(esc).join('<br>') + '</div>' : '') +
    (fails.length ? '<div class="mute">일부 출처 실패(대체 사용): ' + fails.map(esc).join(', ') + '</div>' : '');
}

function pendingNow(pos) {
  var st = D.state;
  if (!st) return { mode: 'none' };
  try {
    return C.pendingAction({ stage: st.stage, trade_date: st.trade_date, since: st.since, last_semiannual: st.last_semiannual, pricesLast: pricesLast() }, pos, orderOpts());
  } catch (e) {
    return { mode: 'error', error: e.message };
  }
}

// ------------------------------------------------------------------ today extras
function renderDrift(pos) {
  var el = $('#drift');
  var st = D.state;
  var px = pricesLast();
  var has = Object.keys(pos.shares).some(function (t) { return pos.shares[t] > 1e-9; });
  if (!st || !has) { el.hidden = true; return; }
  var w = st.weights[tier()];
  var names = Object.keys(w);
  Object.keys(pos.shares).forEach(function (t) { if (pos.shares[t] > 1e-9 && names.indexOf(t) < 0) names.push(t); });
  var free = pos.cash - (pos.held || 0);
  var V = free;
  names.forEach(function (t) { V += (pos.shares[t] || 0) * (px[t] || 0); });
  if (!(V > 0)) { el.hidden = true; return; }
  var maxGap = 0;
  var rows = names.map(function (t) {
    var cw = (pos.shares[t] || 0) * (px[t] || 0) / V;
    var tw = w[t] || 0;
    maxGap = Math.max(maxGap, Math.abs(cw - tw));
    return '<div class="r"><b>' + esc(t) + '</b><div class="track"><div class="now" style="width:' + Math.min(100, cw * 100).toFixed(1) + '%"></div>' +
      '<div class="tgt" style="left:calc(' + (tw * 100).toFixed(1) + '% - 1px)"></div></div>' +
      '<span class="num small nw" style="text-align:right">' + fmt.pct(cw, 1, true) + ' <span class="sub">/ ' + Math.round(tw * 100) + '%</span></span></div>';
  }).join('');
  el.hidden = false;
  el.innerHTML = '<h2>내 비중과 목표<small>최대 차이 ' + (maxGap * 100).toFixed(1) + '%p</small></h2>' + rows +
    (free / V > 0.005 ? '<div class="small sub">예수금 ' + fmt.pct(free / V, 1, true) + '</div>' : '') +
    '<p class="tiny sub" style="margin-top:6px">막대는 지금 비중, 세로 선은 목표 비중. ' +
    (maxGap >= 0.05 ? '규칙상 판정이 바뀌는 날이나 반기 점검(' + (st.next_semiannual ? fmt.day(st.next_semiannual.check_date) : '-') + ') 때 맞춥니다.' : '평소 움직임 범위입니다.') + '</p>';
}

function renderSignal() {
  var h = D.history;
  var card = $('#sigCard');
  if (!h || !h.dates || h.dates.length < 30) { card.hidden = true; return; }
  card.hidden = false;
  var n = h.dates.length;
  var b = Math.max(0, n - 252);
  var dates = h.dates.slice(b);
  $('#sigRange').textContent = dates[0].slice(2).replace(/-/g, '.') + ' ~ ' + dates[dates.length - 1].slice(2).replace(/-/g, '.');
  drawLines($('#sigChart'), {
    dates: dates, height: 250, log: false, endLabels: true,
    series: [
      { name: 'NDX', color: 'var(--ink)', values: h.ndx.slice(b) },
      { name: '200일선', color: '#2f6fed', values: h.ma200.slice(b) },
      { name: '250일선', color: '#8fb6ff', dash: true, values: h.ma250.slice(b) }
    ],
    fmtY: function (v) { return fmt.n(v, 0); }, fmtTip: function (v) { return fmt.n(v, 0); },
    strip: { values: h.stage.slice(b).map(function (k) { return C.STAGES[k]; }), colors: STAGE_COLOR }
  });
  $('#sigLeg').innerHTML = ['TRIPOD', 'BIPOD', 'MONOPOD', 'NOPOD'].map(function (k) {
    return '<span><i style="background:' + STAGE_COLOR[k] + '"></i>' + k + '</span>';
  }).join('') + '<span>아래 띠가 그날 판정</span>';
}

function priceFixes() {
  var out = [];
  (D.ledger.entries || []).forEach(function (e) {
    if (e.type !== 'trade' || !e.est) return;
    var c = priceOn(e.ticker, e.date);
    if (isNum(c) && c > 0) out.push({ e: e, close: c });
  });
  return out;
}
function fixNotice(container) {
  var fx = priceFixes();
  var old = container.querySelector('.fixn');
  if (old) old.remove();
  if (!fx.length) return;
  var d = document.createElement('div');
  d.className = 'ban fixn';
  d.style.marginTop = '12px';
  var changed = fx.filter(function (x) { return Math.abs(x.close - x.e.price) > 1e-6; });
  var span = document.createElement('span');
  span.textContent = changed.length
    ? '종가가 확정됐습니다. ' + changed.slice(0, 3).map(function (x) { return x.e.ticker + ' ' + fmt.usd(x.e.price) + '에서 ' + fmt.usd(x.close); }).join(', ') + (changed.length > 3 ? ' 외 ' + (changed.length - 3) + '건' : '')
    : '임시로 넣은 체결가가 확정 종가와 같습니다.';
  d.appendChild(span);
  var b = document.createElement('button');
  b.className = 'btn sm pri';
  b.textContent = changed.length ? '종가로 고치기' : '확인';
  b.onclick = function () {
    mutate(function (led) {
      led.entries.forEach(function (e) {
        if (e.type !== 'trade' || !e.est) return;
        var c = priceOn(e.ticker, e.date);
        if (isNum(c) && c > 0) { e.price = c; delete e.est; }
      });
    }, 'confirm fill prices').then(function (ok) { if (ok) toast('체결가를 확정 종가로 고쳤습니다'); });
  };
  d.appendChild(b);
  container.appendChild(d);
}

function planText(plan) {
  var ns = nextSession();
  var lines = ['[트라이팟 주문] ' + (ns ? fmt.day(ns.s.date) + ' 종가 기준' : '')];
  var titles = { pre: '먼저 팔기', close: '종가 주문', post: '다음 거래일' };
  var k = 0;
  ['pre', 'close', 'post'].forEach(function (key) {
    var l = plan.steps[key];
    if (!l.length) return;
    k++;
    var when = stepWhen(key);
    lines.push('①②③'[k - 1] + ' ' + titles[key] + (when ? ' (' + when + ')' : ''));
    l.forEach(function (od) {
      lines.push('- ' + od.ticker + ' ' + (od.estimate ? '약 ' : '') + fmt.sh(od.shares) + '주 ' + (od.side === 'buy' ? '매수' : '매도') + ', ' + orderHow(od));
    });
  });
  return lines.join('\n');
}
function copyText(txt) {
  function fallback() {
    var ta = document.createElement('textarea');
    ta.value = txt;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    ta.remove();
    toast(ok ? '주문 내용을 복사했습니다' : '복사가 막혀 있습니다');
  }
  if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(txt).then(function () { toast('주문 내용을 복사했습니다'); }, fallback);
  else fallback();
}

function renderTrack(perf) {
  var card = $('#trackCard');
  if (!perf || !perf.curve || perf.curve.length < 5) { card.hidden = true; return; }
  if (!D.compare) {
    card.hidden = true;
    loadCompare().then(function () { renderTrack(perf); }, function () { /* leave hidden */ });
    return;
  }
  var c = D.compare;
  var idx = {};
  c.dates.forEach(function (d, i) { idx[d] = i; });
  var ds = [], mine = [], mx = [], qq = [];
  var b0 = null, t0 = null;
  var tk = c.series[tier()] ? tier() : 'Max';
  $('#trackTier').textContent = tk;
  perf.curve.forEach(function (row, i) {
    var j = idx[row.date];
    if (j === undefined) return;
    if (b0 === null) { b0 = j; t0 = perf.twr[i]; }
    ds.push(row.date);
    mine.push(perf.twr[i] / t0);
    mx.push(c.series[tk][j] / c.series[tk][b0]);
    qq.push(c.series.QQQ[j] / c.series.QQQ[b0]);
  });
  if (ds.length < 5) { card.hidden = true; return; }
  card.hidden = false;
  drawLines($('#trackChart'), {
    dates: ds, height: 210, log: false, endLabels: true,
    series: [
      { name: '내 계좌', color: 'var(--ink)', values: mine },
      { name: '2.0 ' + tk, color: 'var(--c1)', dash: true, values: mx },
      { name: 'QQQ', color: 'var(--c4)', values: qq }
    ],
    fmtY: function (v) { return fmt.pct(v - 1, 0); }, fmtTip: function (v) { return fmt.pct(v - 1, 2); }
  });
  var gap = mine[mine.length - 1] - mx[mx.length - 1];
  $('#trackNote').textContent = '같은 기간 내 계좌는 백테스트보다 ' + (gap >= 0 ? '+' : '') + (gap * 100).toFixed(2) + '%p입니다. 백테스트는 판정 다음 거래일 종가에 정확히 사고판다고 가정하므로, 체결 시점, 주식 수 단위, 입금 시점, 수수료만큼 차이가 납니다.';
}

function maybeSelfHeal() {
  if (mode !== 'repo' || !D.state || !D.state.sessions || !D.state.sessions.length) return;
  var close = Date.parse(D.state.sessions[0].close_utc);
  var now = Date.now();
  if (!(close > 0) || now < close + 100 * 60000) return;
  var last = store.get('tripod.heal.at', 0);
  if (now - last < 30 * 60000) return;
  store.set('tripod.heal.at', now);
  dispatch('daily.yml', { force_send: 'false' }).then(function () {
    banner('warn', '아침 자동 계산이 아직 돌지 않아 지금 계산을 요청했습니다. 1~2분 뒤 새로고침하세요.', '새로고침', function () { clearBanners(); load(); });
  }, function () { /* token without Actions permission: ignore */ });
}

function csvCell(v) {
  if (v === undefined || v === null) return '';
  var s = String(v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function ledgerCsv() {
  var cols = ['date', 'type', 'ticker', 'side', 'shares', 'price', 'fee', 'usd', 'krw', 'fx', 'kind', 'stage', 'note'];
  var head = ['날짜', '종류', '종목', '구분', '수량', '가격', '수수료', '달러', '원화', '환율', '현금 종류', '단계', '메모'];
  var rows = C.sortEntries(D.ledger.entries).map(function (e) {
    return cols.map(function (k) {
      var v = e[k];
      if (k === 'type') v = TYPE_KO[v] || v;
      if (k === 'side') v = v === 'buy' ? '매수' : v === 'sell' ? '매도' : '';
      if (k === 'kind') v = CASH_KO[v] || v || '';
      return csvCell(v);
    }).join(',');
  });
  return '\uFEFF' + [head.join(',')].concat(rows).join('\r\n');
}

// ------------------------------------------------------------------ orders
var KIND = { MOC: 'MOC 종가 시장가', LOC: 'LOC 종가 지정가', LIMIT: '지정가' };
function orderHow(od) {
  if (od.type === 'MOC') return 'MOC 종가 시장가, 예상 ' + fmt.usd(od.est, 0);
  if (od.type === 'LOC') return 'LOC 지정가 ' + fmt.usd(od.limit) + (od.side === 'buy' ? ' 이하' : ' 이상') + ' 종가 체결, 예상 ' + fmt.usd(od.est, 0) + (od.reserve ? ', 증거금 ' + fmt.usd(od.reserve, 0) : '');
  return '지정가 ' + fmt.usd(od.limit) + (od.side === 'sell' ? ' (사실상 시장가 매도)' : ' (사실상 시장가 매수)') + ', 예상 ' + fmt.usd(od.est, 0);
}
function stepWhen(key) {
  var ns = nextSession();
  if (!ns) return '';
  var s = ns.s;
  var nx = D.state.sessions[ns.i + 1];
  if (key === 'pre') return fmt.day(s.date) + ' 미국 장중, 종가 주문보다 먼저 (한국 ' + fmt.kst(openKst(s)) + ' 개장 이후)';
  if (key === 'close') return fmt.day(s.date) + ' 종가 (한국 ' + fmt.kst(s.close_kst) + '). 장 마감 전에 미리 주문';
  return (nx ? fmt.day(nx.date) + ' 미국 장중 (한국 ' + fmt.kst(openKst(nx)) + ' 이후)' : '다음 거래일') + ', 앞 단계 체결을 기록한 뒤';
}
function renderPlan(plan, el, opt) {
  opt = opt || {};
  if (!plan) { el.innerHTML = ''; return; }
  var titles = { pre: '먼저 팔기', close: '종가 주문', post: '다음 거래일' };
  var html = '';
  var n = 0;
  var firstLive = null;
  ['pre', 'close', 'post'].forEach(function (k) { if (!firstLive && plan.steps[k].length) firstLive = k; });
  ['pre', 'close', 'post'].forEach(function (k) {
    var list = plan.steps[k];
    if (!list.length) return;
    n++;
    html += '<div class="step' + (k === firstLive ? ' now' : '') + '"><h3>' + '①②③'[n - 1] + ' ' + titles[k] + '</h3><div class="when">' + esc(stepWhen(k)) + '</div>';
    list.forEach(function (od, i) {
      html += '<div class="od"><div class="what"><span class="side ' + od.side + '">' + (od.side === 'buy' ? '매수' : '매도') + '</span>' +
        esc(od.ticker) + ' ' + (od.estimate ? '약 ' : '') + fmt.sh(od.shares) + '주</div>' +
        (opt.readonly ? '<span></span>' : '<button class="btn sm" data-fill="' + k + ':' + i + '">체결 기록</button>') +
        '<div class="how">' + esc(orderHow(od)) + (od.extra ? ' (증거금용 ' + od.extra + '주 포함)' : '') + '</div></div>';
    });
    if (k === 'close' && !opt.readonly && list.length > 1) html += '<div class="row" style="margin-top:6px"><button class="btn sm" data-fillall="' + k + '">종가 주문 전부 체결로 기록</button></div>';
    html += '</div>';
  });
  if (!n) html += '<p class="mute">주문할 것이 없습니다.</p>';
  if (n && !opt.readonly) html = '<div class="row" style="justify-content:flex-end;margin-bottom:-6px"><button class="btn sm" data-copy>주문 내용 복사</button></div>' + html;
  if (plan.notes.length) html += '<p class="tiny mute">' + plan.notes.map(esc).join('<br>') + '</p>';
  html += '<p class="tiny mute num">평가 기준 ' + fmt.usd(plan.V, 0) + ', 예수금 ' + fmt.usd(plan.cash) + (plan.funds.reserve ? ', 종가 주문 증거금 ' + fmt.usd(plan.funds.reserve, 0) + ' / 사용 가능 ' + fmt.usd(plan.funds.atClose, 0) : '') + '. 가격은 ' + esc(D.state.data_date) + ' 종가 기준.</p>';
  el.innerHTML = html;
  if (opt.readonly) return;
  $$('[data-copy]', el).forEach(function (b) {
    b.onclick = function () {
      copyText(planText(plan));
    };
  });
  $$('[data-fill]', el).forEach(function (b) {
    b.onclick = function () {
      var p = b.dataset.fill.split(':');
      fillDialog(plan.steps[p[0]][+p[1]], p[0], plan);
    };
  });
  $$('[data-fillall]', el).forEach(function (b) {
    b.onclick = function () { fillAllDialog(plan.steps[b.dataset.fillall], b.dataset.fillall, plan); };
  });
}

function currentPlan() {
  var pos = C.positions(D.ledger);
  var pend = pendingNow(pos);
  var plan = null;
  if (['rebalance', 'initial', 'invest'].indexOf(pend.mode) >= 0) {
    try {
      plan = C.planOrders({ pos: pos, prices: pricesLast(), stage: D.state.stage, settings: orderOpts(), mode: pend.mode });
    } catch (e) {
      pend = { mode: 'error', error: e.message };
    }
  }
  return { pos: pos, pend: pend, plan: plan };
}

function renderOrders() {
  var st = D.state;
  if (!st) { $('#plan').innerHTML = '<p class="mute">판정 데이터가 아직 없습니다.</p>'; return; }
  var cp = currentPlan();
  var el = $('#plan');
  var head = '';
  if (isStale()) head += '<div class="ban warn" style="margin:0 0 10px">판정이 아직 최신 종가로 갱신되지 않았습니다. 아침 실행 뒤 다시 확인해 주세요.</div>';
  if (cp.pend.mode === 'none') {
    el.innerHTML = head + '<p><b>' + esc(st.stage) + '</b> 기준으로 보유 중, 오늘 주문 없음</p><p class="small mute">다음 반기 리밸런싱 점검일 ' + (st.next_semiannual ? fmt.day(st.next_semiannual.check_date) + ', 매매일 ' + fmt.day(st.next_semiannual.trade_date) : '-') + '</p>';
  } else if (cp.pend.mode === 'empty') {
    el.innerHTML = head + '<p>보유 기록이 없습니다. 위에서 입금 금액과 환율을 넣어 시작하세요.</p>';
  } else if (cp.pend.mode === 'error') {
    el.innerHTML = head + '<p class="err">주문 계산 오류: ' + esc(cp.pend.error) + '</p>';
  } else {
    el.innerHTML = head + '<p style="margin:0 0 4px"><b>' + esc(cp.pend.reason) + '</b></p><div id="planSteps"></div>' +
      (cp.pend.mode !== 'invest' ? '<div class="row" style="margin-top:8px"><button class="btn sm" id="markDone">이대로 완료 처리</button></div><p class="tiny mute">주문을 모두 기록하면 자동으로 완료 처리됩니다. 잔여 소액을 넘어가려면 완료 처리를 누르세요.</p>' : '');
    renderPlan(cp.plan, $('#planSteps'));
    var md = $('#markDone');
    if (md) md.onclick = function () {
      confirmBox('리밸런싱 완료 처리', '보유 비중을 ' + st.stage + ' 기준으로 맞춘 것으로 기록합니다.', '완료 처리', function () {
        mutate(function (led) { addEntry(led, { type: 'rebalance', date: lastTradeDate(led) || todayKST(), stage: st.stage, tier: tier(), reason: 'manual' }); }, 'rebalance done ' + st.stage);
      });
    };
  }

  // holdings vs target
  var pos = cp.pos;
  var px = pricesLast();
  var w = st.weights[tier()];
  var names = Object.keys(w);
  Object.keys(pos.shares).forEach(function (t) { if (pos.shares[t] > 1e-9 && names.indexOf(t) < 0) names.push(t); });
  var V = pos.cash;
  names.forEach(function (t) { V += (pos.shares[t] || 0) * (px[t] || 0); });
  var rows = names.map(function (t) {
    var v = (pos.shares[t] || 0) * (px[t] || 0);
    var cw = V > 0 ? v / V : 0;
    return '<tr><td><b>' + esc(t) + '</b></td><td>' + fmt.sh(pos.shares[t] || 0) + '</td><td>' + fmt.usd(px[t]) + '</td><td>' + fmt.usd(v, 0) + '</td><td>' + fmt.pct(cw, 1, true) + '</td><td>' + fmt.pct(w[t] || 0, 0, true) + '</td></tr>';
  }).join('');
  $('#holdTbl').innerHTML = '<thead><tr><th>종목</th><th>보유</th><th>종가</th><th>평가</th><th>현재</th><th>목표</th></tr></thead><tbody>' + rows +
    '<tr><td>예수금' + (pos.held > 0 ? '<div class="tiny mute">출금 대기 ' + fmt.usd(pos.held, 0) + ' 포함</div>' : '') + '</td><td></td><td></td><td>' + fmt.usd(pos.cash, 0) + '</td><td>' + fmt.pct(V > 0 ? pos.cash / V : 0, 1, true) + '</td><td>0%</td></tr></tbody>';
  $('#holdAsOf').textContent = st.data_date + ' 종가';

  var o = C.opts(orderOpts());
  $('#howto').innerHTML =
    '<p style="margin:0 0 6px"><b>LOC 매수</b>: 지정가 이하로 종가가 정해지면 종가에 체결됩니다. 지정가를 전일 종가보다 ' + Math.round(o.buyBuffer[3] * 100) + '%(3배 ETF) 높게 넣으므로 더 비싸게 사는 것이 아니라, 그날 종가가 그보다 더 오를 때만 미체결이 됩니다. 증권사는 지정가 기준으로 돈을 묶어 두므로, 묶였다가 남는 돈은 다음 거래일에 SGOV 매수로 정리합니다.</p>' +
    '<p style="margin:0 0 6px"><b>' + (o.sellType === 'MOC' ? 'MOC 매도' : 'LOC 매도') + '</b>: ' + (o.sellType === 'MOC' ? '가격 조건 없이 종가에 팝니다.' : '종가가 지정가(전일 대비 -' + Math.round(o.sellBuffer * 100) + '%) 이상이면 종가에 팝니다. 하루 급락이 그보다 크면 미체결이 되니 다음 날 다시 확인하세요.') + '</p>' +
    '<p style="margin:0 0 6px"><b>SGOV</b>는 하루 가격 변동이 매우 작아 종가를 기다리지 않고 장중에 사고팝니다.</p>' +
    '<p style="margin:0" class="mute">삼성증권 mPOP의 LOC, MOC, 예약주문 메뉴 이름과 주문 마감 시각은 앱에서 확인해 주세요. 체결가는 증권사 체결 내역으로 기록하면 수익률이 정확해집니다.</p>';
  renderDeposit();
  renderWithdraw();
}

function lastTradeDate(led) {
  var d = null;
  (led.entries || []).forEach(function (e) { if (e.type === 'trade' && (!d || e.date > d)) d = e.date; });
  return d;
}

function renderDeposit() {
  var krw = parseNum($('#depKrw').value);
  var fx = parseNum($('#depFx').value);
  var el = $('#depFlow');
  if (!$('#depFx').placeholder.match(/\d/) || !$('#depFx').dataset.init) {
    if (D.state && D.state.fx && D.state.fx.usdkrw) $('#depFx').placeholder = '참고 ' + fmt.n(D.state.fx.usdkrw, 2);
    $('#depFx').dataset.init = '1';
  }
  if (!(krw > 0) || !(fx > 0)) {
    el.innerHTML = '<p class="tiny mute" style="margin:8px 0 0">환율은 삼성증권에서 실제로 환전한 환율을 넣어 주세요. 위 참고 환율은 시장 환율이라 다릅니다.</p>';
    return;
  }
  var usd = Math.floor(krw / fx * 100) / 100;
  var pos = C.positions(D.ledger);
  var pend = pendingNow(pos);
  var mode = pend.mode === 'rebalance' || pend.mode === 'initial' ? pend.mode : (pend.mode === 'empty' ? 'initial' : 'invest');
  var plan = null, err = null;
  try { plan = C.planOrders({ pos: pos, prices: pricesLast(), stage: D.state.stage, settings: orderOpts(), mode: mode, extraCash: usd }); } catch (e) { err = e.message; }
  el.innerHTML =
    '<div class="flow">' +
    '<div class="fs"><div class="n">1</div><div><b>환전</b><div class="big num">' + fmt.krw(krw) + ' → ' + fmt.usd(usd) + '</div>' +
    '<div class="small mute">환율 ' + fmt.n(fx, 2) + '원. 환전이 끝나면 기록하세요.</div>' +
    '<div class="row" style="margin-top:6px"><button class="btn sm pri" id="depRecord">환전 완료로 기록</button></div></div></div>' +
    '<div class="fs"><div class="n">2</div><div><b>주문</b> <span class="small mute">' + (mode === 'invest' ? '목표 비중보다 모자란 종목부터 채우기' : mode === 'initial' ? '첫 매수, ' + esc(D.state.stage) + ' 비율' : '리밸런싱에 새 돈 포함') + '</span><div id="depPlan"></div>' +
    (err ? '<p class="err small">' + esc(err) + '</p>' : '') + '<p class="tiny mute">환전을 기록하면 아래 지금 할 주문에 같은 내용이 나오고, 거기서 체결을 기록합니다.</p></div></div></div>';
  if (plan) renderPlan(plan, $('#depPlan'), { readonly: true });
  $('#depRecord').onclick = function () {
    mutate(function (led) { addEntry(led, { type: 'deposit', date: usSessionDate(), krw: krw, fx: fx, usd: usd }); }, 'deposit ' + usd)
      .then(function (ok) { if (ok) { $('#depKrw').value = ''; $('#depFx').value = ''; renderDeposit(); toast('환전을 기록했습니다. 아래 주문을 확인하세요'); } });
  };
}

function renderWithdraw() {
  var el = $('#wdFlow');
  if (!D.state) { el.innerHTML = ''; return; }
  var pos = C.positions(D.ledger);
  var hold = pos.holds.length ? pos.holds[pos.holds.length - 1] : null;
  if (!$('#wdFx').dataset.init && D.state.fx && D.state.fx.usdkrw) {
    $('#wdFx').placeholder = '참고 ' + fmt.n(D.state.fx.usdkrw, 2);
    $('#wdFx').dataset.init = '1';
  }
  $('#wdInputs').hidden = !!hold;
  if (hold) {
    var plan = null, err = null;
    try { plan = C.planOrders({ pos: pos, prices: pricesLast(), stage: D.state.stage, settings: orderOpts(), mode: 'withdraw', withdrawUsd: hold.usd }); } catch (e) { err = e.message; }
    var enough = pos.cash + 0.5 >= hold.usd;
    el.innerHTML = '<p style="margin:0"><b>출금 준비 중 ' + fmt.usd(hold.usd) + '</b>' + (hold.krw ? ' <span class="small mute">(' + fmt.krw(hold.krw) + ', 환율 ' + fmt.n(hold.fx, 2) + ')</span>' : '') + '</p>' +
      '<div id="wdPlan"></div>' + (err ? '<p class="err small">' + esc(err) + '</p>' : '') +
      '<p class="small">' + (enough ? '예수금 ' + fmt.usd(pos.cash) + '로 충분합니다. 환전해서 출금한 뒤 기록하세요.' : '예수금 ' + fmt.usd(pos.cash) + '. 매도 체결을 기록하면 출금 완료 버튼이 켜집니다.') + '</p>' +
      '<div class="row"><button class="btn sm pri" id="wdDone"' + (enough ? '' : ' disabled') + '>출금 완료로 기록</button><button class="btn sm" id="wdCancel">출금 취소</button></div>';
    if (plan && !plan.empty) renderPlan(plan, $('#wdPlan'));
    $('#wdDone').onclick = function () {
      var body = '<div class="grid2"><div><label class="f">날짜 (미국 거래일)</label><input class="in" type="date" name="date" value="' + esc(usSessionDate()) + '"></div>' +
        '<div><label class="f">출금한 달러</label><input class="in num" name="usd" inputmode="decimal" value="' + esc(hold.usd) + '"></div>' +
        '<div><label class="f">받은 원화</label><input class="in num" name="krw" inputmode="numeric" value="' + esc(hold.krw || '') + '"></div>' +
        '<div><label class="f">환율</label><input class="in num" name="fx" inputmode="decimal" value="' + esc(hold.fx || '') + '"></div></div>' +
        '<p class="tiny mute">실제 환전 결과로 고쳐 주세요. 원금에서 빠지는 금액은 받은 원화 기준입니다.</p>';
      openDialog('출금 완료 기록', body, [{ text: '취소' }, { text: '저장', cls: 'pri', onClick: function () {
        var f = readForm($('#dlgBody'));
        var usd = parseNum(f.usd), krw = parseNum(f.krw), fx = parseNum(f.fx);
        if (!(usd > 0)) { toast('출금한 달러를 넣어 주세요'); return false; }
        mutate(function (led) {
          led.entries = led.entries.filter(function (x) { return x.id !== hold.id; });
          addEntry(led, { type: 'withdraw', date: f.date, usd: usd, krw: krw > 0 ? krw : null, fx: fx > 0 ? fx : null });
        }, 'withdraw ' + usd);
      } }]);
    };
    $('#wdCancel').onclick = function () {
      confirmBox('출금 취소', '출금 준비를 취소합니다. 이미 판 종목이 있으면 남은 예수금은 다시 모자란 종목부터 채우는 주문으로 안내됩니다.', '취소하기', function () {
        mutate(function (led) { led.entries = led.entries.filter(function (x) { return x.id !== hold.id; }); }, 'cancel withdrawal');
      });
    };
    return;
  }
  var krw = parseNum($('#wdKrw').value);
  var fx = parseNum($('#wdFx').value);
  if (!(krw > 0) || !(fx > 0)) { el.innerHTML = ''; return; }
  var usd = Math.ceil(krw / fx * 100) / 100;
  var plan2 = null, err2 = null;
  try { plan2 = C.planOrders({ pos: pos, prices: pricesLast(), stage: D.state.stage, settings: orderOpts(), mode: 'withdraw', withdrawUsd: usd }); } catch (e) { err2 = e.message; }
  el.innerHTML = '<div class="big num" style="margin-top:8px">' + fmt.krw(krw) + ' ← ' + fmt.usd(usd) + '</div>' +
    '<div class="small mute">필요한 달러 (환율 ' + fmt.n(fx, 2) + ')</div><div id="wdPrev"></div>' + (err2 ? '<p class="err small">' + esc(err2) + '</p>' : '') +
    (plan2 && plan2.empty ? '<p class="small">예수금으로 충분해서 팔 종목이 없습니다.</p>' : '') +
    '<div class="row" style="margin-top:6px"><button class="btn sm pri" id="wdStart">출금 준비 시작</button></div>' +
    '<p class="tiny mute">시작하면 이 금액만큼 예수금을 묶어 두고, 남는 예수금 투자 안내에서 뺍니다.</p>';
  if (plan2 && !plan2.empty) renderPlan(plan2, $('#wdPrev'), { readonly: true });
  $('#wdStart').onclick = function () {
    mutate(function (led) { addEntry(led, { type: 'hold', date: usSessionDate(), usd: usd, krw: krw, fx: fx, note: '출금 준비' }); }, 'hold for withdrawal ' + usd)
      .then(function (ok) { if (ok) { $('#wdKrw').value = ''; $('#wdFx').value = ''; } });
  };
}

function priceOn(t, date) {
  var p = D.prices;
  if (!p || !p.close[t]) return null;
  var i = p.dates.indexOf(date);
  return i >= 0 ? p.close[t][i] : null;
}
function fillDate(stepKey) {
  var ns = nextSession();
  if (!ns) return todayKST();
  if (stepKey === 'post' && D.state.sessions[ns.i + 1]) return D.state.sessions[ns.i + 1].date;
  return ns.s.date;
}
function fillForm(od, date) {
  var known = priceOn(od.ticker, date);
  var px = known || od.price;
  var atClose = od.type === 'MOC' || od.type === 'LOC';
  var est = atClose && !known && px > 0;
  var note = !(px > 0) ? '증권사 체결 내역의 수량과 가격을 넣어 주세요.'
    : !atClose ? '장중 지정가 주문은 증권사 체결 내역의 실제 체결가로 고쳐 주세요.'
    : known ? '체결가는 그날 종가로 채웠습니다. LOC, MOC 주문은 종가에 체결되니 보통 그대로 두면 됩니다.'
    : '그날 종가가 아직 없어 전 거래일 종가로 채웠습니다. 그대로 저장하면 다음 날 아침 확정 종가로 고칠지 물어봅니다.';
  var fee = C.opts(orderOpts()).feeRate || 0;
  return '<div class="grid2"><div><label class="f">날짜 (미국 거래일)</label><input class="in" type="date" name="date" value="' + esc(date) + '"></div>' +
    '<div><label class="f">종목</label><input class="in" name="ticker" value="' + esc(od.ticker) + '"></div>' +
    '<div><label class="f">구분</label><select class="in" name="side"><option value="buy"' + (od.side === 'buy' ? ' selected' : '') + '>매수</option><option value="sell"' + (od.side === 'sell' ? ' selected' : '') + '>매도</option></select></div>' +
    '<div><label class="f">체결 수량</label><input class="in num" name="shares" inputmode="decimal" value="' + esc(fmt.sh(od.shares)) + '"></div>' +
    '<div><label class="f">체결가 ($)</label><input class="in num" name="price" inputmode="decimal" value="' + esc(px) + '"></div>' +
    '<div><label class="f">수수료 ($)</label><input class="in num" name="fee" inputmode="decimal" value="' + esc(C.round2(fee * od.shares * px)) + '"></div></div>' +
    '<input type="hidden" name="est" value="' + (est ? esc(px) : '') + '">' +
    '<p class="tiny mute">' + note + '</p>';
}
function readForm(root) {
  var o = {};
  $$('input,select,textarea', root).forEach(function (el) { if (el.name) o[el.name] = el.value; });
  return o;
}
function tradeFrom(f) {
  var e = { type: 'trade', date: f.date, ticker: String(f.ticker || '').trim().toUpperCase(), side: f.side, shares: parseNum(f.shares), price: parseNum(f.price), fee: parseNum(f.fee) || 0 };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(e.date) || !e.ticker || !(e.shares > 0) || !(e.price > 0)) return null;
  if (f.est && Math.abs(parseNum(f.est) - e.price) < 1e-9) e.est = true;
  return e;
}
function afterFills(led, mode) {
  // when a rebalance is fully done, record which stage the holdings now follow
  if (mode !== 'rebalance' && mode !== 'initial') return;
  try {
    var pos = C.positions(led);
    var plan = C.planOrders({ pos: pos, prices: pricesLast(), stage: D.state.stage, settings: orderOpts(), mode: 'rebalance' });
    var sells = plan.steps.pre.concat(plan.steps.close, plan.steps.post).filter(function (o) { return o.side === 'sell' && !o.extra; });
    var buyVal = plan.steps.pre.concat(plan.steps.close, plan.steps.post).filter(function (o) { return o.side === 'buy'; }).reduce(function (a, o) { return a + o.est; }, 0);
    if (!sells.length && buyVal < Math.max(C.opts(orderOpts()).minInvestUsd, 0.02 * plan.V)) {
      addEntry(led, { type: 'rebalance', date: lastTradeDate(led) || todayKST(), stage: D.state.stage, tier: tier(), reason: 'auto' });
      setTimeout(function () { toast('리밸런싱 완료로 기록했습니다 (' + D.state.stage + ')'); }, 400);
    }
  } catch (e) { /* prices missing: leave it to the manual button */ }
}
function fillDialog(od, stepKey) {
  var mode = pendingNow(C.positions(D.ledger)).mode;
  openDialog(od.ticker + ' ' + (od.side === 'buy' ? '매수' : '매도') + ' 체결 기록', fillForm(od, fillDate(stepKey)), [
    { text: '취소' },
    { text: '저장', cls: 'pri', onClick: function () {
      var e = tradeFrom(readForm($('#dlgBody')));
      if (!e) { toast('날짜, 수량, 체결가를 확인해 주세요'); return false; }
      mutate(function (led) { addEntry(led, e); afterFills(led, mode); }, e.side + ' ' + e.ticker + ' ' + e.shares);
    } }
  ]);
}
function fillAllDialog(list, stepKey) {
  var date = fillDate(stepKey);
  var mode = pendingNow(C.positions(D.ledger)).mode;
  var body = '<p class="small mute">각 체결가를 확인해 주세요. 종가 데이터가 있으면 종가로 채워 둡니다.</p>' + list.map(function (od, i) {
    var known = priceOn(od.ticker, date);
    var px = known || od.price;
    return '<div class="grid3" data-i="' + i + '" style="align-items:end;margin-bottom:6px"><div><label class="f">' + esc(od.ticker) + ' ' + (od.side === 'buy' ? '매수' : '매도') + ' 수량</label><input class="in num" name="shares" value="' + esc(fmt.sh(od.shares)) + '"></div>' +
      '<div><label class="f">체결가 ($)</label><input class="in num" name="price" value="' + esc(px) + '"></div>' +
      '<div><label class="f">수수료 ($)</label><input class="in num" name="fee" value="0"></div><input type="hidden" name="est" value="' + (known ? '' : esc(px)) + '"></div>';
  }).join('') + '<label class="f">날짜 (미국 거래일)</label><input class="in" type="date" id="allDate" value="' + esc(date) + '">';
  openDialog('종가 주문 체결 기록', body, [
    { text: '취소' },
    { text: '모두 저장', cls: 'pri', onClick: function () {
      var d = $('#allDate').value;
      var entries = [];
      var bad = false;
      $$('[data-i]', $('#dlgBody')).forEach(function (row) {
        var od = list[+row.dataset.i];
        var f = readForm(row);
        if (parseNum(f.shares) === 0) return;
        var e = tradeFrom({ date: d, ticker: od.ticker, side: od.side, shares: f.shares, price: f.price, fee: f.fee, est: f.est });
        if (!e) bad = true; else entries.push(e);
      });
      if (bad) { toast('수량과 체결가를 확인해 주세요'); return false; }
      mutate(function (led) { entries.forEach(function (e) { addEntry(led, e); }); afterFills(led, mode); }, 'fills ' + entries.length);
    } }
  ]);
}

// ------------------------------------------------------------------ records
var TYPE_KO = { deposit: '입금', withdraw: '출금', trade: '매매', cash: '현금', rebalance: '리밸런싱 완료', hold: '출금 준비' };
var CASH_KO = { dividend: '배당', fee: '수수료', interest: '이자', adjust: '예수금 맞춤', other: '기타' };
function renderRecords() {
  var list = C.sortEntries(D.ledger.entries).reverse();
  $('#recCount').textContent = list.length + '건';
  var html = '';
  var lastDay = null;
  list.forEach(function (e) {
    if (e.date !== lastDay) { html += '<div class="daysep">' + fmt.day(e.date) + ' ' + esc(e.date.slice(0, 4)) + '</div>'; lastDay = e.date; }
    var t = '', d = '', amt = '';
    if (e.type === 'deposit') { t = '입금'; d = fmt.krw(e.krw) + ', 환율 ' + fmt.n(e.fx, 2); amt = '+' + fmt.usd(e.usd); }
    else if (e.type === 'withdraw') { t = '출금'; d = e.krw ? fmt.krw(e.krw) : ''; amt = '-' + fmt.usd(e.usd); }
    else if (e.type === 'trade') { t = e.ticker + ' ' + (e.side === 'buy' ? '매수' : '매도') + ' ' + fmt.sh(e.shares) + '주'; d = '@ ' + fmt.usd(e.price) + (e.fee ? ', 수수료 ' + fmt.usd(e.fee) : '') + (e.est ? ', 종가 확정 전' : ''); amt = (e.side === 'buy' ? '-' : '+') + fmt.usd(e.shares * e.price); }
    else if (e.type === 'cash') { t = CASH_KO[e.kind] || '현금'; d = e.note || ''; amt = (e.usd > 0 ? '+' : '') + fmt.usd(e.usd); }
    else if (e.type === 'rebalance') { t = '리밸런싱 완료 ' + (e.stage || ''); d = e.reason === 'auto' ? '자동 기록' : e.reason === 'manual' ? '직접 완료 처리' : ''; }
    else if (e.type === 'hold') { t = '출금 준비 (예수금 묶어 둠)'; d = e.krw ? fmt.krw(e.krw) + ', 환율 ' + fmt.n(e.fx, 2) : ''; amt = fmt.usd(e.usd); }
    html += '<div class="ent"><div><div class="t">' + esc(t) + '</div><div class="d num">' + esc(d) + '</div></div><div class="amt num">' + esc(amt) + '</div>' +
      '<div class="acts">' + (e.type === 'hold' ? '' : '<button class="btn sm" data-edit="' + esc(e.id) + '">고치기</button>') + '<button class="btn sm" data-del="' + esc(e.id) + '">삭제</button></div></div>';
  });
  $('#records').innerHTML = html || '<p class="mute">기록이 없습니다.</p>';
  $$('[data-del]').forEach(function (b) {
    b.onclick = function () {
      confirmBox('기록 삭제', '이 기록을 지웁니다. 보유 수량과 수익률 계산이 바뀝니다.', '삭제', function () {
        var id = b.dataset.del;
        mutate(function (led) { led.entries = led.entries.filter(function (x) { return x.id !== id; }); }, 'delete entry');
      });
    };
  });
  $$('[data-edit]').forEach(function (b) {
    b.onclick = function () {
      var e = D.ledger.entries.filter(function (x) { return x.id === b.dataset.edit; })[0];
      if (e) entryDialog(e.type, e);
    };
  });
}

function entryDialog(type, e) {
  e = e || {};
  var today = todayKST();
  var body = '';
  if (type === 'deposit' || type === 'withdraw') {
    body = '<div class="grid2"><div><label class="f">날짜 (미국 거래일)</label><input class="in" type="date" name="date" value="' + esc(e.date || usSessionDate()) + '"></div>' +
      '<div><label class="f">원화</label><input class="in num" name="krw" inputmode="numeric" value="' + esc(e.krw || '') + '"></div>' +
      '<div><label class="f">환율</label><input class="in num" name="fx" inputmode="decimal" value="' + esc(e.fx || '') + '"></div>' +
      '<div><label class="f">달러 (비우면 계산)</label><input class="in num" name="usd" inputmode="decimal" value="' + esc(e.usd || '') + '"></div></div>';
  } else if (type === 'trade') {
    body = fillForm({ ticker: e.ticker || 'TQQQ', side: e.side || 'buy', shares: e.shares || 0, price: e.price || 0 }, e.date || today);
    if (e.fee !== undefined) body = body.replace(/name="fee" inputmode="decimal" value="[^"]*"/, 'name="fee" inputmode="decimal" value="' + esc(e.fee) + '"');
  } else if (type === 'cash') {
    body = '<div class="grid2"><div><label class="f">날짜</label><input class="in" type="date" name="date" value="' + esc(e.date || today) + '"></div>' +
      '<div><label class="f">종류</label><select class="in" name="kind">' + Object.keys(CASH_KO).map(function (k) { return '<option value="' + k + '"' + (e.kind === k ? ' selected' : '') + '>' + CASH_KO[k] + '</option>'; }).join('') + '</select></div>' +
      '<div><label class="f">금액 ($, 나가면 -)</label><input class="in num" name="usd" inputmode="decimal" value="' + esc(e.usd || '') + '"></div>' +
      '<div><label class="f">메모</label><input class="in" name="note" value="' + esc(e.note || '') + '"></div></div><p class="tiny mute">배당은 세후 입금액을 넣으세요.</p>';
  } else if (type === 'reconcile') {
    var pos = C.positions(D.ledger);
    body = '<p class="small">앱 계산 예수금 <b class="num">' + fmt.usd(pos.cash) + '</b></p><label class="f">증권사 앱의 실제 달러 예수금</label><input class="in num" name="actual" inputmode="decimal">' +
      '<p class="tiny mute">차이는 배당, 수수료, 이자 같은 현금 조정으로 기록되고 원금에는 넣지 않습니다.</p>';
  } else if (type === 'rebalance') {
    body = '<div class="grid2"><div><label class="f">날짜</label><input class="in" type="date" name="date" value="' + esc(e.date || today) + '"></div><div><label class="f">단계</label><select class="in" name="stage">' + C.STAGES.map(function (s) { return '<option' + (e.stage === s ? ' selected' : '') + '>' + s + '</option>'; }).join('') + '</select></div></div>';
  }
  var titles = { deposit: '입금(환전) 기록', withdraw: '출금 기록', trade: '매매 기록', cash: '배당, 수수료 기록', reconcile: '예수금 맞추기', rebalance: '리밸런싱 완료 기록' };
  openDialog((e.id ? '고치기: ' : '') + titles[type], body, [
    { text: '취소' },
    { text: '저장', cls: 'pri', onClick: function () {
      var f = readForm($('#dlgBody'));
      var n;
      if (type === 'deposit' || type === 'withdraw') {
        var krw = parseNum(f.krw), fx = parseNum(f.fx), usd = parseNum(f.usd);
        if (!(usd > 0) && krw > 0 && fx > 0) usd = Math.floor(krw / fx * 100) / 100;
        if (!(usd > 0)) { toast('달러 금액이나 원화와 환율을 넣어 주세요'); return false; }
        n = { type: type, date: f.date, krw: krw > 0 ? krw : null, fx: fx > 0 ? fx : null, usd: usd };
      } else if (type === 'trade') {
        n = tradeFrom(f);
        if (!n) { toast('날짜, 종목, 수량, 체결가를 확인해 주세요'); return false; }
      } else if (type === 'cash') {
        var u = parseNum(f.usd);
        if (!isNum(u) || u === 0) { toast('금액을 넣어 주세요'); return false; }
        n = { type: 'cash', date: f.date, kind: f.kind, usd: u, note: f.note || '' };
      } else if (type === 'reconcile') {
        var act = parseNum(f.actual);
        if (!isNum(act)) { toast('실제 예수금을 넣어 주세요'); return false; }
        var diff = C.round2(act - C.positions(D.ledger).cash);
        if (Math.abs(diff) < 0.005) { toast('이미 같습니다'); return true; }
        n = { type: 'cash', date: today, kind: 'adjust', usd: diff, note: '실제 예수금 ' + act };
      } else if (type === 'rebalance') {
        n = { type: 'rebalance', date: f.date, stage: f.stage, tier: e.tier || tier(), reason: 'manual' };
      }
      var id = e.id;
      mutate(function (led) {
        if (id) {
          led.entries = led.entries.map(function (x) { if (x.id !== id) return x; n.id = id; n.ts = x.ts; return n; });
        } else addEntry(led, n);
      }, (id ? 'edit ' : 'add ') + n.type);
    } }
  ]);
}

// ------------------------------------------------------------------ performance
function renderPerf() {
  var perf = null;
  try { perf = C.performance(D.ledger, D.prices, D.state && D.state.fx.usdkrw); } catch (e) { perf = null; }
  if (!perf || !perf.metrics) {
    var p0 = C.positions(D.ledger);
    $('#perfStats').innerHTML = '';
    $('#perfChart').innerHTML = '<p class="mute small">기록 이후 종가가 쌓이면(다음 날 아침부터) 그래프와 기간 수익률이 나옵니다.</p>';
    $('#perfTbl').innerHTML = '';
    $('#perfAsOf').textContent = '';
    if (!p0.count) { $('#perfTop').innerHTML = '<p class="mute">기록이 생기면 수익률이 나옵니다.</p>'; return; }
    var px0 = pricesLast(), v0 = p0.cash;
    for (var t0 in p0.shares) v0 += p0.shares[t0] * (px0[t0] || 0);
    var fx0 = D.state && D.state.fx.usdkrw;
    $('#perfTop').innerHTML =
      '<div class="kv"><div class="k">평가금액 (최근 종가 기준)</div><div class="v num">' + fmt.usd(v0, 0) + '</div><div class="s num">' + (fx0 ? fmt.krw(v0 * fx0) : '') + '</div></div>' +
      '<div class="kv"><div class="k">원금</div><div class="v num">' + fmt.krw(p0.principalKrw) + '</div><div class="s num">' + fmt.usd(p0.principalUsd, 0) + '</div></div>';
    return;
  }
  var m = perf.metrics;
  $('#perfAsOf').textContent = perf.asOf + ' 종가';
  $('#perfTop').innerHTML =
    '<div class="kv"><div class="k">평가금액</div><div class="v num">' + fmt.usd(perf.valueUsd, 0) + '</div><div class="s num">' + fmt.krw(perf.valueKrw) + '</div></div>' +
    '<div class="kv"><div class="k">원금</div><div class="v num">' + fmt.krw(perf.principalKrw) + '</div><div class="s num">' + fmt.usd(perf.principalUsd, 0) + '</div></div>';
  var short = m.days < 365;
  $('#perfStats').innerHTML = [
    ['누적 수익률 (원화)', fmt.pct(perf.retKrw, 2), cls(perf.retKrw), '환율 포함'],
    ['누적 수익률 (달러)', fmt.pct(perf.retUsd, 2), cls(perf.retUsd), '평가손익 ' + fmt.usd(perf.pnlUsd, 0)],
    ['연평균', short ? '-' : fmt.pct(m.cagr, 1), cls(m.cagr, 1), short ? '1년 이상부터 표시' : '시간가중'],
    ['월평균', fmt.pct(m.mavg, 2), cls(m.mavg), m.months + '개월 산술평균'],
    ['최대 낙폭', fmt.pct(m.mdd, 1), m.mdd < 0 ? 'down' : '', m.mdd < 0 ? ymd(m.mddPeak) + '~' + ymd(m.mddTrough) : '-'],
    ['시간가중 누적', fmt.pct(m.cum, 2), cls(m.cum), '입출금 영향 제외']
  ].map(function (x) {
    return '<div class="kv"><div class="k">' + x[0] + '</div><div class="v num ' + x[2] + '">' + x[1] + '</div><div class="s">' + esc(x[3]) + '</div></div>';
  }).join('');
  var dates = perf.curve.map(function (c) { return c.date; });
  drawLines($('#perfChart'), {
    dates: dates, height: 220, log: false,
    series: [
      { name: '평가금액', color: 'var(--c1)', values: perf.curve.map(function (c) { return c.value; }) },
      { name: '원금', color: 'var(--sub)', dash: true, values: perf.curve.map(function (c) { return c.principalUsd; }) }
    ],
    fmtY: function (v) { return fmt.usd(v, 0); }, fmtTip: function (v) { return fmt.usd(v, 0); }, endLabels: true
  });
  var pos = C.positions(D.ledger);
  var px = pricesLast();
  var V = perf.valueUsd;
  var rows = Object.keys(pos.shares).filter(function (t) { return pos.shares[t] > 1e-9; }).map(function (t) {
    var v = pos.shares[t] * (px[t] || 0);
    var avg = pos.cost[t] / pos.shares[t];
    var r = (px[t] || 0) / avg - 1;
    return '<tr><td><b>' + esc(t) + '</b></td><td>' + fmt.sh(pos.shares[t]) + '</td><td>' + fmt.usd(avg) + '</td><td>' + fmt.usd(v, 0) + '</td><td>' + fmt.pct(v / V, 1, true) + '</td><td class="' + cls(r, 1) + '">' + fmt.pct(r, 1) + '</td></tr>';
  }).join('');
  $('#perfTbl').innerHTML = '<thead><tr><th>종목</th><th>수량</th><th>평균단가</th><th>평가</th><th>비중</th><th>손익</th></tr></thead><tbody>' + rows +
    '<tr><td>예수금</td><td></td><td></td><td>' + fmt.usd(pos.cash, 0) + '</td><td>' + fmt.pct(pos.cash / V, 1, true) + '</td><td></td></tr></tbody>';
  renderTrack(perf);
}

// ------------------------------------------------------------------ compare
var CMP = { Max: { name: '2.0 Max', color: 'var(--c1)' }, Core: { name: '2.0 Core', color: 'var(--c2)' }, Base: { name: '2.0 Base', color: 'var(--c3)' },
  QQQ: { name: 'QQQ', color: 'var(--c4)' }, QLD: { name: 'QLD', color: 'var(--c5)' }, TQQQ: { name: 'TQQQ', color: 'var(--c6)' } };
var cmpState = { preset: 'tqqq', on: { Max: true, Core: true, Base: true, QQQ: true, QLD: true, TQQQ: true } };
var comparePromise = null;
function loadCompare() {
  if (D.compare) return Promise.resolve(D.compare);
  if (!comparePromise) {
    comparePromise = (mode === 'repo' ? ghRaw('out/compare.json', 'state') : mode === 'local' ? pubGet('compare.json') : fetch('demo/compare.json').then(function (r) { return r.json(); }))
      .then(function (c) { D.compare = c; return c; }, function (e) { comparePromise = null; throw e; });
  }
  return comparePromise;
}
function ensureCompare() {
  if (D.compare) { renderCompare(); return; }
  $('#cmpChart').innerHTML = '<p class="mute">비교 데이터를 불러오는 중</p>';
  loadCompare().then(renderCompare, function (e) { $('#cmpChart').innerHTML = '<p class="err">불러오기 실패: ' + esc(e.message) + '</p>'; });
}
// Period picker: built once per preset list, then only the pill travels to the new choice.
var cmpPill = null, cmpSig = '';
function periodPicker(presets) {
  var row = $('#cmpPeriods');
  var sig = presets.map(function (p) { return p.key + ':' + p.label; }).join('|');
  var fresh = sig !== cmpSig || !row.querySelector('.trk');
  if (fresh) {
    cmpSig = sig;
    row.innerHTML = '<div class="trk"><span class="thumb" aria-hidden="true"></span>' + presets.map(function (p) {
      return '<button role="tab" aria-selected="false" data-p="' + p.key + '">' + esc(p.label) + '</button>';
    }).join('') + '</div>';
    cmpPill = new UI.Pill($('.trk', row), $('.thumb', row));
    $$('[data-p]', row).forEach(function (b) {
      b.onclick = function () { if (cmpState.preset !== b.dataset.p) { cmpState.preset = b.dataset.p; renderCompare(); } };
    });
  }
  var sel = null;
  $$('[data-p]', row).forEach(function (b) {
    var on = b.dataset.p === cmpState.preset;
    b.setAttribute('aria-selected', String(on));
    if (on) sel = b;
  });
  if (!sel) sel = row.querySelector('[data-p]');
  cmpPill.to(sel, fresh);
  // Keep the choice in view when the row is wider than the card.
  if (sel && row.scrollWidth > row.clientWidth) {
    var l = sel.offsetLeft + sel.parentNode.offsetLeft, r = l + sel.offsetWidth;
    if (l < row.scrollLeft + 24 || r > row.scrollLeft + row.clientWidth - 24) {
      row.scrollTo({ left: l - (row.clientWidth - sel.offsetWidth) / 2, behavior: fresh || UI.reduced() ? 'auto' : 'smooth' });
    }
  }
}
function placePeriodPill() {
  var sel = $('#cmpPeriods [aria-selected=true]');
  if (cmpPill && sel && sel.offsetWidth) cmpPill.to(sel, true);
}

function renderCompare() {
  var c = D.compare;
  if (!c) return;
  var presets = c.presets.slice();
  var first = C.positions(D.ledger).firstDate;
  if (first) presets.splice(presets.length - 1, 0, { key: 'mine', label: '내 시작일 이후', base: first });
  periodPicker(presets);
  $('#cmpSeries').innerHTML = Object.keys(CMP).map(function (k) {
    return '<button class="chip" aria-pressed="' + !!cmpState.on[k] + '" data-s="' + k + '"><span class="key" style="background:' + CMP[k].color + '"></span>' + esc(CMP[k].name) + '</button>';
  }).join('');
  $$('#cmpSeries [data-s]').forEach(function (b) {
    b.onclick = function () {
      cmpState.on[b.dataset.s] = !cmpState.on[b.dataset.s];
      if (!Object.keys(cmpState.on).some(function (k) { return cmpState.on[k]; })) cmpState.on[b.dataset.s] = true;
      renderCompare();
    };
  });
  var preset = presets.filter(function (p) { return p.key === cmpState.preset; })[0] || presets[0];
  var b = C.windowFrom(c.dates, preset.base);
  var dates = c.dates.slice(b);
  $('#cmpRange').textContent = dates[0] + ' ~ ' + dates[dates.length - 1];
  var keys = Object.keys(CMP).filter(function (k) { return cmpState.on[k]; });
  var series = keys.map(function (k) {
    var v = c.series[k];
    var base = v[b];
    return { key: k, name: CMP[k].name, color: CMP[k].color, values: v.slice(b).map(function (x) { return x / base; }) };
  });
  drawLines($('#cmpChart'), {
    dates: dates, series: series, log: true, height: 280, endLabels: series.length <= 4,
    fmtY: function (v) { return (v >= 10 ? Math.round(v) : +v.toFixed(v < 1 ? 2 : 1)) + '배'; },
    fmtTip: function (v) { return fmt.pct(v - 1, 1); }
  });
  var dd = series.map(function (s) {
    var peak = -Infinity;
    return { key: s.key, name: s.name, color: s.color, values: s.values.map(function (x) { peak = Math.max(peak, x); return x / peak - 1; }) };
  });
  drawLines($('#ddChart'), { dates: dates, series: dd, log: false, height: 200, fmtY: function (v) { return Math.round(v * 100) + '%'; }, fmtTip: function (v) { return fmt.pct(v, 1); } });
  var rows = Object.keys(CMP).map(function (k) {
    var v = c.series[k].slice(b);
    var m = C.metrics(dates, v);
    var cg = m.days >= 365 ? m.cagr : null;
    return '<tr' + (cmpState.on[k] ? '' : ' style="opacity:.5"') + '><td class="nw"><span class="key" style="display:inline-block;width:12px;height:3px;border-radius:2px;margin-right:6px;vertical-align:3px;background:' + CMP[k].color + '"></span><b>' + esc(CMP[k].name) + '</b></td><td class="' + cls(m.cum) + '">' + fmt.pct(m.cum, 0) + '</td><td class="' + cls(cg) + '">' + (cg === null ? '-' : fmt.pct(cg, 1)) + '</td><td class="' + cls(m.mavg) + '">' + fmt.pct(m.mavg, 2) + '</td><td class="down">' + fmt.pct(m.mdd, 1) + '<div class="tiny mute nw">' + esc(ym(m.mddPeak)) + '~' + esc(ym(m.mddTrough)) + '</div></td></tr>';
  }).join('');
  $('#cmpTbl').innerHTML = '<thead><tr><th>전략</th><th>누적</th><th>연평균</th><th>월평균</th><th>최대 낙폭</th></tr></thead><tbody>' + rows + '</tbody>';
  var af = c.actual_from || {};
  $('#cmpNotes').innerHTML = '2.0 전략은 판정 다음 거래일 종가 매매, 판정 변경과 반기마다 목표 비중으로 리밸런싱. 수수료, 환전 비용, 세금은 빠져 있습니다.<br>' +
    '실제 ETF 데이터 시작: QQQ ' + esc(af.QQQ || '-') + ', QLD ' + esc(af.QLD || '-') + ', TQQQ ' + esc(af.TQQQ || '-') + ', UPRO ' + esc(af.UPRO || '-') + ', SGOV ' + esc(af.SGOV || '-') +
    '. 그 전은 지수로 만든 합성 수익률(3배는 지수 3배에서 금리 2배와 보수 0.95% 차감)이고, QNDX와 SPYM은 QQQ와 SPY로 대신했습니다. 월평균은 월별 수익률의 산술평균입니다.';
}

// ------------------------------------------------------------------ chart
function drawLines(el, o) {
  el.__o = o;
  if (!el.__ro && window.ResizeObserver) {
    var ro = new ResizeObserver(function () { if (el.__w !== el.clientWidth) paint(el); });
    ro.observe(el);
    el.__ro = ro;
  }
  paint(el);
}
function paint(el) {
  var o = el.__o;
  var W = el.clientWidth || 600;
  el.__w = W;
  var H = o.height || 240;
  var n = o.dates.length;
  if (n < 2) { el.innerHTML = '<p class="mute small">표시할 기간이 짧습니다.</p>'; return; }
  var lab = o.endLabels ? 70 : 10;
  var m = { l: 50, r: lab, t: 12, b: o.strip ? 44 : 24 };
  var pw = W - m.l - m.r, ph = H - m.t - m.b;
  var lo = Infinity, hi = -Infinity;
  o.series.forEach(function (s) { s.values.forEach(function (v) { if (isNum(v) && (!o.log || v > 0)) { lo = Math.min(lo, v); hi = Math.max(hi, v); } }); });
  if (!isFinite(lo)) { el.innerHTML = ''; return; }
  var tf = o.log ? Math.log : function (x) { return x; };
  var a = tf(lo), z = tf(hi);
  if (z - a < 1e-9) { a -= 1; z += 1; }
  var pad = (z - a) * 0.06;
  a -= pad; z += pad;
  if (!o.log && lo >= 0 && a < 0) a = Math.min(0, lo);
  if (!o.log && hi <= 0) z = Math.max(0, hi) + pad * 0.3;
  var X = function (i) { return m.l + pw * i / (n - 1); };
  var Y = function (v) { return m.t + ph * (1 - (tf(v) - a) / (z - a)); };
  // y ticks
  var ticks = [];
  if (o.log) {
    var e0 = Math.floor(Math.log10(Math.exp(a))), e1 = Math.ceil(Math.log10(Math.exp(z)));
    var muls = (e1 - e0) > 3 ? [1] : (e1 - e0) > 1 ? [1, 2, 5] : [1, 1.5, 2, 3, 5, 7];
    for (var e = e0; e <= e1; e++) muls.forEach(function (k) { var v = k * Math.pow(10, e); if (tf(v) >= a && tf(v) <= z) ticks.push(v); });
  } else {
    var span = z - a, step = Math.pow(10, Math.floor(Math.log10(span / 4)));
    [1, 2, 2.5, 5, 10].some(function (k) { if (span / (step * k) <= 5) { step *= k; return true; } return false; });
    for (var v = Math.ceil(a / step) * step; v <= z; v += step) ticks.push(+v.toFixed(10));
  }
  var g = '';
  ticks.forEach(function (v) {
    var y = Y(v);
    g += '<line class="gl" x1="' + m.l + '" x2="' + (W - m.r) + '" y1="' + y + '" y2="' + y + '"/><text x="' + (m.l - 6) + '" y="' + (y + 4) + '" text-anchor="end">' + esc(o.fmtY(v)) + '</text>';
  });
  // x ticks (years or months)
  var y0 = +o.dates[0].slice(0, 4), y1 = +o.dates[n - 1].slice(0, 4);
  var xt = [];
  if (y1 - y0 >= 2) {
    var every = Math.max(1, Math.ceil((y1 - y0) / Math.max(2, Math.floor(pw / 46))));
    for (var i = 1; i < n; i++) if (o.dates[i].slice(0, 4) !== o.dates[i - 1].slice(0, 4) && (+o.dates[i].slice(0, 4)) % every === 0) xt.push([i, o.dates[i].slice(0, 4)]);
  } else {
    var months = [];
    for (var j = 1; j < n; j++) if (o.dates[j].slice(0, 7) !== o.dates[j - 1].slice(0, 7)) months.push(j);
    var ev = Math.max(1, Math.ceil(months.length / Math.max(2, Math.floor(pw / 60))));
    months.forEach(function (j, k) { if (k % ev === 0) xt.push([j, (+o.dates[j].slice(5, 7)) + '월']); });
  }
  xt.forEach(function (t) { g += '<text x="' + X(t[0]) + '" y="' + (H - 6) + '" text-anchor="middle">' + esc(t[1]) + '</text>'; });
  g += '<line class="ax" x1="' + m.l + '" x2="' + (W - m.r) + '" y1="' + (m.t + ph) + '" y2="' + (m.t + ph) + '"/>';
  if (!o.log && a < 0 && z > 0) g += '<line class="ax" x1="' + m.l + '" x2="' + (W - m.r) + '" y1="' + Y(0) + '" y2="' + Y(0) + '"/>';
  // lines: min/max per pixel bucket keeps peaks and troughs
  var bucket = Math.max(1, Math.floor(n / Math.max(pw, 1)));
  o.series.forEach(function (s) {
    var d = '';
    var pen = false;
    for (var i = 0; i < n; i += bucket) {
      var lo_i = -1, hi_i = -1;
      for (var k = i; k < Math.min(n, i + bucket); k++) {
        var v = s.values[k];
        if (!isNum(v) || (o.log && v <= 0)) continue;
        if (lo_i < 0 || v < s.values[lo_i]) lo_i = k;
        if (hi_i < 0 || v > s.values[hi_i]) hi_i = k;
      }
      if (lo_i < 0) { pen = false; continue; }
      var pts = lo_i < hi_i ? [lo_i, hi_i] : lo_i > hi_i ? [hi_i, lo_i] : [lo_i];
      pts.forEach(function (k) { d += (pen ? 'L' : 'M') + X(k).toFixed(1) + ' ' + Y(s.values[k]).toFixed(1); pen = true; });
    }
    g += '<path d="' + d + '" fill="none" stroke="' + s.color + '" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"' + (s.dash ? ' stroke-dasharray="5 4"' : '') + '/>';
  });
  // end labels, nudged apart
  if (o.endLabels) {
    var ends = o.series.map(function (s) { var v = s.values[n - 1]; return { s: s, y: isNum(v) ? Y(v) : null, v: v }; }).filter(function (x) { return x.y !== null; });
    ends.sort(function (p, q) { return p.y - q.y; });
    for (var q = 1; q < ends.length; q++) if (ends[q].y - ends[q - 1].y < 14) ends[q].y = ends[q - 1].y + 14;
    ends.forEach(function (x) {
      g += '<text class="lab" x="' + (W - m.r + 6) + '" y="' + (x.y + 4) + '">' + esc(x.s.name) + '</text>';
    });
  }
  if (o.strip) {
    var sy = m.t + ph + 8;
    var run = 0;
    for (var si = 1; si <= n; si++) {
      if (si === n || o.strip.values[si] !== o.strip.values[run]) {
        var x0 = run === 0 ? X(0) : (X(run - 1) + X(run)) / 2;
        var x1 = si === n ? X(n - 1) : (X(si - 1) + X(si)) / 2;
        g += '<rect x="' + x0.toFixed(1) + '" y="' + sy + '" width="' + Math.max(1, x1 - x0).toFixed(1) + '" height="10" fill="' + (o.strip.colors[o.strip.values[run]] || '#999') + '"/>';
        run = si;
      }
    }
  }
  g += '<line class="xh" id="xh" x1="0" x2="0" y1="' + m.t + '" y2="' + (m.t + ph + (o.strip ? 18 : 0)) + '" visibility="hidden"/>';
  el.innerHTML = '<svg viewBox="0 0 ' + W + ' ' + H + '" height="' + H + '" role="img" aria-label="' + esc(o.series.map(function (s) { return s.name; }).join(', ')) + ' 추이">' + g +
    '<rect x="' + m.l + '" y="' + m.t + '" width="' + pw + '" height="' + ph + '" fill="transparent" id="hit"/></svg><div class="tip" hidden></div>';
  var svg = el.querySelector('svg'), tip = el.querySelector('.tip'), xh = el.querySelector('#xh'), hit = el.querySelector('#hit');
  function at(clientX) {
    var r = svg.getBoundingClientRect();
    var x = (clientX - r.left) * (W / r.width);
    var i = Math.round((x - m.l) / pw * (n - 1));
    i = Math.max(0, Math.min(n - 1, i));
    xh.setAttribute('x1', X(i)); xh.setAttribute('x2', X(i)); xh.setAttribute('visibility', 'visible');
    tip.hidden = false;
    tip.innerHTML = '';
    var dd = document.createElement('div');
    dd.className = 'd';
    dd.textContent = o.dates[i] + (o.strip ? ', ' + o.strip.values[i] : '');
    tip.appendChild(dd);
    o.series.map(function (s) { return { s: s, v: s.values[i] }; }).sort(function (p, q) { return (q.v || 0) - (p.v || 0); }).forEach(function (x) {
      var row = document.createElement('div');
      row.className = 'r';
      var nm = document.createElement('span');
      nm.className = 'n';
      var key = document.createElement('i');
      key.style.background = x.s.color;
      nm.appendChild(key);
      nm.appendChild(document.createTextNode(x.s.name));
      var val = document.createElement('b');
      val.textContent = isNum(x.v) ? o.fmtTip(x.v) : '-';
      row.appendChild(nm);
      row.appendChild(val);
      tip.appendChild(row);
    });
    var px = X(i) * (r.width / W);
    var left = px + 12;
    if (left + tip.offsetWidth > r.width) left = px - tip.offsetWidth - 12;
    tip.style.left = Math.max(0, left) + 'px';
    tip.style.top = '6px';
  }
  hit.addEventListener('pointermove', function (ev) { at(ev.clientX); });
  hit.addEventListener('pointerdown', function (ev) { at(ev.clientX); });
  hit.addEventListener('pointerleave', function () { tip.hidden = true; xh.setAttribute('visibility', 'hidden'); });
}

// ------------------------------------------------------------------ settings
function renderSettings() {
  $('#cfOwner').value = cfg.owner;
  $('#cfRepo').value = cfg.repo;
  $('#cfToken').value = cfg.token ? '••••••••' + cfg.token.slice(-4) : '';
  $('#kkKey').value = cfg.kakaoKey || '';
  $('#kkRedirect').textContent = REDIRECT;
  var k = D.kakao || {};
  var map = { ok: '연결됨', not_configured: 'GitHub 비밀값(KAKAO_REST_KEY)이 아직 없습니다', auth_needed: '카카오 로그인 연결이 필요합니다', error: '오류', auth_failed: '연결 실패', disabled: '꺼짐', demo: '샘플 모드' };
  $('#kkStatus').textContent = '상태: ' + (map[k.status] || '확인 전') + (k.last_sent_at ? ', 마지막 발송 ' + fmt.kst(k.last_sent_at) : '') + (k.error ? ' (' + k.error + ')' : '');
  var o = C.opts(orderOpts());
  $('#stSell').value = o.sellType;
  $('#stSellBuf').value = +(o.sellBuffer * 100).toFixed(2);
  $('#stBuf3').value = +(o.buyBuffer[3] * 100).toFixed(2);
  $('#stBuf2').value = +(o.buyBuffer[2] * 100).toFixed(2);
  $('#stMin').value = o.minInvestUsd;
  $('#stFee').value = +((o.feeRate || 0) * 100).toFixed(4);
  renderTierCard();
  $('#ver').textContent = ({ demo: '샘플 모드. ', local: '이 휴대폰 전용. ' }[mode] || '') + '판정 ' + (D.state ? D.state.data_date : '-') + ', 불러온 시각 ' + (D.loadedAt ? fmt.kst(D.loadedAt.toISOString()) : '-');
  $('#demoBtn').textContent = mode === 'demo' ? '내 데이터로 보기' : '샘플 데이터로 보기';
}
// ------------------------------------------------------------------ tier (운용 방식)
/* Max, Core and Base share the same stage; each stage holds different funds and leverage.
 * The table shows that difference and the backtest of each tier since 1991. */
var TIER_NAMES = ['Max', 'Core', 'Base'];
var STAGE_ORDER = ['TRIPOD', 'BIPOD', 'MONOPOD', 'NOPOD'];
var tierPill = null;
function tierLeverage(t, stage) {
  var w = C.TIERS[t][stage], x = 0;
  for (var k in w) x += w[k] * (C.LEVERAGE[k] || 0);
  return Math.round(x * 100) / 100;
}
function tierFunds(t) {
  var out = [];
  STAGE_ORDER.forEach(function (s) { Object.keys(C.TIERS[t][s]).forEach(function (k) { if (k !== 'SGOV' && out.indexOf(k) < 0) out.push(k); }); });
  return out;
}
function weightText(w) {
  return Object.keys(w).map(function (k) { return k + ' ' + Math.round(w[k] * 100); }).join(', ');
}
function renderTierCard() {
  var row = $('#tierSeg');
  var fresh = !row.querySelector('.trk');
  if (fresh) {
    row.innerHTML = '<div class="trk"><span class="thumb" aria-hidden="true"></span>' + TIER_NAMES.map(function (t) {
      return '<button role="tab" aria-selected="false" data-tier="' + t + '">' + t + '</button>';
    }).join('') + '</div>';
    tierPill = new UI.Pill($('.trk', row), $('.thumb', row));
    $$('[data-tier]', row).forEach(function (b) { b.onclick = function () { setTier(b.dataset.tier); }; });
  }
  var cur = tier(), sel = null;
  $$('[data-tier]', row).forEach(function (b) {
    var on = b.dataset.tier === cur;
    b.setAttribute('aria-selected', String(on));
    if (on) sel = b;
  });
  if (sel && sel.offsetWidth) tierPill.to(sel, fresh);
  $('#tierWhere').textContent = { repo: '카톡 주문에도 적용', local: '이 휴대폰에 저장', demo: '샘플' }[mode] || '';
  var st = D.state;
  if (st && C.TIERS[cur][st.stage]) {
    $('#tierNow').textContent = '지금 판정 ' + st.stage + '에서 ' + cur + '는 ' + tierLeverage(cur, st.stage) + '배입니다 (' + weightText(C.TIERS[cur][st.stage]) + ').';
  }
  var m = D.compare && D.compare.metrics && D.compare.metrics.all;
  var cell = function (t, html) { return '<td class="' + (t === cur ? 'on' : '') + '">' + html + '</td>'; };
  var head = '<thead><tr><th>판정</th>' + TIER_NAMES.map(function (t) { return '<th class="' + (t === cur ? 'on' : '') + '">' + t + '</th>'; }).join('') + '</tr></thead>';
  var rows = ['<tr><td>종목</td>' + TIER_NAMES.map(function (t) { return cell(t, '<span class="tk">' + tierFunds(t).join(', ') + '</span>'); }).join('') + '</tr>'];
  STAGE_ORDER.forEach(function (s) {
    rows.push('<tr><td>' + s + (st && st.stage === s ? '<span class="nowtag">지금</span>' : '') + '</td>' + TIER_NAMES.map(function (t) {
      var x = tierLeverage(t, s);
      return cell(t, x > 0 ? x + '배' : '현금');
    }).join('') + '</tr>');
  });
  rows.push('<tr><td>연평균 수익률</td>' + TIER_NAMES.map(function (t) { return cell(t, m && m[t] ? fmt.pct(m[t].cagr, 1, true) : '-'); }).join('') + '</tr>');
  rows.push('<tr><td>최대 낙폭</td>' + TIER_NAMES.map(function (t) { return cell(t, m && m[t] ? fmt.pct(m[t].mdd, 1) : '-'); }).join('') + '</tr>');
  $('#tierTbl').innerHTML = head + '<tbody>' + rows.join('') + '</tbody>';
  if (!m) loadCompare().then(function () { if (current === 'settings') renderTierCard(); }, function () { /* table keeps '-' */ });
}
function placeTierPill() {
  var sel = $('#tierSeg [aria-selected=true]');
  if (tierPill && sel && sel.offsetWidth) tierPill.to(sel, true);
}
function setTier(t) {
  var prev = tier();
  if (t === prev || C.TIERS[t] === undefined) return;
  // move the selection at once; undo it if saving fails
  $$('#tierSeg [data-tier]').forEach(function (b) { b.setAttribute('aria-selected', String(b.dataset.tier === t)); });
  tierPill.to($('#tierSeg [data-tier="' + t + '"]'));
  var done = function () {
    renderAll();
    renderTierCard();
    toast(t + ' 기준으로 바꿨습니다' + (mode === 'repo' ? '. 카톡 주문도 다음 실행부터 ' + t + ' 기준입니다' : ''), 'ok');
  };
  if (mode === 'local') {
    var ls = store.get(LOCAL_SETTINGS_KEY, null) || {};
    ls.tier = t;
    store.set(LOCAL_SETTINGS_KEY, ls);
    D.settings = localSettings();
    done();
  } else if (mode === 'demo') {
    D.settings = Object.assign({}, D.settings, { tier: t });
    done();
  } else {
    getFile('data/settings.json').then(function (f) {
      var s = f.json;
      s.tier = t;
      return putFile('data/settings.json', s, f.sha, 'tier ' + t).then(function () { D.settings = s; done(); });
    }).catch(function (e) {
      toast('저장 실패: ' + e.message, 'err');
      renderTierCard();
    });
  }
}

// Settings differ by mode: the device-only card replaces Kakao, and the GitHub card moves last.
function applyMode() {
  document.documentElement.setAttribute('data-mode', mode);
  var local = mode === 'local';
  $('#setLocal').hidden = !local;
  $('#setKakao').hidden = local;
  $('#runNow').hidden = local;
  $('#gitLocalNote').hidden = !local;
  var v = $('#v-settings'), git = $('#setGit');
  if (local) v.appendChild(git);
  else if (v.firstElementChild !== git) v.insertBefore(git, v.firstElementChild);
}
function modeBanner() {
  if (mode === 'demo') banner('', '샘플 데이터로 보는 중입니다.', '샘플 끄기', function () { $('#demoBtn').click(); });
  else if (mode === 'local' && !((store.get(LOCAL_LEDGER_KEY, null) || {}).entries || []).length) {
    banner('', '판정은 매일 자동으로 받아오고, 기록은 이 휴대폰에만 저장됩니다. 운용 방식(Max, Core, Base)은 설정에서 고를 수 있습니다.', '설정', function () { show('settings'); });
  }
}
function bindSettings() {
  $('#cfSave').onclick = function () {
    var tok = $('#cfToken').value.trim();
    cfg.owner = $('#cfOwner').value.trim() || cfg.owner;
    cfg.repo = $('#cfRepo').value.trim() || cfg.repo;
    if (tok && tok.indexOf('••') !== 0) cfg.token = tok;
    store.set(CFG_KEY, cfg);
    $('#cfMsg').textContent = '확인 중';
    gh(repoPath()).then(function (r) { return r.json(); }).then(function (j) {
      $('#cfMsg').textContent = '연결됨: ' + j.full_name + (j.private ? ' (비공개)' : ' (공개 저장소입니다. 비공개로 바꾸세요)');
      if (mode !== 'repo') {
        mode = 'repo';
        applyMode();
        D.compare = null; comparePromise = null;
        if (location.hash === '#demo') history.replaceState(null, '', location.pathname);
      }
      clearBanners();
      load();
    }).catch(function (e) { $('#cfMsg').textContent = '실패: ' + accessError(e).message; });
  };
  $('#cfForget').onclick = function () {
    confirmBox('토큰 지우기', '이 기기에서 GitHub 토큰을 지웁니다. 기록은 저장소에 그대로 남습니다.', '지우기', function () {
      cfg.token = '';
      store.set(CFG_KEY, cfg);
      mode = 'local';
      applyMode();
      D.compare = null; comparePromise = null;
      clearBanners();
      load();
      renderSettings();
    });
  };
  $('#kkCopy').onclick = function () {
    if (navigator.clipboard) navigator.clipboard.writeText(REDIRECT).then(function () { toast('복사했습니다'); }, function () { toast('직접 길게 눌러 복사해 주세요'); });
  };
  $('#kkLogin').onclick = function () {
    var key = $('#kkKey').value.trim();
    if (!key) { toast('카카오 REST API 키를 넣어 주세요'); return; }
    if (mode !== 'repo') { toast('먼저 GitHub 토큰을 연결해 주세요'); return; }
    cfg.kakaoKey = key;
    store.set(CFG_KEY, cfg);
    store.set('tripod.kakao.pending', { at: Date.now() });
    location.href = 'https://kauth.kakao.com/oauth/authorize?response_type=code&client_id=' + encodeURIComponent(key) + '&redirect_uri=' + encodeURIComponent(REDIRECT) + '&scope=talk_message';
  };
  $('#kkResend').onclick = function () {
    if (mode !== 'repo') { toast(mode === 'demo' ? '샘플 모드에서는 보낼 수 없습니다' : 'GitHub 저장소를 연결해야 쓸 수 있습니다'); return; }
    dispatch('daily.yml', { force_send: 'true' }).then(function () { toast('요청했습니다. 2~3분 뒤 카톡이 옵니다'); }, function (e) { toast('실패: ' + e.message); });
  };
  $('#runNow').onclick = function () {
    if (mode !== 'repo') { toast(mode === 'demo' ? '샘플 모드입니다' : 'GitHub 저장소를 연결해야 쓸 수 있습니다'); return; }
    dispatch('daily.yml', { force_send: 'false' }).then(function () { toast('요청했습니다. 2~3분 뒤 새로고침하세요'); }, function (e) { toast('실패: ' + e.message); });
  };
  $('#demoBtn').onclick = function () {
    if (mode === 'demo') { mode = cfg.token ? 'repo' : 'local'; history.replaceState(null, '', location.pathname); }
    else { mode = 'demo'; history.replaceState(null, '', location.pathname + '#demo'); }
    applyMode();
    D.compare = null; comparePromise = null;
    clearBanners();
    modeBanner();
    load().then(function () { renderSettings(); });
  };
  $('#stSave').onclick = function () {
    var pctIn = function (id, def) { var v = parseNum($(id).value); return isNum(v) && v >= 0 ? v / 100 : def; };
    var cur = C.opts(orderOpts());
    var orders = {
      sellType: $('#stSell').value,
      sellBuffer: pctIn('#stSellBuf', cur.sellBuffer),
      buyBuffer: { 3: pctIn('#stBuf3', cur.buyBuffer[3]), 2: pctIn('#stBuf2', cur.buyBuffer[2]), 1: cur.buyBuffer[1] },
      minInvestUsd: isNum(parseNum($('#stMin').value)) ? parseNum($('#stMin').value) : cur.minInvestUsd,
      feeRate: pctIn('#stFee', cur.feeRate || 0)
    };
    if (mode === 'demo') { D.settings = Object.assign({}, D.settings, { orders: orders }); renderAll(); toast('샘플 모드라 이 기기에서만 바뀝니다'); return; }
    if (mode === 'local') {
      var ls = store.get(LOCAL_SETTINGS_KEY, null) || {};
      ls.orders = orders;
      store.set(LOCAL_SETTINGS_KEY, ls);
      D.settings = localSettings();
      renderAll();
      toast('저장했습니다');
      return;
    }
    getFile('data/settings.json').then(function (f) {
      var s = f.json;
      s.orders = orders;
      return putFile('data/settings.json', s, f.sha, 'order settings').then(function () { D.settings = s; renderAll(); toast('저장했습니다'); });
    }).catch(function (e) { toast('저장 실패: ' + e.message); });
  };
  $('#bkCsv').onclick = function () {
    try {
      var blob = new Blob([ledgerCsv()], { type: 'text/csv;charset=utf-8' });
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'tripod-기록-' + todayKST() + '.csv';
      document.body.appendChild(a);
      a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1500);
    } catch (e) { toast('내려받기가 막혀 있습니다'); }
  };
  $('#bkShow').onclick = function () { var t = $('#bkText'); t.hidden = false; t.value = JSON.stringify(D.ledger, null, 1); };
  $('#bkCopy').onclick = function () {
    var txt = JSON.stringify(D.ledger, null, 1);
    if (navigator.clipboard) navigator.clipboard.writeText(txt).then(function () { toast('복사했습니다'); }, function () { $('#bkText').hidden = false; $('#bkText').value = txt; toast('직접 복사해 주세요'); });
  };
  $('#bkImport').onclick = function () {
    var t = $('#bkText');
    if (t.hidden) { t.hidden = false; t.value = ''; toast('JSON을 붙여넣고 다시 누르세요'); return; }
    var j;
    try { j = JSON.parse(t.value); } catch (e) { toast('JSON 형식이 아닙니다'); return; }
    if (!j || !Array.isArray(j.entries)) { toast('entries 목록이 없습니다'); return; }
    confirmBox('기록 바꾸기', '현재 기록 ' + D.ledger.entries.length + '건을 붙여넣은 ' + j.entries.length + '건으로 바꿉니다.', '바꾸기', function () {
      mutate(function (led) { led.entries = j.entries; }, 'import ledger');
    });
  };
}

// ------------------------------------------------------------------ Kakao return
function handleKakaoReturn() {
  var q = new URLSearchParams(location.search);
  var code = q.get('code');
  var err = q.get('error');
  if (!code && !err) return;
  history.replaceState(null, '', location.pathname + (location.hash || ''));
  if (err) { banner('err', '카카오 연결이 취소되었습니다: ' + (q.get('error_description') || err)); return; }
  if (mode !== 'repo') { banner('err', 'GitHub 토큰이 없어 카카오 연결을 마칠 수 없습니다. 설정에서 토큰을 넣고 다시 연결해 주세요.'); return; }
  var started = Date.now();
  banner('warn', '카카오 연결 중입니다. 1~2분 걸립니다.');
  dispatch('kakao-auth.yml', { code: code, redirect_uri: REDIRECT }).then(function () {
    var tries = 0;
    var timer = setInterval(function () {
      tries++;
      ghRaw('out/kakao.json', 'state').then(function (k) {
        if (k && k.checked_at && Date.parse(k.checked_at) > started - 60000 && (k.connected_at || k.status === 'auth_failed')) {
          clearInterval(timer);
          D.kakao = k;
          clearBanners();
          if (k.status === 'ok') banner('', '카카오 연결 완료. 나와의 채팅에 테스트 메시지가 왔는지 확인하세요.');
          else banner('err', '카카오 연결 실패: ' + (k.error || ''));
          renderSettings();
        }
      }).catch(function () { /* not yet */ });
      if (tries > 36) { clearInterval(timer); clearBanners(); banner('err', '연결 결과를 아직 받지 못했습니다. GitHub Actions의 kakao-auth 실행 결과를 확인해 주세요.'); }
    }, 5000);
  }, function (e) { clearBanners(); banner('err', '카카오 연결 요청 실패: ' + e.message); });
}

// ------------------------------------------------------------------ all
function renderAll() {
  var st = D.state;
  $('#meta').textContent = st ? fmt.day(st.data_date) + ' 종가' : (mode === 'demo' ? '샘플' : '판정 대기');
  try { renderToday(); } catch (e) { console.error(e); }
  try { renderOrders(); } catch (e) { console.error(e); }
  try { renderRecords(); } catch (e) { console.error(e); }
  try { renderPerf(); } catch (e) { console.error(e); }
  if (current === 'compare') try { renderCompare(); } catch (e) { console.error(e); }
  if (current === 'settings') renderSettings();
}

// Header: a soft material edge appears only when content scrolls under it, and the large
// title hands over to the compact title once it has slid beneath the bar.
function bindHeader() {
  var hdr = $('#top'), lt = $('#ltTitle'), queued = false;
  function sync() {
    queued = false;
    hdr.classList.toggle('edge', window.scrollY > 2);
    hdr.classList.toggle('compact', lt.getBoundingClientRect().bottom < hdr.getBoundingClientRect().bottom + 2);
  }
  window.addEventListener('scroll', function () { if (!queued) { queued = true; requestAnimationFrame(sync); } }, { passive: true });
  window.addEventListener('resize', sync);
  sync();
  return sync;
}

function init() {
  // iOS only applies :active (press feedback) when a touch listener exists.
  document.addEventListener('touchstart', function () {}, { passive: true });
  sheet = new UI.Sheet($('#dlg'), { dirtyHint: '입력한 내용이 있습니다. 저장하거나 취소를 눌러 닫아 주세요.' });
  bindSheetForm();
  tabs = new UI.TabBar($('nav.tabs .bar'), {
    onSelect: function (i, how) { show(TABS[i], { restore: true, from: how }); },
    onReselect: function () { if (window.scrollY > 0) window.scrollTo({ top: 0, behavior: UI.reduced() ? 'auto' : 'smooth' }); }
  });
  tabs.select(0, { instant: true });
  headerSync = bindHeader();
  window.addEventListener('resize', function () { placePeriodPill(); placeTierPill(); });
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(function () { placePeriodPill(); placeTierPill(); if (current !== 'settings') tabs.select(TABS.indexOf(current), { instant: true }); });
  $('#btnSettings').onclick = function () {
    if (current === 'settings') show(lastTab, { restore: true }); else show('settings');
  };
  $('#btnRefresh').onclick = function () { D.compare = null; comparePromise = null; clearBanners(); load().then(function () { toast('새로 불러왔습니다'); }); };
  $$('[data-add]').forEach(function (b) { b.onclick = function () { entryDialog(b.dataset.add); }; });
  ['#wdKrw', '#wdFx'].forEach(function (s) {
    $(s).addEventListener('input', function () {
      if (s === '#wdKrw') {
        var v = parseNum($(s).value);
        if (isNum(v)) $(s).value = Math.floor(v).toLocaleString('ko-KR');
      }
      renderWithdraw();
    });
  });
  ['#depKrw', '#depFx'].forEach(function (s) {
    $(s).addEventListener('input', function () {
      if (s === '#depKrw') {
        var v = parseNum($(s).value);
        if (isNum(v)) { var p = $(s).selectionStart, len = $(s).value.length; $(s).value = Math.floor(v).toLocaleString('ko-KR'); var np = p + ($(s).value.length - len); try { $(s).setSelectionRange(np, np); } catch (e) { /* ignore */ } }
      }
      renderDeposit();
    });
  });
  bindSettings();
  if (/KAKAOTALK/i.test(navigator.userAgent)) {
    banner('warn', '카카오톡 안의 브라우저로 열려서 내 기록이 안 보일 수 있습니다. 홈 화면의 TRIPOD 앱이나 브라우저로 열어 주세요.', '브라우저로 열기', function () {
      location.href = 'kakaotalk://web/openExternal?url=' + encodeURIComponent(location.origin + location.pathname);
    });
  }
  var cache = store.get(CACHE_KEY, null);
  if (mode === 'repo' && cache && cache.state) {
    D.state = cache.state; D.prices = cache.prices; D.ledger = cache.ledger || D.ledger; D.settings = cache.settings; D.kakao = cache.kakao; D.history = cache.history || null;
    renderAll();
  }
  applyMode();
  modeBanner();
  var h = location.hash.replace('#', '');
  load().then(function () {
    handleKakaoReturn();
    if (['orders', 'records', 'perf', 'compare', 'settings'].indexOf(h) >= 0) show(h);
  });
}
init();
})();
