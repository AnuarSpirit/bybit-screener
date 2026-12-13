'use strict';

/* =========================================================================
 * Скринер Bybit
 * Публичные данные Bybit v5 (без ключей): REST для истории, WebSocket для live.
 * ========================================================================= */

const REST = 'https://api.bybit.com';
const WS_URL = 'wss://stream.bybit.com/v5/public/linear';
const TIMEFRAMES = [
  { k: '1', l: '1м', n: '1 минута' }, { k: '5', l: '5м', n: '5 минут' }, { k: '15', l: '15м', n: '15 минут' },
  { k: '60', l: '1ч', n: '1 час' }, { k: '240', l: '4ч', n: '4 часа' }, { k: 'D', l: '1Д', n: '1 день' },
];
const TF_MS = { 1: 6e4, 5: 3e5, 15: 9e5, 60: 36e5, 240: 144e5, D: 864e5 };
const TZ = -new Date().getTimezoneOffset() * 60; // графики в местном времени
const TICKER_POLL_MS = 5000;
const MINI_BARS = 90;
const BIG_BARS = 1000;
const SPIKE_TRACK = 400;          // сколько самых ликвидных монет отслеживать на всплески
const SPIKE_COOLDOWN_MS = 10 * 60e3;
const UP = '#26a69a';
const DOWN = '#ef5350';

/* ---------- настройки (сохраняются в браузере) ---------- */
const saved = JSON.parse(localStorage.getItem('screener') || '{}');
const settings = Object.assign({
  tf: '15', bigTf: '15', gridCount: 24, gridMode: 'table', minTurnover: 0, sortKey: 'turnover', sortDir: -1,
  market: 'crypto', marks: {}, markFilter: 'all', groupMarked: true, spikePct: 2, spikeVol: 4,
  ind: { ema20: true, ema50: true, ema200: false, bb: false },
}, saved);
settings.calc = Object.assign(
  { deposit: 1000, riskPct: 1, leverage: 10, entry: 'market', feeTaker: 0.055, feeMaker: 0.02 }, // калькулятор позиции
  saved.calc,
);
settings.setup = Object.assign({
  show: false, chartDays: 14,
  trendMode: 'ema', trendEma: 20, trendSlope: 3,   // тренд 1D: EMA и её наклон за N дней
  sessStart: 7, sessEnd: 12,                        // окно выноса, часы UTC
  confirmBars: 12, maxRevBars: 6, retr: 0.33, legBars: 12,
  useFvg: true, sameBar: true, padPct: 0.1, rr: 2, maxHoldH: 24,
}, saved.setup);
settings.dens = Object.assign(
  { minK: 10, turnPct: 0.05, maxDist: 3, minLife: 0, top: 60, show: true, v: 2 }, // пороги плотностей
  saved.dens,
);
// v2: старые пороги ($50K и 0,2% оборота) отсекали плотности у ~70% монет Bybit
if (saved.dens && saved.dens.v !== 2) {
  if (settings.dens.minK === 50) settings.dens.minK = 10;
  if (settings.dens.turnPct === 0.2) settings.dens.turnPct = 0.05;
  settings.dens.v = 2;
}
// алерты: что присылать (типы событий) и куда (звук, экран, Telegram)
const ALERT_DEFAULTS = {
  level: { on: true, snd: true, pop: true, tg: true, auto: false, v: 2 },              // уровни с колокольчиком; колокольчик ставится вручную (B)
  dens: { on: true, snd: true, pop: true, tg: true, scope: 'marked', near: 0.3, minAge: 1, gone: true },
  spike: { on: true, snd: true, pop: true, tg: true, scope: 'marked' },
  setup: { on: true, snd: true, pop: true, tg: true, scope: 'top', top: 30 },
};
settings.alerts = {
  on: saved.alerts?.on ?? true,
  tg: Object.assign({ token: '', chat: '', chatName: '' }, saved.alerts?.tg),
  types: {},
};
for (const [k, v] of Object.entries(ALERT_DEFAULTS)) settings.alerts.types[k] = Object.assign({ ...v }, saved.alerts?.types?.[k]);
const saveSettings = () => localStorage.setItem('screener', JSON.stringify(settings));
// v2: колокольчик на новых уровнях больше не ставится сам — только вручную (B или 🔔 на панели)
if (saved.alerts?.types?.level && saved.alerts.types.level.v !== 2) {
  settings.alerts.types.level.auto = false;
  settings.alerts.types.level.v = 2;
  saveSettings();
}

/* ---------- цветные метки монет ---------- */
const MARK_COLORS = ['#f5c542', '#ef5350', '#26a69a', '#4c8dff', '#c77dff', '#ff8a3d'];
// перенос старых «звёздочек» в жёлтые метки
if (Array.isArray(settings.favs)) {
  for (const s of settings.favs) settings.marks[s] ??= 0;
  delete settings.favs;
  delete settings.favOnly;
  saveSettings();
}
const markOf = (sym) => settings.marks[sym]; // индекс цвета или undefined
const isMarked = (sym) => settings.marks[sym] !== undefined;
const markDot = (sym, cls = 'mdot') => {
  const m = markOf(sym);
  return `<span class="${cls}${m === undefined ? ' empty' : ''}"${m === undefined ? '' : ` style="--m:${MARK_COLORS[m]}"`}></span>`;
};

const state = {
  instruments: new Map(), // symbol -> { tick, precision }
  tickers: new Map(),     // symbol -> данные тикера
  rows: [],               // отфильтрованные и отсортированные строки
  search: '',
  selected: null,
};

const $ = (id) => document.getElementById(id);

/* ---------- утилиты ---------- */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Запрос к Bybit. При превышении лимита запросов — пауза и повтор. */
async function api(path, params = {}, attempt = 0) {
  const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== '' && v != null));
  let res;
  let j = null;
  try {
    res = await fetch(`${REST}${path}?${qs}`);
    if (res.ok) j = await res.json();
  } catch (e) {
    // сбой сети — пара повторов
    if (attempt < 3) { await sleep(1000 * (attempt + 1)); return api(path, params, attempt + 1); }
    throw e;
  }
  const limited = res.status === 429 || res.status === 403 || j?.retCode === 10006 || /too many visits|rate limit/i.test(j?.retMsg || '');
  if (limited && attempt < 6) {
    await sleep(Math.min(8000, 1000 * 2 ** attempt) + Math.random() * 500);
    return api(path, params, attempt + 1);
  }
  // временные ошибки сервера Bybit — тоже повторяем (10001 — ошибка параметров, её не повторяем)
  const transient = res.status >= 500 || (j && j.retCode !== 0 && j.retCode !== 10001);
  if (transient && attempt < 3) {
    await sleep(1000 * (attempt + 1));
    return api(path, params, attempt + 1);
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  if (j.retCode !== 0) throw new Error(`${j.retMsg || 'Ошибка API'} (код ${j.retCode})`);
  return j.result;
}

function decimals(tick) {
  const s = String(tick);
  if (s.includes('e-')) return +s.split('e-')[1];
  const d = s.split('.')[1];
  return d ? d.replace(/0+$/, '').length : 0;
}

function fmtPrice(sym, v) {
  const p = state.instruments.get(sym)?.precision ?? 4;
  return Number.isFinite(v) ? v.toFixed(p) : '—';
}

function fmtCompact(v) {
  if (!Number.isFinite(v)) return '—';
  const a = Math.abs(v);
  if (a >= 1e9) return (v / 1e9).toFixed(2) + 'B';
  if (a >= 1e6) return (v / 1e6).toFixed(1) + 'M';
  if (a >= 1e3) return (v / 1e3).toFixed(0) + 'K';
  return v.toFixed(0);
}

function fmtPct(v, digits = 2) {
  if (!Number.isFinite(v)) return '<span class="muted">—</span>';
  const cls = v > 0 ? 'up' : v < 0 ? 'down' : 'muted';
  return `<span class="${cls}">${v > 0 ? '+' : ''}${v.toFixed(digits)}</span>`;
}

const short = (sym) => sym.replace(/USDT$/, '');

/* ---------- всплывающие подсказки ----------
 * Любой элемент с title получает быструю подсказку. Формат: «Заголовок\nОписание». */
(() => {
  const tip = document.createElement('div');
  tip.className = 'tip';
  document.body.appendChild(tip);
  let timer;
  let cur = null;
  const esc = (t) => t.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const hide = () => { clearTimeout(timer); tip.classList.remove('show'); cur = null; };

  function show(el) {
    if (!el.isConnected || !el.dataset.tip) return;
    const [head, ...rest] = el.dataset.tip.split('\n');
    tip.innerHTML = `<b>${esc(head)}</b>` + (rest.length ? `<div>${rest.map(esc).join('<br>')}</div>` : '');
    const r = el.getBoundingClientRect();
    const tw = tip.offsetWidth;
    const th = tip.offsetHeight;
    let left;
    let top;
    if (el.closest('.drawbar')) {
      left = r.right + 10;
      top = r.top + r.height / 2 - th / 2;
    } else {
      left = r.left + r.width / 2 - tw / 2;
      top = r.bottom + 8;
      if (top + th > innerHeight - 6) top = r.top - th - 8;
    }
    tip.style.left = `${Math.max(6, Math.min(innerWidth - tw - 6, left))}px`;
    tip.style.top = `${Math.max(6, Math.min(innerHeight - th - 6, top))}px`;
    tip.classList.add('show');
  }

  document.addEventListener('mouseover', (e) => {
    const el = e.target.closest?.('[title], [data-tip]');
    if (el === cur) return;
    hide();
    if (!el) return;
    if (el.hasAttribute('title')) { el.dataset.tip = el.getAttribute('title'); el.removeAttribute('title'); }
    cur = el;
    timer = setTimeout(() => show(el), 250);
  });
  document.addEventListener('mousedown', hide);
  document.addEventListener('wheel', hide, { passive: true });
  document.addEventListener('scroll', hide, true);
})();

/* ---------- копирование тикера в буфер обмена ---------- */
let toastTimer;
function toast(text, ms = 1400) {
  const el = $('toast');
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}

