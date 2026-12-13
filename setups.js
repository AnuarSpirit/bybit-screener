'use strict';

/* =========================================================================
 * Сетап «Коробка вчерашнего дня + вынос + V-разворот».
 *
 * 1. Контекст (1D): вчерашние максимум/минимум; тренд по EMA дневок (только по
 *    закрытым дням). Тренд вверх — ищем лонг, вниз — шорт.
 * 2. Вынос: в окне сессии цена прокалывает вчерашний минимум (лонг) /
 *    максимум (шорт).
 * 3. Подтверждение (5М), не позже N свечей после прокола:
 *    • свеча по направлению сделки закрывается телом обратно за вчерашний
 *      уровень (или за зону имбаланса импульса выноса);
 *    • откат от экстремума выноса ≥ заданной доли импульса;
 *    • V-образность: от экстремума до подтверждения не больше M свечей.
 * 4. Вход — закрытие подтверждающей свечи; стоп — за экстремумом выноса + запас;
 *    цель — R× риска.
 *
 * Детектор на свече k использует только свечи до k включительно (без заглядывания
 * в будущее). Симуляция сделки идёт со следующей свечи.
 * ========================================================================= */

const Setups = (() => {
  const DAY = 864e5;
  const HOUR = 36e5;
  const M5 = 3e5;

  const cfg = () => settings.setup;

  /* ---------- данные ---------- */
  const cache = new Map(); // `${sym}|${interval}` -> { bars, at }

  /** Свечи от fromMs до сейчас (листаем историю назад по 1000). Незакрытая последняя свеча отбрасывается. */
  async function fetchRange(sym, interval, fromMs, ivMs) {
    const key = `${sym}|${interval}`;
    const hit = cache.get(key);
    let bars;
    if (hit && hit.bars.length && hit.bars[0].ms <= fromMs) {
      if (Date.now() - hit.at < 60e3) return hit.bars;
      // история уже есть — дотягиваем только свежие свечи
      const fresh = await fetchKlines(sym, interval, 1000);
      const firstNew = fresh.length ? fresh[0].ms : Infinity;
      bars = hit.bars.filter((b) => b.ms < firstNew).concat(fresh);
    } else {
      bars = await fetchKlines(sym, interval, 1000);
    }
    while (bars.length && bars[0].ms > fromMs) {
      const older = await fetchKlines(sym, interval, 1000, bars[0].ms - 1);
      if (!older.length) break;
      bars = older.concat(bars);
    }
    const now = Date.now();
    bars = bars.filter((b) => b.ms + ivMs <= now); // только закрытые свечи
    cache.set(key, { bars, at: now });
    return bars;
  }

  async function loadData(sym, days) {
    const from = Math.floor(Date.now() / DAY) * DAY - days * DAY;
    const [daily, m5] = await Promise.all([
      fetchRange(sym, 'D', from - (cfg().trendEma + cfg().trendSlope + 5) * DAY, DAY),
      fetchRange(sym, '5', from, M5),
    ]);
    return { daily, m5: m5.filter((b) => b.ms >= from) };
  }

  /* ---------- тренд на дневках ---------- */
  function emaArr(vals, n) {
    const out = new Array(vals.length).fill(NaN);
    if (vals.length < n) return out;
    const k = 2 / (n + 1);
    let v = 0;
    for (let i = 0; i < n; i++) v += vals[i];
    v /= n;
    out[n - 1] = v;
    for (let i = n; i < vals.length; i++) { v = vals[i] * k + v * (1 - k); out[i] = v; }
    return out;
  }

  /** Тренд по закрытому дню k: 'up' | 'down' | 'none' | 'both' (фильтр выключен). */
  function trendAt(daily, ema, k) {
    const c = cfg();
    if (c.trendMode === 'off') return 'both';
    const e = ema[k];
    const ePrev = ema[k - c.trendSlope];
    if (!Number.isFinite(e) || !Number.isFinite(ePrev)) return 'none';
    const close = daily[k].close;
    if (close > e && e > ePrev) return 'up';
    if (close < e && e < ePrev) return 'down';
    return 'none';
  }

  /* ---------- детектор ---------- */
  function findFvg(m5, from, to, long) {
    let zone = null;
    for (let q = Math.max(from + 2, 2); q <= to; q++) {
      if (long && m5[q - 2].low > m5[q].high) zone = { top: m5[q - 2].low, bottom: m5[q].high };
      if (!long && m5[q - 2].high < m5[q].low) zone = { top: m5[q].low, bottom: m5[q - 2].high };
    }
    return zone;
  }

  const hhmm = (ms) => new Date(ms).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });

  /** Поиск сетапа за день. Возвращает { sig } или { why, kind } — почему сигнала нет. */
  function scanDay(m5, i, j, prev, dir, day) {
    const c = cfg();
    const long = dir === 'long';
    const sStart = day + c.sessStart * HOUR;
    const sEnd = day + c.sessEnd * HOUR;
    const end = Math.min(m5.length, j + c.confirmBars);
    let st = null;
    let outside = null; // первый прокол вне окна сессии
    let fail = null;    // последняя причина отказа после выноса

    const level = long ? 'минимум' : 'максимум';
    const noSignal = () => {
      if (fail) return fail;
      if (st) return { kind: 'noback', why: `после выноса в ${hhmm(m5[st.pierceIdx].ms)} цена не вернулась за уровень за ${c.confirmBars} св.` };
      if (outside != null) return { kind: 'outside', why: `вынос в ${hhmm(outside)} — вне сессии` };
      return { kind: 'nosweep', why: `вчерашний ${level} не проколот` };
    };

    for (let k = i; k < end; k++) {
      const b = m5[k];
      if (!st) {
        if (k >= j) break;
        const pierced = long ? b.low < prev.low : b.high > prev.high;
        if (b.ms < sStart || b.ms >= sEnd) {
          if (pierced && outside == null) outside = b.ms;
          continue;
        }
        if (!pierced) continue;
        // начало импульса выноса — экстремум за legBars свечей до прокола
        let legIdx = k;
        let legPrice = long ? -Infinity : Infinity;
        for (let q = Math.max(0, k - c.legBars); q <= k; q++) {
          const v = long ? m5[q].high : m5[q].low;
          if (long ? v > legPrice : v < legPrice) { legPrice = v; legIdx = q; }
        }
        st = { pierceIdx: k, legIdx, legPrice, ext: long ? b.low : b.high, extIdx: k };
      } else if (long ? b.low < st.ext : b.high > st.ext) {
        st.ext = long ? b.low : b.high;
        st.extIdx = k;
      }

      if (k === st.pierceIdx && !c.sameBar) continue;
      const bodyOk = long ? b.close > b.open : b.close < b.open;
      if (bodyOk) {
        const back = long ? b.close > prev.low : b.close < prev.high;
        const fvg = c.useFvg ? findFvg(m5, st.legIdx, st.extIdx, long) : null;
        const pastFvg = !!fvg && (long ? b.close > fvg.top : b.close < fvg.bottom);
        const leg = Math.abs(st.legPrice - st.ext);
        const retr = leg > 0 ? Math.abs(b.close - st.ext) / leg : 0;
        const fast = k - st.extIdx <= c.maxRevBars;
        if ((back || pastFvg) && !fast) fail = { kind: 'slow', why: `разворот медленный: ${k - st.extIdx} св. (макс. ${c.maxRevBars})` };
        else if ((back || pastFvg) && retr < c.retr) fail = { kind: 'shallow', why: `откат ${retr.toFixed(2)} < ${c.retr}` };
        if ((back || pastFvg) && retr >= c.retr && fast) {
          const entry = b.close;
          const sl = long ? st.ext * (1 - c.padPct / 100) : st.ext * (1 + c.padPct / 100);
          const risk = Math.abs(entry - sl);
          return { sig: {
            dir, day,
            prevHigh: prev.high, prevLow: prev.low,
            pierceMs: m5[st.pierceIdx].ms,
            legMs: m5[st.legIdx].ms, legPrice: st.legPrice,
            sweepMs: m5[st.extIdx].ms, sweepPrice: st.ext,
            confirmIdx: k, confirmMs: b.ms, entryMs: b.ms + M5,
            entry, sl, tp: long ? entry + c.rr * risk : entry - c.rr * risk,
            retr, bars: k - st.extIdx, fvg,
            reason: back ? 'закрытие за вчерашним уровнем' : 'закрытие за имбалансом',
          } };
        }
      }
      if (k - st.pierceIdx >= c.confirmBars) return noSignal();
    }
    return noSignal();
  }

  /** Все сигналы на истории. Возвращает { signals, days } — days для отрисовки коробок. */
  function detect(daily, m5) {
    const c = cfg();
    const dayIdx = new Map(daily.map((b, i) => [b.ms, i]));
    const ema = emaArr(daily.map((b) => b.close), c.trendEma);
    const signals = [];
    const days = [];
    let i = 0;
    while (i < m5.length) {
      const day = Math.floor(m5[i].ms / DAY) * DAY;
      let j = i;
      while (j < m5.length && m5[j].ms < day + DAY) j++;
      const di = dayIdx.get(day - DAY); // вчерашний (закрытый) день
      if (di != null) {
        const prev = daily[di];
        const trend = trendAt(daily, ema, di);
        const dirs = trend === 'both' ? ['long', 'short'] : trend === 'up' ? ['long'] : trend === 'down' ? ['short'] : [];
        const notes = [];
        const kinds = [];
        for (const dir of dirs) {
          const r = scanDay(m5, i, j, prev, dir, day);
          const name = dir === 'long' ? 'лонг' : 'шорт';
          if (r.sig) { signals.push({ ...r.sig, trend }); notes.push(`${name} ✓`); kinds.push('signal'); }
          else { notes.push(dirs.length > 1 ? `${name}: ${r.why}` : r.why); kinds.push(r.kind); }
        }
        if (!dirs.length) { notes.push('тренда нет — день пропущен'); kinds.push('notrend'); }
        days.push({ day, prevHigh: prev.high, prevLow: prev.low, trend, note: notes.join(' · '), kinds });
      }
      i = j;
    }
    return { signals, days };
  }

  /* ---------- симуляция сделки ---------- */
  function simulate(sig, m5) {
    const c = cfg();
    const k = settings.calc;
    const long = sig.dir === 'long';
    const feeIn = (k.entry === 'limit' ? k.feeMaker : k.feeTaker) / 100;
    const lossPerCoin = Math.abs(sig.entry - sig.sl) + sig.entry * feeIn + sig.sl * (k.feeTaker / 100);
    const maxBars = Math.round((c.maxHoldH * HOUR) / M5);
    let exit = null;
    let i = sig.confirmIdx + 1;
    const last = Math.min(m5.length - 1, sig.confirmIdx + maxBars);
    for (; i <= last; i++) {
      const b = m5[i];
      const hitSl = long ? b.low <= sig.sl : b.high >= sig.sl;
      const hitTp = long ? b.high >= sig.tp : b.low <= sig.tp;
      if (hitSl) { exit = { kind: 'sl', price: sig.sl, ms: b.ms, fee: k.feeTaker }; break; } // при касании обоих в одной свече — считаем стоп
      if (hitTp) { exit = { kind: 'tp', price: sig.tp, ms: b.ms, fee: k.feeMaker }; break; }
    }
    if (!exit) {
      if (sig.confirmIdx + maxBars < m5.length) {
        const b = m5[sig.confirmIdx + maxBars];
        exit = { kind: 'time', price: b.close, ms: b.ms, fee: k.feeTaker };
      } else {
        return { ...sig, open: true, exit: null, r: NaN };
      }
    }
    const pnl = (exit.price - sig.entry) * (long ? 1 : -1) - sig.entry * feeIn - exit.price * (exit.fee / 100);
    return { ...sig, open: false, exit, r: pnl / lossPerCoin };
  }

  /* ---------- статистика ---------- */
  function stats(trades) {
    const closed = trades.filter((t) => !t.open).sort((a, b) => a.entryMs - b.entryMs);
    const n = closed.length;
    const wins = closed.filter((t) => t.r > 0).length;
    let sum = 0;
    let peak = 0;
    let dd = 0;
    let streak = 0;
    let maxStreak = 0;
    const curve = [];
    for (const t of closed) {
      sum += t.r;
      peak = Math.max(peak, sum);
      dd = Math.max(dd, peak - sum);
      streak = t.r <= 0 ? streak + 1 : 0;
      maxStreak = Math.max(maxStreak, streak);
      curve.push({ ms: t.entryMs, r: sum });
    }
    const byHour = new Map();
    for (const t of closed) {
      const h = new Date(t.confirmMs).getHours(); // местное время
      const e = byHour.get(h) || { n: 0, r: 0, wins: 0 };
      e.n++; e.r += t.r; if (t.r > 0) e.wins++;
      byHour.set(h, e);
    }
    const byDir = {};
    for (const d of ['long', 'short']) {
      const arr = closed.filter((t) => t.dir === d);
      byDir[d] = { n: arr.length, wins: arr.filter((t) => t.r > 0).length, r: arr.reduce((a, t) => a + t.r, 0) };
    }
    return {
      n, wins, open: trades.length - n,
      winrate: n ? wins / n : 0,
      avgR: n ? sum / n : 0,
      sumR: sum, maxDD: dd, maxStreak,
      tp: closed.filter((t) => t.exit.kind === 'tp').length,
      sl: closed.filter((t) => t.exit.kind === 'sl').length,
      time: closed.filter((t) => t.exit.kind === 'time').length,
      byHour: [...byHour.entries()].sort((a, b) => a[0] - b[0]),
      byDir, curve,
    };
  }

  /* ---------- для графика: коробки, сессии, сделки ---------- */
  function overlayFor(res) {
    const c = cfg();
    const items = [];
    for (const d of res.days) {
      items.push({ kind: 'band', t1: d.day + c.sessStart * HOUR, t2: d.day + c.sessEnd * HOUR });
      const arrow = d.trend === 'up' ? '↑' : d.trend === 'down' ? '↓' : d.trend === 'both' ? '' : '—';
      items.push({
        kind: 'box', t1: d.day, t2: d.day + DAY, top: d.prevHigh, bottom: d.prevLow,
        color: d.trend === 'up' ? '#26a69a' : d.trend === 'down' ? '#ef5350' : '#7c8698',
        label: `вчера H/L${arrow ? ` · тренд ${arrow}` : ''} · ${d.note}`,
      });
    }
    for (const t of res.trades) {
      const endMs = t.exit ? t.exit.ms + M5 : t.entryMs + 24 * M5;
      items.push({
        kind: 'trade', type: t.dir,
        points: [{ t: t.confirmMs, p: t.entry }, { t: Math.max(endMs, t.confirmMs + 6 * M5), p: t.tp }, { t: t.confirmMs, p: t.sl }],
        result: t.open ? { text: 'в сделке', color: '#3a4252' }
          : { text: `${t.exit.kind === 'tp' ? 'Цель' : t.exit.kind === 'sl' ? 'Стоп' : 'По времени'} ${t.r >= 0 ? '+' : '−'}${Math.abs(t.r).toFixed(2)}R`, color: t.r > 0 ? '#1f8a7f' : '#c94442' },
      });
    }
    return items;
  }

  function markersFor(res) {
    const out = [];
    for (const t of res.trades) {
      const long = t.dir === 'long';
      out.push({ ms: t.sweepMs, position: long ? 'belowBar' : 'aboveBar', color: '#f5c542', shape: 'circle', text: 'вынос' });
      out.push({ ms: t.confirmMs, position: long ? 'belowBar' : 'aboveBar', color: long ? '#26a69a' : '#ef5350', shape: long ? 'arrowUp' : 'arrowDown', text: long ? 'Лонг' : 'Шорт' });
    }
    return out;
  }

  /** Полный прогон по монете: сигналы + сделки. */
  async function run(sym, days) {
    const { daily, m5 } = await loadData(sym, days);
    const res = detect(daily, m5);
    res.trades = res.signals.map((s) => ({ ...simulate(s, m5), sym }));
    return res;
  }

  return { run, stats, overlayFor, markersFor, detect, simulate, loadData };
})();
