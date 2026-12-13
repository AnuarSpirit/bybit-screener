'use strict';

/* =========================================================================
 * Плотности — крупные лимитные заявки в стакане.
 * Стакан Bybit (1000 уровней) по WebSocket для: самых ликвидных монет,
 * отмеченных, монет в сетке и открытой на большом графике.
 *
 * Плотность — уровень, который одновременно:
 *   • не меньше минимальной суммы ($),
 *   • не меньше заданной доли суточного оборота монеты,
 *   • втрое крупнее 90-го перцентиля заявок рядом с ценой (выделяется из стакана),
 *   • не дальше заданного расстояния от цены и живёт не меньше заданного времени.
 * Попав в плотности, уровень держится в них, пока не станет меньше половины порога
 * (иначе заявки около порога мигают «есть — нет»).
 * Показываются 3 крупнейшие на каждой стороне.
 * ========================================================================= */

const Dens = (() => {
  const SYMBOLS_PER_STREAM = 30;
  const STANDOUT_Q = 0.9;    // перцентиль «обычных крупных» заявок
  const STANDOUT_MULT = 3;   // во сколько раз плотность крупнее его
  const EXIT_K = 0.5;        // уровень выходит из плотностей ниже этой доли порога
  const PER_SIDE = 3;

  const books = new Map();   // symbol -> { b, a, stream, unsub, ready, dens, mid, track }
  const groups = new Map();  // имя группы -> Set(symbol)
  const streams = [];        // { stream, count }
  const listeners = [];
  const goneHooks = [];  // плотность пропала: съели или сняли
  let timer = null;
  let quiet = false;     // пересчёт после смены порогов — исчезновения не считаются событиями

  const cfg = () => settings.dens;

  /* ---------- подписки ---------- */
  function pickStream() {
    let s = streams.find((x) => x.count < SYMBOLS_PER_STREAM);
    if (!s) {
      s = { stream: new Stream(), count: 0 };
      streams.push(s);
    }
    s.count++;
    return s;
  }

  function subscribe(sym) {
    const s = pickStream();
    const bk = { b: new Map(), a: new Map(), slot: s, ready: false, dens: [], mid: NaN, track: new Map() };
    bk.unsub = s.stream.on(`orderbook.1000.${sym}`, (data, msg) => {
      if (msg.type === 'snapshot') {
        bk.b = new Map(data.b.map(([p, q]) => [+p, +q]));
        bk.a = new Map(data.a.map(([p, q]) => [+p, +q]));
        bk.ready = true;
        return;
      }
      if (!bk.ready) return;
      for (const [p, q] of data.b) { if (+q) bk.b.set(+p, +q); else bk.b.delete(+p); }
      for (const [p, q] of data.a) { if (+q) bk.a.set(+p, +q); else bk.a.delete(+p); }
    });
    books.set(sym, bk);
  }

  function unsubscribe(sym) {
    const bk = books.get(sym);
    if (!bk) return;
    bk.unsub();
    bk.slot.count--;
    books.delete(sym);
  }

  function sync() {
    const want = new Set();
    for (const set of groups.values()) for (const s of set) want.add(s);
    for (const sym of [...books.keys()]) if (!want.has(sym)) unsubscribe(sym);
    for (const sym of want) if (!books.has(sym) && state.instruments.has(sym)) subscribe(sym);
    if (!timer) timer = setInterval(tick, 1000);
  }

  /* ---------- расчёт ---------- */
  function compute(sym, bk, now) {
    let bestBid = -Infinity;
    let bestAsk = Infinity;
    for (const p of bk.b.keys()) if (p > bestBid) bestBid = p;
    for (const p of bk.a.keys()) if (p < bestAsk) bestAsk = p;
    if (!Number.isFinite(bestBid) || !Number.isFinite(bestAsk)) return;
    const mid = (bestBid + bestAsk) / 2;
    const c = cfg();

    const lv = [];
    let lo = bestBid;
    let hi = bestAsk;
    for (const [p, q] of bk.b) {
      if (p < lo) lo = p;
      const dist = (1 - p / mid) * 100;
      if (dist <= c.maxDist) lv.push({ side: 'b', p, usd: p * q, dist });
    }
    for (const [p, q] of bk.a) {
      if (p > hi) hi = p;
      const dist = (p / mid - 1) * 100;
      if (dist <= c.maxDist) lv.push({ side: 'a', p, usd: p * q, dist });
    }
    bk.mid = mid;
    bk.range = [(1 - lo / mid) * 100, (hi / mid - 1) * 100];
    if (!lv.length) { bk.dens = []; bk.thr = NaN; bk.maxUsd = 0; return; }

    const sizes = lv.map((x) => x.usd).sort((x, y) => x - y);
    const turnover = state.tickers.get(sym)?.turnover || 0;
    const parts = {
      min: c.minK * 1000,
      turn: (turnover * c.turnPct) / 100,
      book: sizes[Math.min(sizes.length - 1, Math.floor(sizes.length * STANDOUT_Q))] * STANDOUT_MULT,
    };
    const thr = Math.max(parts.min, parts.turn, parts.book);
    bk.thr = thr;
    bk.parts = parts;
    bk.maxUsd = sizes[sizes.length - 1];

    // вход в плотности — от порога, выход — ниже половины порога; заодно считаем время жизни
    const seen = new Set();
    const ok = [];
    for (const x of lv) {
      if (x.usd < thr * EXIT_K) continue;
      const key = x.side + x.p;
      let tr = bk.track.get(key);
      if (!tr) {
        if (x.usd < thr) continue;
        tr = { first: now, side: x.side, p: x.p, peak: 0, shown: false };
        bk.track.set(key, tr);
      }
      seen.add(key);
      x.age = now - tr.first;
      tr.dist = x.dist;
      tr.peak = Math.max(tr.peak, x.usd);
      x.tr = tr;
      if (x.age >= c.minLife * 60000) ok.push(x);
    }
    for (const [k, tr] of bk.track) {
      if (seen.has(k)) continue;
      bk.track.delete(k);
      if (!tr.shown || quiet) continue;
      // заявки нет: цена прошла через уровень — съели; цена по эту сторону — сняли
      const eaten = tr.side === 'b' ? bestBid <= tr.p : bestAsk >= tr.p;
      const ev = { sym, side: tr.side, p: tr.p, usd: tr.peak, age: now - tr.first, lastDist: tr.dist, eaten };
      for (const fn of goneHooks) fn(ev);
    }

    bk.dens = ['b', 'a']
      .flatMap((side) => ok.filter((x) => x.side === side).sort((x, y) => y.usd - x.usd).slice(0, PER_SIDE))
      .sort((x, y) => x.dist - y.dist)
      .map(({ tr, ...x }) => { tr.shown = true; return x; });
  }

  function tick() {
    const now = Date.now();
    for (const [sym, bk] of books) if (bk.ready) compute(sym, bk, now);
    for (const fn of listeners) fn();
  }

  /* ---------- публичный интерфейс ---------- */
  return {
    /** Задать набор монет для группы ('base', 'grid', 'big'); подписки обновятся. */
    setGroup(name, symbols) {
      groups.set(name, new Set(symbols));
      sync();
    },
    /** Плотности монеты (отсортированы по расстоянию до цены) или null, если стакан не отслеживается. */
    get(sym) {
      const bk = books.get(sym);
      return bk && bk.ready ? bk.dens : null;
    },
    /** Почему столько плотностей: порог и из чего он сложился, крупнейшая заявка, охват стакана. */
    info(sym) {
      const bk = books.get(sym);
      if (!bk || !bk.ready || !bk.parts) return null;
      return { thr: bk.thr, parts: bk.parts, maxUsd: bk.maxUsd, range: bk.range };
    },
    nearest(sym) {
      return this.get(sym)?.[0] ?? null;
    },
    all() {
      const out = [];
      for (const [sym, bk] of books) if (bk.ready) for (const d of bk.dens) out.push({ sym, ...d });
      return out.sort((x, y) => x.dist - y.dist);
    },
    stats() {
      let ready = 0;
      for (const bk of books.values()) if (bk.ready) ready++;
      return { ready, total: books.size };
    },
    recompute() { quiet = true; try { tick(); } finally { quiet = false; } },
    onUpdate(fn) { listeners.push(fn); },
    onGone(fn) { goneHooks.push(fn); },
    symbols: () => [...books.keys()],
  };
})();