async function copySymbol(sym) {
  try {
    await navigator.clipboard.writeText(sym);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = sym;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
  toast(`Скопировано: ${sym}`);
}

function toBar(k) {
  // REST: [start, open, high, low, close, volume, turnover]
  return { ms: +k[0], time: +k[0] / 1000 + TZ, open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[5], turnover: +k[6] };
}

function wsBar(k) {
  return {
    ms: +k.start, time: +k.start / 1000 + TZ,
    open: +k.open, high: +k.high, low: +k.low, close: +k.close, volume: +k.volume, turnover: +k.turnover,
  };
}

async function fetchKlines(symbol, interval, limit, end) {
  const r = await api('/v5/market/kline', { category: 'linear', symbol, interval, limit, end });
  return r.list.map(toBar).reverse();
}

async function pool(items, size, fn) {
  const queue = [...items];
  const workers = Array.from({ length: size }, async () => {
    while (queue.length) await fn(queue.shift());
  });
  await Promise.all(workers);
}

/** Вставить/обновить свечу в массиве. Возвращает true, если применено. */
function mergeBar(bars, bar) {
  const last = bars[bars.length - 1];
  if (!last || bar.ms < last.ms) return false;
  if (bar.ms === last.ms) bars[bars.length - 1] = bar;
  else bars.push(bar);
  return true;
}

/* ---------- WebSocket с авто-переподключением и пакетной подпиской ---------- */
class Stream {
  constructor(onStatus) {
    this.onStatus = onStatus;
    this.handlers = new Map(); // topic -> Set(fn)
    this.pendSub = new Set();
    this.pendUnsub = new Set();
    this.connect();
  }

  connect() {
    this.ws = new WebSocket(WS_URL);
    this.ws.onopen = () => {
      this.onStatus?.(true);
      this.pendUnsub.clear();
      this.pendSub = new Set(this.handlers.keys());
      this.flush();
      this.ping = setInterval(() => this.ws.readyState === 1 && this.ws.send('{"op":"ping"}'), 20000);
    };
    this.ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (!m.topic || !m.data) return;
      this.handlers.get(m.topic)?.forEach((fn) => fn(m.data, m));
    };
    this.ws.onclose = () => {
      clearInterval(this.ping);
      this.onStatus?.(false);
      setTimeout(() => this.connect(), 2000);
    };
    this.ws.onerror = () => this.ws.close();
  }

  schedule() {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.flush(); }, 50);
  }

  flush() {
    if (this.ws.readyState !== 1) return;
    const send = (op, set) => {
      const args = [...set];
      set.clear();
      for (let i = 0; i < args.length; i += 10) {
        this.ws.send(JSON.stringify({ op, args: args.slice(i, i + 10) }));
      }
    };
    send('unsubscribe', this.pendUnsub);
    send('subscribe', this.pendSub);
  }

  on(topic, fn) {
    let set = this.handlers.get(topic);
    if (!set) {
      set = new Set();
      this.handlers.set(topic, set);
      if (this.pendUnsub.has(topic)) this.pendUnsub.delete(topic);
      else this.pendSub.add(topic);
      this.schedule();
    }
    set.add(fn);
    return () => this.off(topic, fn);
  }

  off(topic, fn) {
    const set = this.handlers.get(topic);
    if (!set) return;
    set.delete(fn);
    if (set.size) return;
    this.handlers.delete(topic);
    if (this.pendSub.has(topic)) this.pendSub.delete(topic);
    else this.pendUnsub.add(topic);
    this.schedule();
  }
}

let stream;
let lastTickerUpdate = 0;
let wsOnline = false;

function setStatus(online) {
  if (online !== undefined) wsOnline = online;
  $('wsDot').classList.toggle('on', wsOnline);
  const t = lastTickerUpdate ? new Date(lastTickerUpdate).toLocaleTimeString() : '—';
  const sp = Spikes.readyCount();
  const ds = Dens.stats();
  $('statusText').textContent = `${wsOnline ? 'онлайн' : 'нет связи'} · таблица ${t}` +
    (sp.total ? ` · всплески ${sp.ready}/${sp.total}` : '') +
    (ds.total ? ` · стаканы ${ds.ready}/${ds.total}` : '');
}

/* =========================================================================
 * Всплески: минутные свечи по самым ликвидным монетам в реальном времени
 * ========================================================================= */
const Spikes = (() => {
  const data = new Map(); // symbol -> { bars, unsub }
  const lastEvent = new Map();
  const EVENTS_KEEP_MS = 3 * 3600e3; // события переживают перезагрузку страницы — последние 3 часа
  const events = (() => {
    try {
      const old = Date.now() - EVENTS_KEEP_MS;
      return (JSON.parse(localStorage.getItem('spikeEvents')) || []).filter((e) => e.ts > old);
    } catch { return []; }
  })();
  // пауза между событиями по монете тоже переживает перезагрузку — иначе тот же всплеск засчитается дважды
  for (const e of events) if (!lastEvent.has(e.sym)) lastEvent.set(e.sym, e.ts);
  let saveTimer = null;
  const saveEvents = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => localStorage.setItem('spikeEvents', JSON.stringify(events)), 2000);
  };
  const tickHooks = [];  // (sym, bar) на каждое обновление минутной свечи — для алертов по уровням
  const eventHooks = []; // (event) на каждый всплеск — для алертов
  let sstream;
  let feedQueued = false;

  function metrics(sym) {
    const d = data.get(sym);
    const b = d?.bars;
    if (!b || b.length < 20) return null;
    const n = b.length;
    const last = b[n - 1].close;
    const ch = (k) => (last / b[Math.max(0, n - k)].open - 1) * 100;
    // объём последних 5 минут против среднего 5-минутного объёма за предыдущий час
    let cur = 0;
    for (let i = n - 5; i < n; i++) cur += b[i].turnover;
    let base = 0;
    let cnt = 0;
    for (let i = Math.max(0, n - 65); i < n - 5; i++) { base += b[i].turnover; cnt++; }
    const avg5 = cnt ? (base / cnt) * 5 : 0;
    return { ch5: ch(5), ch15: ch(15), volx: avg5 > 0 ? cur / avg5 : NaN };
  }

  function check(sym) {
    const m = metrics(sym);
    if (!m) return;
    // всплеск объёма засчитываем, только если цена тоже заметно сдвинулась (≥ половины порога)
    const hitP = Math.abs(m.ch5) >= settings.spikePct;
    const hitV = m.volx >= settings.spikeVol && Math.abs(m.ch5) >= settings.spikePct / 2;
    if (!hitP && !hitV) return;
    const now = Date.now();
    if (now - (lastEvent.get(sym) || 0) < SPIKE_COOLDOWN_MS) return;
    lastEvent.set(sym, now);
    const ev = { ts: now, sym, ...m };
    events.unshift(ev);
    if (events.length > 100) events.pop();
    saveEvents();
    queueFeed();
    for (const fn of eventHooks) fn(ev);
  }

  function queueFeed() {
    if (feedQueued) return;
    feedQueued = true;
    requestAnimationFrame(() => { feedQueued = false; renderFeed(); });
  }

  function renderFeed() {
    if (feedTab !== 'spikes') return;
    const el = $('feed');
    const shown = events.filter((e) => inMarket(e.sym));
    if (!shown.length) {
      el.innerHTML = `<div class="feed-empty">Пока тихо. Событие появится, когда цена за 5 мин изменится на ${settings.spikePct}% или объём превысит средний в ${settings.spikeVol} раз при движении цены от ${settings.spikePct / 2}%.</div>`;
      return;
    }
    el.innerHTML = shown.map((e, i) => `
      <div class="ev${i === 0 && Date.now() - e.ts < 3000 ? ' fresh' : ''}" data-s="${e.sym}">
        <span class="muted">${new Date(e.ts).toLocaleTimeString()}</span>
        <b>${markDot(e.sym)}${short(e.sym)}</b>
        <span>${fmtPct(e.ch5)}% <span class="muted">5м</span></span>
        <span>${Number.isFinite(e.volx) ? `<span class="${e.volx >= settings.spikeVol ? 'hot-v' : 'muted'}">об. ×${e.volx.toFixed(1)}</span>` : ''}</span>
      </div>`).join('');
  }

  async function track(symbols) {
    sstream ??= new Stream();
    const want = new Set(symbols);
    for (const [sym, d] of data) {
      if (!want.has(sym)) { d.unsub?.(); data.delete(sym); }
    }
    // новые монеты и те, что не загрузились в прошлый раз
    const fresh = symbols.filter((s) => !data.get(s)?.bars && !data.get(s)?.loading);
    for (const s of fresh) if (!data.has(s)) data.set(s, { bars: null, unsub: null });
    await pool(fresh, 4, async (sym) => {
      const d = data.get(sym);
      if (!d) return;
      d.loading = true;
      try {
        d.bars = await fetchKlines(sym, '1', 70);
      } catch (e) {
        console.warn('всплески', sym, e);
        return;
      } finally {
        d.loading = false;
      }
      if (data.get(sym) !== d) return;
      d.unsub = sstream.on(`kline.1.${sym}`, (arr) => {
        for (const k of arr) {
          const b = wsBar(k);
          if (mergeBar(d.bars, b)) for (const fn of tickHooks) fn(sym, b);
        }
        if (d.bars.length > 120) d.bars.splice(0, d.bars.length - 120);
        check(sym);
      });
      setStatus();
    });
  }

  function readyCount() {
    let ready = 0;
    for (const d of data.values()) if (d.bars) ready++;
    return { ready, total: data.size };
  }

  /** Последние всплески — по одному на монету, свежие первыми (для сетки в режиме «Всплески»). */
  function latest(n) {
    const seen = new Set();
    const out = [];
    for (const e of events) {
      if (!inMarket(e.sym) || seen.has(e.sym) || !state.instruments.has(e.sym)) continue;
      seen.add(e.sym);
      out.push(e);
      if (out.length >= n) break;
    }
    return out;
  }

  return {
    metrics, track, renderFeed, readyCount, latest,
    onTick: (fn) => tickHooks.push(fn),
    onEvent: (fn) => eventHooks.push(fn),
    has: (sym) => data.has(sym),
  };
})();

/* ---------- вкладка «Плотности» ---------- */
let feedTab = 'spikes';

function renderDensList() {
  const all = Dens.all().filter((d) => inMarket(d.sym));
  const el = $('feed');
  const st = Dens.stats();
  if (!all.length) {
    el.innerHTML = `<div class="feed-empty">${st.ready ? `Сейчас нет плотностей под заданные пороги (проверено стаканов: ${st.ready}).` : 'Загрузка стаканов…'}</div>`;
    return;
  }
  el.innerHTML = '<div class="dl dl-head"><span>Монета</span><span>Сторона</span><span>Цена</span><span>Размер</span><span>До цены</span><span>Живёт</span></div>' +
    all.slice(0, 150).map((d) => `
      <div class="dl" data-s="${d.sym}">
        <b>${markDot(d.sym)}${short(d.sym)}</b>
        <span class="${d.side === 'b' ? 'up' : 'down'}">${d.side === 'b' ? 'покупка' : 'продажа'}</span>
        <span>${fmtPrice(d.sym, d.p)}</span>
        <span>$${fmtCompact(d.usd)}</span>
        <span>${d.dist.toFixed(2)}%</span>
        <span class="muted">${fmtAge(d.age)}</span>
      </div>`).join('');
}

function setFeedTab(tab) {
  feedTab = tab;
  document.querySelectorAll('#feedTabs [data-tab]').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
  $('spikeCfg').hidden = tab !== 'spikes';
  $('densCfg').hidden = tab !== 'dens';
  $('alertsCfg').hidden = tab !== 'alerts';
  if (tab === 'dens') renderDensList();
  else if (tab === 'alerts') renderAlerts();
  else Spikes.renderFeed();
}

/* ---------- вкладка «Алерты» и кнопка 🔔 ---------- */
function renderAlerts() {
  Alerts.render($('feed'));
  Alerts.markRead();
  updateAlertBadge();
}

function updateAlertBadge() {
  const n = Alerts.unread();
  const b = $('alUnread');
  b.hidden = !n;
  b.textContent = n > 99 ? '99+' : n;
}

function updateAlertsBtn() {
  const b = $('alertsBtn');
  const on = settings.alerts.on;
  b.textContent = on ? '🔔' : '🔕';
  b.classList.toggle('off', !on);
}

/* =========================================================================
 * Калькулятор позиции: сколько монет брать, чтобы при стопе потерять ровно
 * заданный риск (с комиссиями), и что получится при цели.
 * Вход — по рынку или лимиткой, стоп — по рынку (taker), цель — лимиткой (maker).
 * ========================================================================= */
const MAINT_MARGIN = 0.005; // поддерживающая маржа Bybit на первом уровне риска (~0.5%)

function calcPosition(sym, type, entry, tp, sl) {
  const c = settings.calc;
  const inst = state.instruments.get(sym) || {};
  const feeIn = (c.entry === 'limit' ? c.feeMaker : c.feeTaker) / 100;
  const feeTp = c.feeMaker / 100;
  const feeSl = c.feeTaker / 100;
  const riskUsd = (c.deposit * c.riskPct) / 100;
  const lossPerCoin = Math.abs(entry - sl) + entry * feeIn + sl * feeSl;
  if (!(lossPerCoin > 0) || !(riskUsd > 0) || !(entry > 0)) return null;

  const step = inst.qtyStep || 0;
  let qty = riskUsd / lossPerCoin;
  if (step) qty = Math.floor(qty / step + 1e-9) * step; // округление вниз до шага лота
  const notional = qty * entry;
  const lev = Math.max(1, c.leverage);
  const margin = notional / lev;
  const loss = qty * lossPerCoin;
  const profit = qty * (Math.abs(tp - entry) - entry * feeIn - tp * feeTp);
  const long = type === 'long';
  const liq = long ? entry * (1 - 1 / lev + MAINT_MARGIN) : entry * (1 + 1 / lev - MAINT_MARGIN);

  const warns = [];
  if (long ? tp <= entry : tp >= entry) warns.push('цель с неправильной стороны от входа');
  if (long ? sl >= entry : sl <= entry) warns.push('стоп с неправильной стороны от входа');
  if (qty <= 0 || (inst.minQty && qty < inst.minQty)) warns.push(`объём меньше минимального ордера (${inst.minQty})`);
  if (margin > c.deposit) warns.push(`не хватает депозита: нужна маржа $${margin.toFixed(0)} — увеличьте плечо`);
  if (long ? liq >= sl : liq <= sl) warns.push(`ликвидация (≈${fmtPrice(sym, liq)}) раньше стопа — уменьшите плечо`);

  return {
    qty,
    qtyStr: qty.toFixed(step ? decimals(step) : 4),
    coin: short(sym),
    notional, margin, loss, profit,
    rr: loss > 0 ? profit / loss : 0,
    feesStop: qty * (entry * feeIn + sl * feeSl),
    liq, warns, leverage: lev, riskPct: c.riskPct, deposit: c.deposit,
  };
}

/* ---------- окно настроек ---------- */
/* =========================================================================
 * Сетапы на графике и бэктест
 * ========================================================================= */
let setupGen = 0;

async function refreshChartSetups(days) {
  const sym = big.symbol;
  const gen = ++setupGen;
  if (!settings.setup.show || !sym || $('big').classList.contains('hidden')) {
    big.setupRes = null;
    Draw.setOverlay([]);
    big.candles?.setMarkers([]);
    return;
  }
  big.setupDays = Math.max(days || 0, big.setupDays || 0, settings.setup.chartDays);
  $('setupShow').classList.add('busy');
  try {
    const res = await Setups.run(sym, big.setupDays);
    if (gen !== setupGen || sym !== big.symbol) return;
    big.setupRes = res;
    Draw.setOverlay(Setups.overlayFor(res));
    applySetupMarkers();
  } catch (e) {
    toast(`Сетапы: ${e.message}`);
  } finally {
    if (gen === setupGen) $('setupShow').classList.remove('busy');
  }
}

/** Свеча текущего таймфрейма, в которую попадает момент ms. */
function barAt(ms) {
  const b = big.bars;
  if (!b.length || ms < b[0].ms) return null;
  let lo = 0;
  let hi = b.length - 1;
  while (lo < hi) {
    const m = (lo + hi + 1) >> 1;
    if (b[m].ms <= ms) lo = m; else hi = m - 1;
  }
  return ms < b[lo].ms + TF_MS[settings.bigTf] ? b[lo] : null;
}

function applySetupMarkers() {
  if (!big.candles) return;
  if (!big.setupRes || !settings.setup.show) { big.candles.setMarkers([]); return; }
  const marks = Setups.markersFor(big.setupRes)
    .map((m) => { const b = barAt(m.ms); return b && { time: b.time, position: m.position, color: m.color, shape: m.shape, text: m.text }; })
    .filter(Boolean)
    .sort((a, b) => a.time - b.time);
  big.candles.setMarkers(marks);
}

function setBigTf(tf) {
  settings.bigTf = tf;
  saveSettings();
  document.querySelectorAll('#tfBig button').forEach((b) => b.classList.toggle('on', b.dataset.k === tf));
}

/** Открыть сделку из бэктеста на графике (5М, история догружается до нужной даты). */
async function openTrade(t) {
  $('bt').hidden = true;
  if (!settings.setup.show) { settings.setup.show = true; saveSettings(); $('setupShow').classList.add('on'); }
  setBigTf('5');
  const ageDays = Math.ceil((Date.now() - t.confirmMs) / 864e5) + 1;
  big.setupDays = Math.max(big.setupDays || 0, ageDays);
  await openBig(t.sym);
  for (let i = 0; i < 30 && big.bars.length && big.bars[0].ms > t.confirmMs - 6 * 36e5 && !big.noMore; i++) {
    await loadMoreHistory();
  }
  const to = (t.exit ? t.exit.ms : t.confirmMs) + 3 * 36e5;
  big.chart.timeScale().setVisibleRange({ from: (t.confirmMs - 5 * 36e5) / 1000 + TZ, to: to / 1000 + TZ });
}

let btTrades = [];
let btDays = [];

function btSymbols(scope) {
  if (scope === 'current') return [big.symbol || state.selected || 'BTCUSDT'];
  if (scope === 'marked') return Object.keys(settings.marks).filter((s) => state.instruments.has(s) && inMarket(s));
  const n = scope === 'top50' ? 50 : 20;
  return [...state.tickers.values()].filter((r) => inMarket(r.symbol)).sort((a, b) => b.turnover - a.turnover).slice(0, n).map((r) => r.symbol);
}

async function runBacktest() {
  const symbols = btSymbols($('btScope').value);
  const days = +$('btDays').value;
  if (!symbols.length) { $('btOut').innerHTML = '<p class="muted">Нет монет: отметьте монеты цветной меткой или выберите другой вариант.</p>'; return; }
  $('btRun').disabled = true;
  btTrades = [];
  btDays = [];
  let done = 0;
  let failed = 0;
  const progress = () => { $('btProgress').textContent = `монет: ${done}/${symbols.length}${failed ? ` · ошибок: ${failed}` : ''}`; };
  progress();
  const failedSyms = [];
  await pool(symbols, 3, async (sym) => {
    try {
      const r = await Setups.run(sym, days);
      btTrades.push(...r.trades);
      btDays.push(...r.days);
    } catch (e) {
      failedSyms.push(sym);
      console.warn('бэктест', sym, e);
    }
    done++;
    progress();
  });
  // упавшие монеты — ещё одна попытка, по одной
  for (const sym of failedSyms) {
    try {
      const r = await Setups.run(sym, days);
      btTrades.push(...r.trades);
      btDays.push(...r.days);
    } catch (e) {
      failed++;
      console.warn('бэктест, повтор', sym, e);
    }
    progress();
  }
  $('btRun').disabled = false;
  renderBacktest(symbols.length, days);
}

/** Почему в дни не было сигнала — сводка по всем монетам и дням. */
function whyBlock() {
  const names = {
    signal: 'сигнал', notrend: 'нет тренда на 1D', nosweep: 'нет выноса', outside: 'вынос вне сессии',
    noback: 'не вернулась за уровень', slow: 'медленный разворот', shallow: 'мелкий откат',
  };
  const cnt = {};
  for (const d of btDays) for (const k of d.kinds) cnt[k] = (cnt[k] || 0) + 1;
  const total = Object.values(cnt).reduce((a, b) => a + b, 0);
  if (!total) return '';
  const order = ['signal', 'nosweep', 'outside', 'noback', 'slow', 'shallow', 'notrend'];
  return `<h3>Что происходило в дни (монета × день) <span class="muted">— где отсеиваются сигналы</span></h3>
    <div class="bt-why">${order.filter((k) => cnt[k]).map((k) => `
      <div class="${k === 'signal' ? 'up' : ''}"><b>${Math.round((cnt[k] / total) * 100)}%</b><span>${names[k]}</span><small>${cnt[k]}</small></div>`).join('')}</div>`;
}

function renderBacktest(coins, days) {
  const st = Setups.stats(btTrades);
  const riskUsd = (settings.calc.deposit * settings.calc.riskPct) / 100;
  const usd = (r) => `${r >= 0 ? '+' : '−'}$${Math.abs(r * riskUsd).toFixed(0)}`;
  const rTxt = (r) => `${r >= 0 ? '+' : '−'}${Math.abs(r).toFixed(2)}R`;
  const cls = (v) => (v > 0 ? 'up' : v < 0 ? 'down' : 'muted');
  if (!btTrades.length) {
    $('btOut').innerHTML = `<p class="muted">За ${days} дн. по ${coins} мон. сетап не найден ни разу. Попробуйте больше дней или монет, либо ослабьте условия в настройках сетапа.</p>`;
    return;
  }
  // кривая доходности в R
  const W = 520;
  const H = 90;
  const pts = st.curve;
  const minR = Math.min(0, ...pts.map((p) => p.r));
  const maxR = Math.max(0, ...pts.map((p) => p.r));
  const sx = (i) => (pts.length > 1 ? (i / (pts.length - 1)) * W : W / 2);
  const sy = (r) => H - ((r - minR) / (maxR - minR || 1)) * H;
  const curve = pts.length
    ? `<svg class="bt-curve" viewBox="-4 -4 ${W + 8} ${H + 8}" preserveAspectRatio="none">
        <line x1="0" x2="${W}" y1="${sy(0)}" y2="${sy(0)}" stroke="#2f3747" stroke-dasharray="4 4"/>
        <polyline fill="none" stroke="${st.sumR >= 0 ? '#26a69a' : '#ef5350'}" stroke-width="2" points="${pts.map((p, i) => `${sx(i)},${sy(p.r)}`).join(' ')}"/>
      </svg>` : '';
  const maxHourN = Math.max(1, ...st.byHour.map(([, e]) => e.n));
  const fmtT = (ms) => new Date(ms).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  const trades = [...btTrades].sort((a, b) => b.confirmMs - a.confirmMs);

  $('btOut').innerHTML = `
    <div class="bt-cards">
      <div title="Сколько раз сработал сетап (закрытые сделки){N}Цель / стоп / закрыто по времени"><span>Сделок</span><b>${st.n}</b><small>цель ${st.tp} · стоп ${st.sl} · время ${st.time}${st.open ? ` · открыто ${st.open}` : ''}</small></div>
      <div title="Доля прибыльных сделок"><span>Прибыльных</span><b>${(st.winrate * 100).toFixed(0)}%</b><small>${st.wins} из ${st.n}</small></div>
      <div title="Средний результат одной сделки в R{N}1R = риск на сделку. Больше 0 — стратегия в плюсе (с учётом комиссий)"><span>Средний</span><b class="${cls(st.avgR)}">${rTxt(st.avgR)}</b><small>на сделку</small></div>
      <div title="Итог в R и в деньгах{N}При риске $${riskUsd.toFixed(0)} на сделку из калькулятора, без реинвеста"><span>Итог</span><b class="${cls(st.sumR)}">${rTxt(st.sumR)}</b><small class="${cls(st.sumR)}">${usd(st.sumR)} (${((st.sumR * riskUsd) / settings.calc.deposit * 100).toFixed(1)}% депо)</small></div>
      <div title="Максимальная просадка{N}Самое большое падение от пика кривой доходности"><span>Просадка</span><b class="down">−${st.maxDD.toFixed(2)}R</b><small>${usd(-st.maxDD)}</small></div>
      <div title="Самая длинная серия убыточных сделок подряд — проверьте, выдержите ли её психологически"><span>Убытков подряд</span><b>${st.maxStreak}</b><small>максимум</small></div>
    </div>
    <div class="bt-row">
      <span>Лонг: ${st.byDir.long.n} сд., ${st.byDir.long.n ? Math.round((st.byDir.long.wins / st.byDir.long.n) * 100) : 0}% приб., <b class="${cls(st.byDir.long.r)}">${rTxt(st.byDir.long.r)}</b></span>
      <span>Шорт: ${st.byDir.short.n} сд., ${st.byDir.short.n ? Math.round((st.byDir.short.wins / st.byDir.short.n) * 100) : 0}% приб., <b class="${cls(st.byDir.short.r)}">${rTxt(st.byDir.short.r)}</b></span>
      <span class="muted">${coins} мон. · ${days} дн. · комиссии учтены</span>
    </div>
    ${whyBlock()}
    <h3>Кривая доходности (R)</h3>
    ${curve}
    <h3>По часам входа (ваше время)</h3>
    <div class="bt-hours">${st.byHour.map(([h, e]) => `
      <div title="${String(h).padStart(2, '0')}:00–${String(h).padStart(2, '0')}:59{N}${e.n} сд., прибыльных ${Math.round((e.wins / e.n) * 100)}%, итог ${rTxt(e.r)}">
        <i class="${cls(e.r)}" style="height:${Math.round((e.n / maxHourN) * 100)}%"></i><span>${h}</span>
      </div>`).join('')}</div>
    <h3>Сделки <span class="muted">— клик, чтобы открыть на графике</span></h3>
    <div class="bt-trades">
      <div class="bt-tr head"><span>Вход</span><span>Монета</span><span>Сторона</span><span>Вход</span><span>Стоп</span><span>Цель</span><span>Итог</span></div>
      ${trades.map((t, i) => `
        <div class="bt-tr" data-i="${i}">
          <span>${fmtT(t.confirmMs)}</span>
          <b>${short(t.sym)}</b>
          <span class="${t.dir === 'long' ? 'up' : 'down'}">${t.dir === 'long' ? 'лонг' : 'шорт'}</span>
          <span>${fmtPrice(t.sym, t.entry)}</span>
          <span>${fmtPrice(t.sym, t.sl)}</span>
          <span>${fmtPrice(t.sym, t.tp)}</span>
          <span class="${t.open ? 'muted' : cls(t.r)}">${t.open ? 'открыта' : `${rTxt(t.r)} ${t.exit.kind === 'tp' ? '· цель' : t.exit.kind === 'sl' ? '· стоп' : '· время'}`}</span>
        </div>`).join('')}
    </div>`.replaceAll('{N}', '\n');
  $('btOut').querySelector('.bt-trades').onclick = (e) => {
    const i = e.target.closest('[data-i]')?.dataset.i;
    if (i != null) openTrade(trades[+i]);
  };
}

/* ---------- параметры сетапа в настройках ---------- */
const SETUP_FIELDS = {
  sTrendMode: 'trendMode', sTrendEma: 'trendEma', sTrendSlope: 'trendSlope', sSessStart: 'sessStart', sSessEnd: 'sessEnd',
  sConfirm: 'confirmBars', sRev: 'maxRevBars', sRetr: 'retr', sLeg: 'legBars', sPad: 'padPct', sRr: 'rr', sHold: 'maxHoldH',
  sFvg: 'useFvg', sSame: 'sameBar', sChartDays: 'chartDays',
};

function fillSetupForm() {
  for (const [id, key] of Object.entries(SETUP_FIELDS)) {
    const el = $(id);
    if (el.type === 'checkbox') el.checked = !!settings.setup[key]; else el.value = settings.setup[key];
  }
  const off = -new Date().getTimezoneOffset() / 60;
  const loc = (h) => `${String(((h + off) % 24 + 24) % 24).padStart(2, '0')}:00`;
  $('sSessLocal').textContent = `по вашему времени ${loc(settings.setup.sessStart)}–${loc(settings.setup.sessEnd)}`;
}

let setupTimer;
function bindSetupForm() {
  for (const [id, key] of Object.entries(SETUP_FIELDS)) {
    $(id).onchange = (e) => {
      const el = e.target;
      settings.setup[key] = el.type === 'checkbox' ? el.checked : el.tagName === 'SELECT' ? el.value : Math.max(0, +el.value || 0);
      saveSettings();
      fillSetupForm();
      clearTimeout(setupTimer);
      setupTimer = setTimeout(() => refreshChartSetups(), 400);
    };
  }
}

let settingsTab = 'alerts';

/** Показать вкладку окна настроек: alerts · tg · calc · setup. */
function setSettingsTab(tab) {
  settingsTab = tab;
  document.querySelectorAll('#sTabs [data-stab]').forEach((b) => b.classList.toggle('on', b.dataset.stab === tab));
  document.querySelectorAll('#settings .spane').forEach((p) => { p.hidden = p.dataset.pane !== tab; });
  document.querySelectorAll('#settings .spane').forEach((p) => { p.scrollTop = 0; });
}

/** Открыть настройки; tab — сразу на нужной вкладке, иначе на той, что была открыта в прошлый раз. */
function openSettings(tab) {
  const c = settings.calc;
  $('cDeposit').value = c.deposit;
  $('cRisk').value = c.riskPct;
  $('cLev').value = c.leverage;
  $('cEntry').value = c.entry;
  $('cTaker').value = c.feeTaker;
  $('cMaker').value = c.feeMaker;
  updateRiskUsd();
  fillSetupForm();
  Alerts.fillSettings();
  Backup.fill();
  setSettingsTab(typeof tab === 'string' ? tab : settingsTab);
  $('settings').hidden = false;
}

function closeSettings() { $('settings').hidden = true; }

function updateRiskUsd() {
  const c = settings.calc;
  $('cRiskUsd').textContent = `= $${((c.deposit * c.riskPct) / 100).toFixed(2)} на сделку`;
}

function bindSettings() {
  $('openSettings').onclick = () => openSettings();
  $('sTabs').onclick = (e) => {
    const t = e.target.closest('[data-stab]')?.dataset.stab;
    if (t) setSettingsTab(t);
  };
  // ссылки «перейти на вкладку» внутри окна
  $('settings').addEventListener('click', (e) => {
    const t = e.target.closest('[data-goto]')?.dataset.goto;
    if (t) setSettingsTab(t);
  });
  // ссылки «открыть настройки на вкладке …» в остальном интерфейсе (например, строка состояния алертов)
  document.addEventListener('click', (e) => {
    const t = e.target.closest('[data-open-settings]')?.dataset.openSettings;
    if (t) openSettings(t);
  });
  $('settingsClose').onclick = closeSettings;
  $('settings').onclick = (e) => { if (e.target.id === 'settings') closeSettings(); };
  $('settings').addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); closeSettings(); } });
  const fields = { cDeposit: 'deposit', cRisk: 'riskPct', cLev: 'leverage', cTaker: 'feeTaker', cMaker: 'feeMaker' };
  for (const [id, key] of Object.entries(fields)) {
    $(id).oninput = (e) => {
      const v = +e.target.value;
      if (!(v >= 0)) return;
      settings.calc[key] = key === 'leverage' ? Math.max(1, v) : v;
      saveSettings();
      updateRiskUsd();
      Draw.refresh();
    };
  }
  $('cEntry').onchange = (e) => { settings.calc.entry = e.target.value; saveSettings(); Draw.refresh(); };
  Alerts.bindSettings();
  Backup.bind();
}

/** Подходит ли монета под выбранный рынок (крипто / акции и товары / все). */
function inMarket(sym) {
  const t = state.instruments.get(sym)?.tradfi;
  return settings.market === 'all' || (settings.market === 'tradfi' ? t : !t);
}

function refreshSpikeTracking() {
  const top = [...state.tickers.values()]
    .filter((r) => inMarket(r.symbol))
    .sort((a, b) => b.turnover - a.turnover)
    .slice(0, SPIKE_TRACK)
    .map((r) => r.symbol);
  const set = new Set(top);
  for (const f of Object.keys(settings.marks)) if (state.instruments.has(f)) set.add(f);
  for (const s of Alerts.levelSymbols()) if (state.instruments.has(s)) set.add(s); // цена нужна для алертов по уровням
  const densBase = new Set(top.slice(0, settings.dens.top));
  for (const f of Object.keys(settings.marks)) if (state.instruments.has(f)) densBase.add(f);
  Dens.setGroup('base', [...densBase]);
  return Spikes.track([...set]);
}

/* ---------- инструменты и тикеры ---------- */
async function loadInstruments() {
  let cursor = '';
  do {
    const r = await api('/v5/market/instruments-info', { category: 'linear', limit: 1000, cursor });
    for (const i of r.list) {
      if (i.status !== 'Trading' || i.quoteCoin !== 'USDT' || i.contractType !== 'LinearPerpetual') continue;
      state.instruments.set(i.symbol, {
        tick: +i.priceFilter.tickSize,
        precision: decimals(i.priceFilter.tickSize),
        // symbolType у Bybit: '' и 'innovation' — криптовалюты; stock, ETF, commodity, forex — традиционные рынки
        tradfi: ['stock', 'ETF', 'commodity', 'forex'].includes(i.symbolType),
        qtyStep: +i.lotSizeFilter.qtyStep,
        minQty: +i.lotSizeFilter.minOrderQty,
      });
    }
    cursor = r.nextPageCursor;
  } while (cursor);
}

async function loadTickers() {
  const r = await api('/v5/market/tickers', { category: 'linear' });
  for (const t of r.list) {
    if (!state.instruments.has(t.symbol)) continue;
    const last = +t.lastPrice;
    const high = +t.highPrice24h;
    const low = +t.lowPrice24h;
    const p1h = +t.prevPrice1h;
    state.tickers.set(t.symbol, {
      symbol: t.symbol,
      last,
      ch1h: p1h ? (last / p1h - 1) * 100 : NaN,
      ch24: +t.price24hPcnt * 100,
      vol24: low ? (high / low - 1) * 100 : NaN,
      turnover: +t.turnover24h,
      funding: +t.fundingRate * 100,
      oi: +t.openInterestValue,
    });
  }
  lastTickerUpdate = Date.now();
  setStatus();
  computeRows();
  renderTable();
  updateBigHeader();
}

function computeRows() {
  const q = state.search.trim().toUpperCase();
  const minT = settings.minTurnover * 1e6;
  const { sortKey: key, sortDir: dir } = settings;
  state.rows = [...state.tickers.values()]
    .filter((r) => {
      const m = markOf(r.symbol);
      if (!inMarket(r.symbol)) return false;
      if (m === undefined && r.turnover < minT) return false;
      if (q && !r.symbol.includes(q)) return false;
      if (settings.markFilter === 'marked') return m !== undefined;
      if (settings.markFilter !== 'all') return m === +settings.markFilter;
      return true;
    })
    .map((r) => {
      const m = Spikes.metrics(r.symbol);
      const d = Dens.nearest(r.symbol);
      return { ...r, ch5: m?.ch5 ?? NaN, ch15: m?.ch15 ?? NaN, volx: m?.volx ?? NaN, dDist: d ? d.dist : NaN, dens: d };
    })
    .sort((a, b) => {
      if (settings.groupMarked) {
        // отмеченные — наверху, сгруппированы по цвету
        const ga = markOf(a.symbol) ?? 99;
        const gb = markOf(b.symbol) ?? 99;
        if (ga !== gb) return ga - gb;
      }
      if (key === 'symbol') return a.symbol.localeCompare(b.symbol) * -dir;
      if (key === 'mark') return ((markOf(b.symbol) ?? 99) - (markOf(a.symbol) ?? 99)) * dir || b.turnover - a.turnover;
      // пустые значения — всегда в конце списка
      const af = Number.isFinite(a[key]);
      const bf = Number.isFinite(b[key]);
      if (!af || !bf) return af === bf ? b.turnover - a.turnover : af ? -1 : 1;
      return (a[key] - b[key]) * dir;
    });
}

/* ---------- таблица ---------- */
function renderTable() {
  $('rowCount').textContent = state.rows.length;
  const html = state.rows.map((r) => {
    const hot = Math.abs(r.ch5) >= settings.spikePct || r.volx >= settings.spikeVol;
    const m = markOf(r.symbol);
    const cls = [r.symbol === state.selected ? 'sel' : '', hot ? 'hot' : '', m !== undefined ? 'marked' : ''].filter(Boolean).join(' ');
    return `
    <tr data-s="${r.symbol}"${cls ? ` class="${cls}"` : ''}${m !== undefined ? ` style="--m:${MARK_COLORS[m]}"` : ''}>
      <td class="mark" data-mark="${r.symbol}" title="Цветная метка\nВыбрать цвет, чтобы отметить монету и собрать отмеченные вместе">${markDot(r.symbol)}</td>
      <td class="l sym">${short(r.symbol)}</td>
      <td>${fmtPrice(r.symbol, r.last)}</td>
      <td>${fmtPct(r.ch5)}</td>
      <td>${fmtPct(r.ch15)}</td>
      <td>${fmtPct(r.ch1h)}</td>
      <td>${fmtPct(r.ch24)}</td>
      <td>${Number.isFinite(r.volx) ? `<span class="${r.volx >= settings.spikeVol ? 'hot-v' : r.volx >= 2 ? '' : 'muted'}">×${r.volx.toFixed(1)}</span>` : '<span class="muted">—</span>'}</td>
      <td>${r.dens ? `<span class="${r.dens.side === 'b' ? 'up' : 'down'}">$${fmtCompact(r.dens.usd)}</span> <span class="muted">${r.dens.dist.toFixed(1)}%</span>` : '<span class="muted">—</span>'}</td>
      <td>${Number.isFinite(r.vol24) ? r.vol24.toFixed(1) : '—'}</td>
      <td>${fmtCompact(r.turnover)}</td>
      <td>${fmtPct(r.funding, 4)}</td>
      <td>${fmtCompact(r.oi)}</td>
    </tr>`;
  }).join('');
  document.querySelector('#table tbody').innerHTML = html;

  document.querySelectorAll('#table th').forEach((th) => {
    const on = th.dataset.key === settings.sortKey;
    th.classList.toggle('sorted', on);
    th.classList.toggle('asc', on && settings.sortDir === 1);
  });
  renderMarkBar();
}

/* ---------- панель фильтра по меткам и выбор цвета ---------- */
function renderMarkBar() {
  const counts = MARK_COLORS.map(() => 0);
  for (const [sym, m] of Object.entries(settings.marks)) if (state.tickers.has(sym)) counts[m]++;
  const total = counts.reduce((a, b) => a + b, 0);
  const f = String(settings.markFilter);
  $('markBar').innerHTML =
    `<button data-f="all" class="${f === 'all' ? 'on' : ''}" title="Все монеты\nПоказать все монеты без фильтра по меткам">Все</button>` +
    `<button data-f="marked" class="${f === 'marked' ? 'on' : ''}" title="Только отмеченные\nПоказать в таблице и сетке монеты с любой цветной меткой">Отмеченные ${total || ''}</button>` +
    MARK_COLORS.map((c, i) => `<button data-f="${i}" class="${f === String(i) ? 'on' : ''}${counts[i] ? '' : ' zero'}" style="--m:${c}" title="Только этот цвет\nПоказать монеты только с этой меткой (число — сколько их)"><span class="mdot"></span>${counts[i] || ''}</button>`).join('') +
    `<label class="grp" title="Отмеченные сверху\nОтмеченные монеты всегда наверху таблицы и сетки, сгруппированные по цветам"><input type="checkbox" id="groupMarked"${settings.groupMarked ? ' checked' : ''}> сверху</label>`;
}

function setMark(sym, idx) {
  if (idx == null) delete settings.marks[sym];
  else settings.marks[sym] = idx;
  saveSettings();
  computeRows();
  renderTable();
  updateBigHeader();
  if (settings.gridMode === 'table' && (settings.groupMarked || settings.markFilter !== 'all')) buildGrid();
  else gridCharts.find((g) => g.symbol === sym)?.cell.querySelector('.mdot')?.replaceWith(htmlEl(markDot(sym)));
  if (idx != null) refreshSpikeTracking();
}

const htmlEl = (html) => { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstChild; };

function openMarkPop(sym, anchor) {
  const pop = $('markPop');
  const cur = markOf(sym);
  pop.innerHTML = `<div class="mp-title">${short(sym)}</div>` +
    MARK_COLORS.map((c, i) => `<button data-i="${i}" class="${cur === i ? 'on' : ''}" style="--m:${c}" title="Метка этого цвета\nНа большом графике — клавиша ${i + 1}"><span class="mdot"></span></button>`).join('') +
    `<button data-i="none" class="clear" title="Снять метку\nНа большом графике — клавиша 0">✕</button>`;
  const r = anchor.getBoundingClientRect();
  pop.style.left = `${Math.min(window.innerWidth - 250, r.left)}px`;
  pop.style.top = `${r.bottom + 4}px`;
  pop.classList.add('show');
  pop.onclick = (e) => {
    const b = e.target.closest('[data-i]');
    if (!b) return;
    setMark(sym, b.dataset.i === 'none' ? null : +b.dataset.i);
    closeMarkPop();
  };
}

function closeMarkPop() { $('markPop').classList.remove('show'); }

/* ---------- сетка мини-графиков ---------- */
let gridCharts = [];
let gridGen = 0;

function baseChartOptions() {
  return {
    autoSize: true,
    layout: { background: { type: 'solid', color: 'transparent' }, textColor: '#7c8698', fontSize: 10, attributionLogo: false },
    grid: { vertLines: { visible: false }, horzLines: { color: 'rgba(255,255,255,0.04)' } },
    rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.15, bottom: 0.08 } },
    timeScale: { borderVisible: false, timeVisible: true, secondsVisible: false },
  };
}

function priceFormat(symbol) {
  const inst = state.instruments.get(symbol);
  return inst ? { type: 'price', precision: inst.precision, minMove: inst.tick } : undefined;
}

function destroyGrid() {
  for (const g of gridCharts) {
    g.unsub?.();
    g.chart.remove();
  }
  gridCharts = [];
}

/* ---------- линии плотностей на графиках ---------- */
function syncDensLines(series, store, dens, withLabels) {
  const want = new Map();
  if (settings.dens.show) for (const d of dens || []) want.set(d.side + d.p, d);
  for (const [k, line] of store) if (!want.has(k)) { series.removePriceLine(line); store.delete(k); }
  const maxUsd = Math.max(1, ...[...want.values()].map((d) => d.usd));
  for (const [k, d] of want) {
    const opts = {
      price: d.p,
      color: d.side === 'b' ? 'rgba(38,166,154,0.85)' : 'rgba(239,83,80,0.85)',
      lineWidth: withLabels ? (d.usd >= maxUsd * 0.7 ? 3 : 2) : (d.usd >= maxUsd * 0.7 ? 2 : 1),
      lineStyle: LightweightCharts.LineStyle.Solid,
      axisLabelVisible: withLabels,
      title: withLabels ? `$${fmtCompact(d.usd)} · ${fmtAge(d.age)}` : '',
    };
    const line = store.get(k);
    if (line) line.applyOptions(opts);
    else store.set(k, series.createPriceLine(opts));
  }
}

function fmtAge(ms) {
  const m = Math.floor(ms / 60000);
  if (m >= 60) return `${Math.floor(m / 60)}ч ${m % 60}м`;
  if (m >= 1) return `${m}м`;
  return `${Math.floor(ms / 1000)}с`;
}

function updateDensViews() {
  for (const g of gridCharts) syncDensLines(g.series, g.densLines, Dens.get(g.symbol), false);
  if (big.chart && big.symbol && !$('big').classList.contains('hidden')) {
    syncDensLines(big.candles, big.densLines, Dens.get(big.symbol), true);
  }
  updateDensBtn();
  if (feedTab === 'dens') renderDensList();
}

// Кнопка показывает состояние прямо в тексте: «Плотности 6» / «Плотности 0» / «Плотности выкл»
function updateDensBtn() {
  const b = $('densShow');
  if (!b) return;
  const on = settings.dens.show;
  b.classList.toggle('on', on);
  const head = 'Плотности на графиках — вкл/выкл\nЗелёные линии — крупные заявки на покупку, красные — на продажу. На шкале: размер и сколько уже стоит.';
  let txt = 'Плотности выкл';
  let tip = head;
  if (on && !big.symbol) txt = 'Плотности вкл';
  if (on && big.symbol) {
    const list = Dens.get(big.symbol);
    const inf = Dens.info(big.symbol);
    if (!list || !inf) {
      txt = 'Плотности …';
      tip += '\n\nСтакан монеты загружается.';
    } else {
      txt = `Плотности ${list.length}`;
      const c = settings.dens;
      const why = inf.thr === inf.parts.min ? ' (минимум из настроек)'
        : inf.thr === inf.parts.turn ? ` (${c.turnPct}% суточного оборота)`
        : ' (втрое крупнее 90% заявок стакана)';
      tip += `\n\n${big.symbol}: порог сейчас $${fmtCompact(inf.thr)}${why}`
        + `\nКрупнейшая заявка в пределах ${c.maxDist}% от цены — $${fmtCompact(inf.maxUsd)}`
        + `\nСтакан виден на −${inf.range[0].toFixed(1)}% / +${inf.range[1].toFixed(1)}% от цены`;
      if (!list.length) {
        tip += '\n\n0 — на этой монете сейчас нет заявок крупнее порога. Это не поломка: у многих альткоинов стакан тонкий. Порог можно снизить во вкладке «Плотности» под таблицей.';
      }
    }
  }
  if (b.textContent !== txt) b.textContent = txt;
  if (b.dataset.tip !== tip) {
    b.dataset.tip = tip;
    b.removeAttribute('title');
  }
}

function applyLevelsFor(sym) {
  for (const g of gridCharts) if (g.symbol === sym) applyLevels(g);
}

function applyLevels(g) {
  for (const l of g.levelLines || []) g.series.removePriceLine(l);
  g.levelLines = Draw.levels(g.symbol).map((lv) => g.series.createPriceLine({
    price: lv.price, color: lv.color, lineWidth: 1,
    lineStyle: LightweightCharts.LineStyle.Dashed, axisLabelVisible: false,
  }));
}

/** Монеты для сетки: первые из таблицы или последние всплески — смотря какой режим выбран. */
function gridSymbols() {
  if (settings.gridMode === 'spikes') return Spikes.latest(settings.gridCount).map((e) => e.sym);
  return state.rows.slice(0, settings.gridCount).map((r) => r.symbol);
}

function gridEmptyText() {
  if (settings.gridMode === 'spikes') {
    return `Всплесков пока не было. Здесь появятся графики монет, где цена за 5 минут сдвинулась на ${settings.spikePct}% ` +
      `или объём вырос в ${settings.spikeVol} раз — самые свежие первыми. Пороги — в ленте «Всплески» под таблицей.`;
  }
  return settings.markFilter !== 'all' ? 'Нет монет с такой меткой — отметьте монеты цветным кружком в таблице.' : 'Нет монет под текущий фильтр.';
}

/** Ячейка сетки с пустым графиком; данные подгружает loadCell. */
function makeCell(symbol) {
  const cell = document.createElement('div');
  cell.className = 'cell';
  cell.innerHTML = `
    <div class="cell-head">
      <b>${markDot(symbol)}${short(symbol)}</b>
      <span class="cell-price muted"></span>
      <span class="cell-change"></span>
    </div>
    <div class="cell-sub" hidden></div>
    <div class="cell-chart"></div>`;
  cell.addEventListener('click', (e) => {
    if (e.target.closest('.mdot')) { e.stopPropagation(); openMarkPop(symbol, e.target); return; }
    copySymbol(symbol);
    openBig(symbol);
  });
  const chart = LightweightCharts.createChart(cell.querySelector('.cell-chart'), {
    ...baseChartOptions(),
    handleScroll: false,
    handleScale: false,
    crosshair: { horzLine: { visible: false }, vertLine: { visible: false } },
  });
  const series = chart.addCandlestickSeries({
    upColor: UP, downColor: DOWN, wickUpColor: UP, wickDownColor: DOWN, borderVisible: false,
    priceFormat: priceFormat(symbol), priceLineWidth: 1,
  });
  const g = { symbol, chart, series, cell, bars: [], densLines: new Map(), tf: settings.tf, spike: null };
  applyLevels(g);
  return g;
}

/** История свечей и live-подписка для ячейки. */
async function loadCell(g, gen) {
  if (gen !== gridGen || g.dead) return;
  try {
    g.bars = await fetchKlines(g.symbol, g.tf, MINI_BARS);
  } catch (e) {
    console.warn(g.symbol, e);
    return;
  }
  if (gen !== gridGen || g.dead) return;
  g.series.setData(g.bars);
  g.chart.timeScale().fitContent();
  markSpike(g);
  updateCellHead(g);
  g.unsub = stream.on(`kline.${g.tf}.${g.symbol}`, (data) => {
    for (const k of data) {
      const bar = wsBar(k);
      if (mergeBar(g.bars, bar)) g.series.update(bar);
    }
    updateCellHead(g);
  });
}

function dropCell(g) {
  g.dead = true;
  g.unsub?.();
  g.chart.remove();
  g.cell.remove();
}

function buildGrid() {
  const gen = ++gridGen;
  destroyGrid();
  const grid = $('grid');
  grid.innerHTML = '';
  gridPending = false;

  const symbols = gridSymbols();
  if (!symbols.length) {
    Dens.setGroup('grid', []);
    grid.innerHTML = `<div class="cell-empty">${gridEmptyText()}</div>`;
    return;
  }

  Dens.setGroup('grid', symbols);
  const spikes = spikeMap();
  for (const symbol of symbols) {
    const g = makeCell(symbol);
    g.spike = spikes.get(symbol) || null;
    grid.appendChild(g.cell);
    gridCharts.push(g);
  }
  // история пачками по 6 запросов, затем live-подписка
  pool(gridCharts, 6, (g) => loadCell(g, gen));
}

/* ---------- сетка в режиме «Всплески»: обновляется сама ---------- */
let gridPending = false; // пришли новые всплески, пока курсор был над сеткой
let gridSyncTimer = null;
let gridHover = false;

const spikeMap = () => (settings.gridMode === 'spikes'
  ? new Map(Spikes.latest(settings.gridCount).map((e) => [e.sym, e]))
  : new Map());

/** Новый всплеск: через секунду-две (чтобы собрать пачку) обновить сетку. */
function queueSpikeGrid() {
  if (settings.gridMode !== 'spikes') return;
  clearTimeout(gridSyncTimer);
  gridSyncTimer = setTimeout(syncSpikeGrid, 1500);
}

/** Привести сетку к списку последних всплесков, не пересоздавая графики, которые остались. */
function syncSpikeGrid() {
  if (settings.gridMode !== 'spikes') return;
  // пока курсор над сеткой — ничего не двигаем, обновим, когда уйдёт
  if (gridHover) { gridPending = true; return; }
  gridPending = false;
  const want = gridSymbols();
  if (!gridCharts.length || !want.length) { buildGrid(); return; }
  const spikes = spikeMap();
  const have = new Map(gridCharts.map((g) => [g.symbol, g]));
  const fresh = [];
  const next = want.map((sym) => {
    let g = have.get(sym);
    if (g) have.delete(sym);
    else { g = makeCell(sym); fresh.push(g); }
    const ev = spikes.get(sym) || null;
    if (ev !== g.spike) { g.spike = ev; markSpike(g); }
    return g;
  });
  for (const g of have.values()) dropCell(g);
  const grid = $('grid');
  for (const g of next) grid.appendChild(g.cell); // переставляет существующие ячейки в новом порядке
  gridCharts = next;
  Dens.setGroup('grid', want);
  for (const g of next) updateCellHead(g);
  const gen = gridGen;
  pool(fresh, 6, (g) => loadCell(g, gen));
}

/** Метка ⚡ на свече, где случился всплеск. */
function markSpike(g) {
  if (!g.bars.length) return;
  const ev = g.spike;
  let bar = null;
  if (ev) for (let i = g.bars.length - 1; i >= 0; i--) if (g.bars[i].ms <= ev.ts) { bar = g.bars[i]; break; }
  g.series.setMarkers(bar ? [{
    time: bar.time, position: ev.ch5 >= 0 ? 'belowBar' : 'aboveBar',
    color: ev.ch5 >= 0 ? UP : DOWN, shape: ev.ch5 >= 0 ? 'arrowUp' : 'arrowDown', text: '⚡',
  }] : []);
}

const agoText = (ms) => {
  const m = Math.floor((Date.now() - ms) / 60e3);
  return m < 1 ? 'только что' : m < 60 ? `${m} мин назад` : `${Math.floor(m / 60)} ч ${m % 60} мин назад`;
};

function updateCellHead(g) {
  const b = g.bars;
  if (!b.length) return;
  const last = b[b.length - 1].close;
  g.cell.querySelector('.cell-price').textContent = fmtPrice(g.symbol, last);
  const el = g.cell.querySelector('.cell-change');
  const sub = g.cell.querySelector('.cell-sub');
  if (g.spike) {
    // в режиме «Всплески» вместо изменения за окно — сам всплеск: на сколько, объём и когда
    const e = g.spike;
    const hasVol = Number.isFinite(e.volx);
    el.innerHTML = `⚡ ${fmtPct(e.ch5)}<span class="muted">% за 5м</span>`;
    sub.innerHTML = `${new Date(e.ts).toLocaleTimeString().slice(0, 5)} · ${agoText(e.ts)}` +
      (hasVol ? ` · <span class="${e.volx >= settings.spikeVol ? 'hot-v' : ''}">объём ×${e.volx.toFixed(1)}</span>` : '');
    sub.hidden = false;
    g.cell.title = `Всплеск в ${new Date(e.ts).toLocaleTimeString()}: цена за 5 минут ${fmtPct(e.ch5)}%` +
      (hasVol ? `, объём в ${e.volx.toFixed(1)} раза выше среднего` : '') + '\nМетка ⚡ на графике — свеча всплеска. Клик — открыть большой график';
    return;
  }
  const change = (last / b[0].open - 1) * 100;
  el.innerHTML = fmtPct(change) + '<span class="muted">%</span>';
  sub.hidden = true;
  g.cell.title = '';
}

const volBar = (b) => ({ time: b.time, value: b.volume, color: b.close >= b.open ? 'rgba(38,166,154,0.5)' : 'rgba(239,83,80,0.5)' });

/* =========================================================================
 * Индикаторы
 * ========================================================================= */
function ema(bars, n) {
  const out = [];
  if (bars.length < n) return out;
  const k = 2 / (n + 1);
  let v = 0;
  for (let i = 0; i < n; i++) v += bars[i].close;
  v /= n;
  out.push({ time: bars[n - 1].time, value: v });
  for (let i = n; i < bars.length; i++) {
    v = bars[i].close * k + v * (1 - k);
    out.push({ time: bars[i].time, value: v });
  }
  return out;
}

function bollinger(bars, n = 20, mult = 2) {
  const mid = [];
  const up = [];
  const lo = [];
  let sum = 0;
  let sq = 0;
  for (let i = 0; i < bars.length; i++) {
    const c = bars[i].close;
    sum += c;
    sq += c * c;
    if (i >= n) { const o = bars[i - n].close; sum -= o; sq -= o * o; }
    if (i >= n - 1) {
      const m = sum / n;
      const sd = Math.sqrt(Math.max(0, sq / n - m * m));
      const time = bars[i].time;
      mid.push({ time, value: m });
      up.push({ time, value: m + mult * sd });
      lo.push({ time, value: m - mult * sd });
    }
  }
  return [mid, up, lo];
}

const INDICATORS = [
  { id: 'ema20', label: 'EMA 20', tip: 'Скользящая средняя за 20 свечей\nКраткосрочный тренд: цена выше линии — покупатели сильнее', colors: ['#f5c542'], calc: (b) => [ema(b, 20)] },
  { id: 'ema50', label: 'EMA 50', tip: 'Скользящая средняя за 50 свечей\nСреднесрочный тренд, часто работает как поддержка/сопротивление', colors: ['#4c8dff'], calc: (b) => [ema(b, 50)] },
  { id: 'ema200', label: 'EMA 200', tip: 'Скользящая средняя за 200 свечей\nГлобальный тренд: выше — рынок «бычий», ниже — «медвежий»', colors: ['#c77dff'], calc: (b) => [ema(b, 200)] },
  { id: 'bb', label: 'BB 20,2', tip: 'Полосы Боллинджера (20 свечей, 2 отклонения)\nКанал волатильности: сужение — затишье перед движением, выход за полосу — сильный импульс', colors: ['rgba(230,233,239,0.35)', 'rgba(230,233,239,0.6)', 'rgba(230,233,239,0.6)'], calc: (b) => bollinger(b) },
];

/* ---------- большой график ---------- */
const big = { chart: null, candles: null, volume: null, ind: {}, densLines: new Map(), bars: [], symbol: null, unsub: null, gen: 0, loadingMore: false, noMore: false };

function initBigChart() {
  big.chart = LightweightCharts.createChart($('bigChart'), {
    ...baseChartOptions(),
    layout: { background: { type: 'solid', color: '#0d1016' }, textColor: '#7c8698', fontSize: 11, attributionLogo: false },
    grid: { vertLines: { color: 'rgba(255,255,255,0.03)' }, horzLines: { color: 'rgba(255,255,255,0.03)' } },
    crosshair: { mode: LightweightCharts.CrosshairMode.Normal },
    rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.08, bottom: 0.22 } },
  });
  big.candles = big.chart.addCandlestickSeries({
    upColor: UP, downColor: DOWN, wickUpColor: UP, wickDownColor: DOWN, borderVisible: false,
  });
  big.volume = big.chart.addHistogramSeries({ priceScaleId: 'vol', priceFormat: { type: 'volume' }, lastValueVisible: false, priceLineVisible: false });
  big.chart.priceScale('vol').applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });

  big.chart.subscribeCrosshairMove((p) => {
    const bar = p.time ? big.bars.find((b) => b.time === p.time) : null;
    renderLegend(bar || big.bars[big.bars.length - 1]);
  });

  // догрузка истории при прокрутке влево
  big.chart.timeScale().subscribeVisibleLogicalRangeChange((range) => {
    if (range && range.from < 20) loadMoreHistory();
  });

  Draw.init({
    chart: big.chart,
    series: big.candles,
    el: $('bigChart'),
    wrap: document.querySelector('.big-chart-wrap'),
    toolbar: $('drawBar'),
    bars: () => big.bars,
    intervalMs: () => TF_MS[settings.bigTf],
    symbol: () => big.symbol,
    calc: (type, entry, tp, sl) => calcPosition(big.symbol, type, entry, tp, sl),
    autoAlert: () => settings.alerts.types.level.auto,
    onSave: () => { Alerts.levelsChanged(); applyLevelsFor(big.symbol); },
  });
}

/** Пересчитать индикаторы. full=false — обновить только последнюю точку (live). */
function refreshIndicators(full = true) {
  for (const ind of INDICATORS) {
    const on = settings.ind[ind.id];
    let series = big.ind[ind.id];
    if (!on) {
      if (series) { series.forEach((s) => big.chart.removeSeries(s)); delete big.ind[ind.id]; }
      continue;
    }
    if (!series) {
      series = big.ind[ind.id] = ind.colors.map((c, i) => big.chart.addLineSeries({
        color: c, lineWidth: ind.id === 'bb' && i === 0 ? 1 : 1.5,
        lineStyle: ind.id === 'bb' && i === 0 ? LightweightCharts.LineStyle.Dashed : LightweightCharts.LineStyle.Solid,
        priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false,
      }));
      full = true;
    }
    const lines = ind.calc(big.bars);
    lines.forEach((pts, i) => {
      if (full) series[i].setData(pts);
      else if (pts.length) series[i].update(pts[pts.length - 1]);
    });
  }
}

function renderIndBar() {
  $('indBar').innerHTML = INDICATORS.map((ind) =>
    `<button data-ind="${ind.id}" class="${settings.ind[ind.id] ? 'on' : ''}" title="${ind.tip}\nКлик — включить/выключить" style="--c:${ind.colors[ind.colors.length - 1]}">${ind.label}</button>`).join('');
}

function renderLegend(b) {
  if (!b) { $('legend').innerHTML = ''; return; }
  const s = big.symbol;
  const ch = (b.close / b.open - 1) * 100;
  $('legend').innerHTML =
    `O <b>${fmtPrice(s, b.open)}</b> H <b>${fmtPrice(s, b.high)}</b> ` +
    `L <b>${fmtPrice(s, b.low)}</b> C <b>${fmtPrice(s, b.close)}</b> ${fmtPct(ch)}% · V <b>${fmtCompact(b.volume)}</b>`;
}

async function openBig(symbol) {
  if (!big.chart) initBigChart();
  $('big').classList.remove('hidden');
  state.selected = symbol;
  big.symbol = symbol;
  highlightRow();
  updateBigHeader();
  $('bigLink').href = `https://www.bybit.com/trade/usdt/${symbol}`;
  history.replaceState(null, '', '#' + symbol);

  const gen = ++big.gen;
  big.unsub?.();
  big.unsub = null;
  big.bars = [];
  big.noMore = false;
  big.candles.setData([]);
  big.volume.setData([]);
  refreshIndicators();
  big.candles.applyOptions({ priceFormat: priceFormat(symbol) });
  big.setupRes = null;
  big.candles.setMarkers([]);
  Draw.setOverlay([]);
  big.chart.priceScale('right').applyOptions({ autoScale: true }); // сбросить ручной масштаб от прошлой монеты
  Draw.setSymbol(symbol);
  Draw.setActive(true);
  for (const line of big.densLines.values()) big.candles.removePriceLine(line);
  big.densLines.clear();
  Dens.setGroup('big', [symbol]);
  updateDensBtn(); // сразу, а не через секунду — иначе на кнопке число от прошлой монеты

  const tf = settings.bigTf;
  let bars;
  try {
    bars = await fetchKlines(symbol, tf, BIG_BARS);
  } catch (e) {
    $('legend').textContent = 'Ошибка загрузки: ' + e.message;
    return;
  }
  if (gen !== big.gen) return;
  big.bars = bars;
  big.candles.setData(bars);
  big.volume.setData(bars.map(volBar));
  refreshIndicators();
  fitBig();
  renderLegend(bars[bars.length - 1]);
  refreshChartSetups();

  big.unsub = stream.on(`kline.${tf}.${symbol}`, (data) => {
    let changed = false;
    for (const k of data) {
      const bar = wsBar(k);
      if (mergeBar(big.bars, bar)) {
        big.candles.update(bar);
        big.volume.update(volBar(bar));
        changed = true;
      }
    }
    if (changed) refreshIndicators(false);
    updateBigHeader();
  });
}

/** Вернуть график в экран: автомасштаб цены и последние 150 свечей. */
function fitBig() {
  if (!big.chart) return;
  big.chart.priceScale('right').applyOptions({ autoScale: true });
  if (big.bars.length) big.chart.timeScale().setVisibleLogicalRange({ from: big.bars.length - 150, to: big.bars.length + 5 });
}

async function loadMoreHistory() {
  if (big.loadingMore || big.noMore || !big.bars.length) return;
  big.loadingMore = true;
  const gen = big.gen;
  try {
    const older = await fetchKlines(big.symbol, settings.bigTf, BIG_BARS, big.bars[0].ms - 1);
    if (gen !== big.gen) return;
    if (!older.length) { big.noMore = true; return; }
    big.bars = older.concat(big.bars);
    big.candles.setData(big.bars);
    big.volume.setData(big.bars.map(volBar));
    refreshIndicators();
    applySetupMarkers();
  } catch (e) {
    console.warn('история', e);
  } finally {
    big.loadingMore = false;
  }
}

function closeBig() {
  $('big').classList.add('hidden');
  history.replaceState(null, '', location.pathname);
  big.unsub?.();
  big.unsub = null;
  big.gen++;
  Draw.setActive(false);
  Dens.setGroup('big', []);
  const g = gridCharts.find((x) => x.symbol === big.symbol);
  if (g) applyLevels(g); // уровни, нарисованные на большом графике
}

function updateBigHeader() {
  if (!big.symbol) return;
  const t = state.tickers.get(big.symbol);
  const lastBar = big.bars[big.bars.length - 1];
  const price = lastBar ? lastBar.close : t?.last;
  $('bigSymbol').textContent = big.symbol;
  $('bigPrice').textContent = fmtPrice(big.symbol, price);
  $('bigChange').innerHTML = t ? `24ч ${fmtPct(t.ch24)}%` : '';
  $('bigMark').innerHTML = markDot(big.symbol);
}

function highlightRow() {
  document.querySelectorAll('#table tbody tr.sel').forEach((tr) => tr.classList.remove('sel'));
  const tr = document.querySelector(`#table tbody tr[data-s="${state.selected}"]`);
  if (tr) {
    tr.classList.add('sel');
    tr.scrollIntoView({ block: 'nearest' });
  }
}

/* ---------- элементы управления ---------- */
function renderSeg(el, current, onPick, what) {
  el.innerHTML = TIMEFRAMES.map((t) => `<button data-k="${t.k}" class="${t.k === current ? 'on' : ''}" title="Таймфрейм: ${t.n}\nОдна свеча = ${t.n} (${what})">${t.l}</button>`).join('');
  el.onclick = (e) => {
    const k = e.target.dataset?.k;
    if (!k) return;
    el.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.k === k));
    onPick(k);
  };
}

function refilter() {
  computeRows();
  renderTable();
  buildGrid();
}

function bindControls() {
  renderSeg($('tfGrid'), settings.tf, (k) => { settings.tf = k; saveSettings(); buildGrid(); }, 'мини-графики в сетке');
  renderSeg($('tfBig'), settings.bigTf, (k) => { settings.bigTf = k; saveSettings(); if (big.symbol) openBig(big.symbol); }, 'большой график');

  const modeBtns = $('gridMode').querySelectorAll('[data-k]');
  const showMode = () => modeBtns.forEach((b) => b.classList.toggle('on', b.dataset.k === settings.gridMode));
  showMode();
  $('gridMode').onclick = (e) => {
    const k = e.target.closest('[data-k]')?.dataset.k;
    if (!k || k === settings.gridMode) return;
    settings.gridMode = k;
    saveSettings();
    showMode();
    buildGrid();
  };
  // пока курсор над сеткой, она не перестраивается сама — чтобы график не уехал из-под мыши
  $('grid').addEventListener('mouseenter', () => { gridHover = true; });
  $('grid').addEventListener('mouseleave', () => { gridHover = false; if (gridPending) syncSpikeGrid(); });

  $('gridCount').value = String(settings.gridCount);
  $('gridCount').onchange = (e) => { settings.gridCount = +e.target.value; saveSettings(); buildGrid(); };

  $('minTurnover').value = settings.minTurnover;
  $('market').value = settings.market;
  $('market').onchange = (e) => {
    settings.market = e.target.value;
    saveSettings();
    refilter();
    refreshSpikeTracking();
    if (feedTab === 'dens') renderDensList(); else Spikes.renderFeed();
  };

  $('minTurnover').onchange = (e) => {
    settings.minTurnover = Math.max(0, +e.target.value || 0);
    saveSettings();
    refilter();
  };

  let searchTimer;
  $('search').oninput = (e) => {
    state.search = e.target.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(refilter, 300);
  };

  $('refreshGrid').onclick = () => buildGrid();

  $('markBar').onclick = (e) => {
    const b = e.target.closest('[data-f]');
    if (!b) return;
    settings.markFilter = b.dataset.f;
    saveSettings();
    refilter();
  };
  $('markBar').onchange = (e) => {
    if (e.target.id !== 'groupMarked') return;
    settings.groupMarked = e.target.checked;
    saveSettings();
    refilter();
  };
  document.addEventListener('mousedown', (e) => {
    if (!e.target.closest('#markPop, [data-mark], .mdot, #bigMark')) closeMarkPop();
  });

  $('spikePct').value = settings.spikePct;
  $('spikeVol').value = settings.spikeVol;
  $('spikePct').onchange = (e) => { settings.spikePct = Math.max(0.1, +e.target.value || 2); saveSettings(); renderTable(); Spikes.renderFeed(); };
  $('spikeVol').onchange = (e) => { settings.spikeVol = Math.max(1, +e.target.value || 4); saveSettings(); renderTable(); Spikes.renderFeed(); };
  $('feedTabs').onclick = (e) => {
    const t = e.target.closest('[data-tab]')?.dataset.tab;
    if (t) setFeedTab(t);
  };
  $('alertsBtn').onclick = () => {
    settings.alerts.on = !settings.alerts.on;
    saveSettings();
    updateAlertsBtn();
    toast(settings.alerts.on ? '🔔 Алерты включены' : '🔕 Алерты выключены — ничего не будет приходить');
    if (feedTab === 'alerts') renderAlerts();
  };
  $('alClear').onclick = () => Alerts.clear();
  $('alSettings').onclick = () => openSettings('alerts');
  Alerts.onChange(() => {
    if (feedTab === 'alerts') renderAlerts(); else updateAlertBadge();
    updateAlertsBtn(); // уведомления могли включить кнопкой «Включить» в настройках
  });
  updateAlertsBtn();
  const densInputs = { densMin: 'minK', densTurn: 'turnPct', densDist: 'maxDist', densLife: 'minLife' };
  for (const [id, key] of Object.entries(densInputs)) {
    $(id).value = settings.dens[key];
    $(id).onchange = (e) => {
      settings.dens[key] = Math.max(0, +e.target.value || 0);
      saveSettings();
      Dens.recompute();
      computeRows();
      renderTable();
    };
  }
  $('densShow').onclick = () => {
    settings.dens.show = !settings.dens.show;
    saveSettings();
    updateDensViews();
    toast(settings.dens.show ? 'Плотности на графиках включены' : 'Плотности на графиках выключены');
  };
  updateDensBtn();
  $('feed').onclick = (e) => {
    const s = e.target.closest('[data-s]')?.dataset.s;
    if (s) { copySymbol(s); openBig(s); }
  };

  document.querySelector('#table thead').onclick = (e) => {
    const key = e.target.closest('th')?.dataset.key;
    if (!key) return;
    if (settings.sortKey === key) settings.sortDir *= -1;
    else { settings.sortKey = key; settings.sortDir = key === 'dDist' ? 1 : -1; }
    saveSettings();
    refilter();
  };

  document.querySelector('#table tbody').onclick = (e) => {
    const mk = e.target.closest('[data-mark]');
    if (mk) { openMarkPop(mk.dataset.mark, mk); return; }
    const s = e.target.closest('tr')?.dataset.s;
    if (s) { copySymbol(s); openBig(s); }
  };

  $('bigSymbol').onclick = () => big.symbol && copySymbol(big.symbol);

  renderIndBar();
  $('indBar').onclick = (e) => {
    const id = e.target.closest('[data-ind]')?.dataset.ind;
    if (!id) return;
    settings.ind[id] = !settings.ind[id];
    saveSettings();
    renderIndBar();
    if (big.chart) refreshIndicators();
  };

  $('bigMark').onclick = (e) => big.symbol && openMarkPop(big.symbol, e.currentTarget);
  $('bigClose').onclick = closeBig;
  $('bigFit').onclick = fitBig;
  bindSettings();
  bindSetupForm();
  $('setupShow').classList.toggle('on', settings.setup.show);
  $('setupShow').onclick = () => {
    settings.setup.show = !settings.setup.show;
    saveSettings();
    $('setupShow').classList.toggle('on', settings.setup.show);
    refreshChartSetups();
  };
  $('openBt').onclick = () => { $('bt').hidden = false; };
  $('btClose').onclick = () => { $('bt').hidden = true; };
  $('bt').onclick = (e) => { if (e.target.id === 'bt') $('bt').hidden = true; };
  $('btRun').onclick = runBacktest;

  document.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
    if (e.key === 'Escape' && $('markPop').classList.contains('show')) { closeMarkPop(); return; }
    if (!$('settings').hidden) { if (e.key === 'Escape') closeSettings(); return; }
    if (!$('bt').hidden) { if (e.key === 'Escape') $('bt').hidden = true; return; }
    const open = !$('big').classList.contains('hidden');
    if (!open) return;
    if (Draw.handleKey(e)) { e.preventDefault(); return; }
    if (/^[0-6]$/.test(e.key) && !e.ctrlKey && !e.altKey && !e.metaKey) {
      setMark(big.symbol, e.key === '0' ? null : +e.key - 1); // 1–6 — метка, 0 — снять
      return;
    }
    if (e.key === 'Escape') closeBig();
    if (e.key === 'a' || e.key === 'A' || e.key === 'ф' || e.key === 'Ф') fitBig();
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const i = state.rows.findIndex((r) => r.symbol === big.symbol);
      const next = state.rows[i + (e.key === 'ArrowDown' ? 1 : -1)];
      if (next) openBig(next.symbol);
    }
  });
}

/* ---------- старт ---------- */
async function main() {
  bindControls();
  Spikes.renderFeed();
  stream = new Stream(setStatus);
  try {
    await loadInstruments();
    await loadTickers();
  } catch (e) {
    $('grid').innerHTML = `<div class="cell-empty">Не удалось загрузить данные Bybit: ${e.message}. Проверьте интернет и обновите страницу.</div>`;
    return;
  }
  buildGrid();
  const fromHash = location.hash.slice(1).toUpperCase();
  if (state.instruments.has(fromHash)) openBig(fromHash);
  setInterval(() => loadTickers().catch((e) => console.warn('тикеры', e)), TICKER_POLL_MS);
  Dens.onUpdate(updateDensViews);
  Alerts.init();
  Spikes.onEvent(queueSpikeGrid);
  setInterval(() => { if (settings.gridMode === 'spikes') for (const g of gridCharts) updateCellHead(g); }, 30e3);
  Backup.afterStart((text) => toast(text, 6000));
  setInterval(() => { if (settings.setup.show && !$('big').classList.contains('hidden')) refreshChartSetups(); }, 60e3);
  refreshSpikeTracking();
  setInterval(refreshSpikeTracking, 5 * 60e3);
}

main();
