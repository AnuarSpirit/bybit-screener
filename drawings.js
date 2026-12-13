'use strict';

/* =========================================================================
 * Инструменты рисования и линейка для большого графика.
 * Рисунки привязаны ко времени и цене (а не к пикселям), поэтому
 * сохраняются при смене таймфрейма и хранятся в браузере по каждой монете.
 * Линейка: нажать колесо мыши (или Shift + клик) — тянуть — отпустить.
 * ========================================================================= */

const Draw = (() => {
  const COLORS = ['#4c8dff', '#f5c542', '#26a69a', '#ef5350', '#c77dff', '#e6e9ef'];
  const FIB = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1];

  const I = (d) => `<svg viewBox="0 0 18 18" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
  const ICON = {
    cursor: I('<path d="M5 2.5l9 6.2-4.2 1.1-2.2 4.2z" fill="currentColor"/>'),
    trend: I('<path d="M4 14L14 4"/><circle cx="4" cy="14" r="1.8"/><circle cx="14" cy="4" r="1.8"/>'),
    ray: I('<path d="M4 14L16.5 2.5"/><circle cx="4" cy="14" r="1.8"/>'),
    hline: I('<path d="M1.5 9h15"/><circle cx="9" cy="9" r="1.8"/>'),
    hray: I('<path d="M4 9h12.5"/><circle cx="4" cy="9" r="1.8"/>'),
    vline: I('<path d="M9 1.5v15"/><circle cx="9" cy="9" r="1.8"/>'),
    rect: I('<rect x="3" y="5" width="12" height="8" rx="1"/>'),
    fib: I('<path d="M2 3.5h14M2 7.5h14M2 11h14M2 14.5h14" stroke-width="1.2"/>'),
    ruler: I('<rect x="1.5" y="6" width="15" height="6" rx="1"/><path d="M4.5 6v2.5M7.5 6v3.5M10.5 6v2.5M13.5 6v3.5"/>'),
    clicklvl: I('<path d="M1.5 6h15"/><path d="M8 9l6 2.6-2.6.9-1.1 2.6z" fill="currentColor"/>'),
    magnet: I('<path d="M4.5 3v6a4.5 4.5 0 0 0 9 0V3"/><path d="M4.5 6h2.5M11 6h2.5"/>'),
    bell: I('<path d="M4.5 12.5V8.2a4.5 4.5 0 0 1 9 0v4.3l1.3 1.3H3.2z"/><path d="M7.4 15.6a1.7 1.7 0 0 0 3.2 0"/>'),
    eye: I('<path d="M1.5 9s2.8-5 7.5-5 7.5 5 7.5 5-2.8 5-7.5 5-7.5-5-7.5-5z"/><circle cx="9" cy="9" r="2.2"/>'),
    trash: I('<path d="M3 5h12M7 5V3h4v2M5 5l.8 10h6.4L13 5"/>'),
    long: I('<rect x="2.5" y="2.5" width="13" height="7" rx="1" fill="#26a69a" fill-opacity="0.35" stroke="#26a69a"/><rect x="2.5" y="9.5" width="13" height="5" rx="1" fill="#ef5350" fill-opacity="0.35" stroke="#ef5350"/><path d="M9 12.5V4.5M6.5 7L9 4.5 11.5 7"/>'),
    short: I('<rect x="2.5" y="2.5" width="13" height="5" rx="1" fill="#ef5350" fill-opacity="0.35" stroke="#ef5350"/><rect x="2.5" y="7.5" width="13" height="8" rx="1" fill="#26a69a" fill-opacity="0.35" stroke="#26a69a"/><path d="M9 5.5v8M6.5 11L9 13.5 11.5 11"/>'),
  };
  const TOOLS = [
    { id: 'cursor', title: 'Курсор · Esc\nОбычный режим: двигать график, выделять и перетаскивать рисунки' },
    { id: 'trend', title: 'Трендовая линия\nПротяните мышью от точки к точке или поставьте две точки кликами', pts: 2 },
    { id: 'ray', title: 'Луч\nЛиния через две точки, продолжается до края графика', pts: 2 },
    { id: 'hline', title: 'Горизонтальный уровень\nКлик — уровень через весь график. Быстрее: правый клик по графику', pts: 1 },
    { id: 'hray', title: 'Горизонтальный луч\nУровень от точки клика вправо', pts: 1 },
    { id: 'vline', title: 'Вертикальная линия\nОтметить момент времени', pts: 1 },
    { id: 'rect', title: 'Прямоугольник\nВыделить зону: протяните из угла в угол', pts: 2 },
    { id: 'fib', title: 'Коррекция Фибоначчи\nПротяните от начала движения к его концу — уровни 0.236…0.786', pts: 2 },
    { id: 'long', title: 'Длинная позиция (лонг)\nКлик — точка входа. Зелёная зона — цель, красная — стоп. Тяните кружки, чтобы настроить. Показывает % до цели и стопа и соотношение риск/прибыль', pts: 'pos' },
    { id: 'short', title: 'Короткая позиция (шорт)\nКлик — точка входа. Цель ниже входа, стоп выше. Тяните кружки, чтобы настроить', pts: 'pos' },
    { id: 'ruler', title: 'Линейка · колесо мыши или Shift + клик\nИзмерить расстояние: изменение цены, %, число свечей и время', pts: 2 },
  ];
  const TOOL = Object.fromEntries(TOOLS.map((t) => [t.id, t]));

  let api = null;   // { chart, series, el, wrap, bars(), intervalMs(), symbol() }
  let svg, bar;
  let tool = 'cursor';
  let color = COLORS[0];
  let magnet = localStorage.getItem('drawMagnet') === '1';
  let clickLevel = localStorage.getItem('drawClickLevel') !== '0'; // уровень по правому клику
  let hidden = false;
  const store = JSON.parse(localStorage.getItem('drawings') || '{}');
  let list = [];
  let selectedId = null;
  let hover = null;      // { id, handle }
  let pending = null;    // рисунок в процессе: { type, color, points, down }
  let ruler = null;      // { a, b, done, down, btn }
  let drag = null;       // { id, handle, start, orig, moved }
  let lastHit = null;
  let active = false;
  let overlay = [];     // нередактируемые фигуры от детектора сетапов
  let version = 0;
  let lastKey = '';

  let lastSel = null;
  const bump = () => {
    version++;
    if (selectedId !== lastSel) { lastSel = selectedId; if (bar) renderBar(); } // палитра показывает цвет выделенного
  };

  /* ---------- геометрия ---------- */
  function frame() {
    const bars = api.bars();
    if (!bars.length) return null;
    const ts = api.chart.timeScale();
    const x0 = ts.logicalToCoordinate(0);
    const x100 = ts.logicalToCoordinate(100);
    if (x0 == null || x100 == null) return null;
    return {
      bars, x0, sp: (x100 - x0) / 100,
      w: ts.width(), h: api.el.clientHeight - ts.height(),
      psw: api.chart.priceScale('right').width(),
      iv: api.intervalMs(),
    };
  }

  function msToLogical(f, ms) {
    const b = f.bars;
    if (ms <= b[0].ms) return (ms - b[0].ms) / f.iv;
    let lo = 0;
    let hi = b.length - 1;
    while (lo < hi) {
      const m = (lo + hi + 1) >> 1;
      if (b[m].ms <= ms) lo = m; else hi = m - 1;
    }
    const next = b[lo + 1];
    return lo + (ms - b[lo].ms) / (next ? next.ms - b[lo].ms : f.iv);
  }

  function logicalToMs(f, l) {
    const b = f.bars;
    const n = b.length;
    if (l <= 0) return b[0].ms + l * f.iv;
    if (l >= n - 1) return b[n - 1].ms + (l - (n - 1)) * f.iv;
    const i = Math.floor(l);
    return b[i].ms + (l - i) * (b[i + 1].ms - b[i].ms);
  }

  function toXY(f, pt) {
    return { x: f.x0 + msToLogical(f, pt.t) * f.sp, y: api.series.priceToCoordinate(pt.p) ?? -9999 };
  }

  function fromXY(f, x, y, useMagnet = true) {
    const l = Math.round((x - f.x0) / f.sp);
    let p = api.series.coordinateToPrice(y);
    if (useMagnet && magnet && l >= 0 && l < f.bars.length) {
      const b = f.bars[l];
      let best = null;
      let bd = Infinity;
      for (const v of [b.open, b.high, b.low, b.close]) {
        const d = Math.abs(api.series.priceToCoordinate(v) - y);
        if (d < bd) { bd = d; best = v; }
      }
      if (bd < 40) p = best;
    }
    return { t: logicalToMs(f, l), p };
  }

  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

  function distSeg(p, a, b) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len2 = dx * dx + dy * dy;
    const t = len2 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2)) : 0;
    return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
  }

  function extend(a, b) {
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len < 0.5) return b;
    const k = 20000 / len;
    return { x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k };
  }

  /* ---------- попадание мышью ---------- */
  function hitTest(f, p) {
    if (hidden) return null;
    for (let i = list.length - 1; i >= 0; i--) {
      const d = list[i];
      const P = d.points.map((q) => toXY(f, q));
      for (let h = 0; h < P.length; h++) if (dist(p, P[h]) < 8) return { id: d.id, handle: h };
      const [A, B] = P;
      let hit = false;
      switch (d.type) {
        case 'trend': hit = distSeg(p, A, B) < 6; break;
        case 'ray': hit = distSeg(p, A, extend(A, B)) < 6; break;
        case 'hline': hit = Math.abs(p.y - A.y) < 6; break;
        case 'hray': hit = Math.abs(p.y - A.y) < 6 && p.x >= A.x - 6; break;
        case 'vline': hit = Math.abs(p.x - A.x) < 6; break;
        case 'long':
        case 'short': {
          const ys = P.map((q) => q.y);
          hit = p.x >= Math.min(A.x, B.x) - 4 && p.x <= Math.max(A.x, B.x) + 4 &&
                p.y >= Math.min(...ys) - 4 && p.y <= Math.max(...ys) + 4;
          break;
        }
        case 'rect':
        case 'fib':
          hit = p.x >= Math.min(A.x, B.x) - 4 && p.x <= Math.max(A.x, B.x) + 4 &&
                p.y >= Math.min(A.y, B.y) - 4 && p.y <= Math.max(A.y, B.y) + 4;
          break;
      }
      if (hit) return { id: d.id, handle: -1 };
    }
    return null;
  }

  /* ---------- отрисовка ---------- */
  const fmtP = (v) => fmtPrice(api.symbol(), v);
  const darkText = (c) => c === '#f5c542' || c === '#e6e9ef';
  const line = (a, b, c, sw, extra = '') =>
    `<line x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}" stroke="${c}" stroke-width="${sw}" ${extra}/>`;

  function priceTag(f, p, y, c) {
    return `<rect x="${f.w}" y="${y - 9}" width="${f.psw}" height="18" fill="${c}"/>` +
      `<text x="${f.w + 5}" y="${y + 4}" fill="${darkText(c) ? '#0d1016' : '#fff'}">${fmtP(p)}</text>`;
  }

  const isLevel = (d) => d.type === 'hline' || d.type === 'hray';

  // колокольчик над правым концом уровня: на нём стоит алерт
  function bellMark(f, y, c) {
    return `<g transform="translate(${f.w - 22},${y - 17}) scale(0.8)"><path d="M4.5 12.5V8.2a4.5 4.5 0 0 1 9 0v4.3l1.3 1.3H3.2z" fill="${c}"/><path d="M7.4 15.6a1.7 1.7 0 0 0 3.2 0" stroke="${c}" stroke-width="1.6" fill="none"/></g>`;
  }

  function shape(f, d, sel, axis) {
    const c = d.color;
    const sw = sel ? 2 : 1.5;
    const P = d.points.map((q) => toXY(f, q));
    const [A, B] = P;
    let s = '';
    switch (d.type) {
      case 'trend': s = line(A, B, c, sw); break;
      case 'ray': s = line(A, extend(A, B), c, sw); break;
      case 'hline':
        s = line({ x: 0, y: A.y }, { x: f.w, y: A.y }, c, sw);
        if (d.alert) s += bellMark(f, A.y, c);
        axis.push(priceTag(f, d.points[0].p, A.y, c));
        break;
      case 'hray':
        s = line(A, { x: f.w, y: A.y }, c, sw);
        if (d.alert) s += bellMark(f, A.y, c);
        axis.push(priceTag(f, d.points[0].p, A.y, c));
        break;
      case 'vline': s = line({ x: A.x, y: 0 }, { x: A.x, y: f.h }, c, sw); break;
      case 'rect': {
        const x = Math.min(A.x, B.x);
        const y = Math.min(A.y, B.y);
        s = `<rect x="${x}" y="${y}" width="${Math.abs(B.x - A.x)}" height="${Math.abs(B.y - A.y)}" fill="${c}" fill-opacity="0.12" stroke="${c}" stroke-width="${sw}"/>`;
        break;
      }
      case 'long':
      case 'short': s = position(f, d, P, sel); break;
      case 'fib': {
        const x1 = Math.min(A.x, B.x);
        const x2 = Math.max(A.x, B.x);
        const pa = d.points[0].p;
        const pb = d.points[1].p;
        s = line(A, B, c, 1, 'stroke-dasharray="4 4" opacity="0.6"');
        let prevY = null;
        for (const L of FIB) {
          const price = pb + (pa - pb) * L;
          const y = api.series.priceToCoordinate(price);
          if (prevY != null) {
            s += `<rect x="${x1}" y="${Math.min(prevY, y)}" width="${x2 - x1}" height="${Math.abs(y - prevY)}" fill="${c}" fill-opacity="${L === 0.618 || L === 0.5 ? 0.1 : 0.04}"/>`;
          }
          s += line({ x: x1, y }, { x: x2, y }, c, L === 0.5 || L === 0.618 ? sw : 1);
          s += `<text x="${x1 + 4}" y="${y - 3}" fill="${c}">${L} (${fmtP(price)})</text>`;
          prevY = y;
        }
        break;
      }
    }
    if (sel) for (const q of P) s += `<circle cx="${q.x}" cy="${q.y}" r="4.5" fill="#0d1016" stroke="${c}" stroke-width="2"/>`;
    return s;
  }

  function pill(text, cx, cy, bg) {
    const w = text.length * 6.4 + 14;
    return `<rect x="${cx - w / 2}" y="${cy - 9}" width="${w}" height="18" rx="3" fill="${bg}"/>` +
      `<text x="${cx}" y="${cy + 4}" fill="#fff" text-anchor="middle">${text}</text>`;
  }

  /** Длинная/короткая позиция: points = [вход (лево), цель (право), стоп (лево)]. */
  function position(f, d, P, sel) {
    const [A, B, C] = P;
    const entry = d.points[0].p;
    const tp = d.points[1].p;
    const sl = d.points[2].p;
    const x1 = Math.min(A.x, B.x);
    const w = Math.max(1, Math.abs(B.x - A.x));
    const cx = x1 + w / 2;
    let s = `<rect x="${x1}" y="${Math.min(A.y, B.y)}" width="${w}" height="${Math.abs(B.y - A.y)}" fill="#26a69a" fill-opacity="0.22"/>`;
    s += `<rect x="${x1}" y="${Math.min(A.y, C.y)}" width="${w}" height="${Math.abs(C.y - A.y)}" fill="#ef5350" fill-opacity="0.22"/>`;
    s += line({ x: x1, y: A.y }, { x: x1 + w, y: A.y }, '#c8ccd4', 1.5);

    const pct = (v) => (v / entry - 1) * 100;
    const sgn = (v) => (v >= 0 ? '+' : '−') + Math.abs(v).toFixed(2);
    const risk = Math.abs(sl - entry);
    const rr = risk ? Math.abs(tp - entry) / risk : 0;
    const dirSign = d.type === 'long' ? 1 : -1;
    const last = f.bars[f.bars.length - 1];
    const now = !d.result && last && last.ms >= d.points[0].t ? ` · сейчас ${sgn(pct(last.close) * dirSign)}%` : '';

    // калькулятор: объём под заданный риск, прибыль/убыток в $ с комиссиями
    const c = api.calc?.(d.type, entry, tp, sl);
    const usd = (v) => `${v < 0 ? '−' : ''}$${Math.abs(v) >= 1000 ? fmtCompact(Math.abs(v)) : Math.abs(v).toFixed(2)}`;
    const tpUsd = c ? ` · ${c.profit >= 0 ? '+' : ''}${usd(c.profit)}` : '';
    const slUsd = c ? ` · ${usd(-c.loss)}` : '';
    const rrShown = c ? c.rr : rr;

    const off = (y, ref) => (y < ref ? 12 : -12); // подпись внутри зоны у внешнего края
    s += pill(`Цель ${fmtP(tp)} (${sgn(pct(tp))}%)${tpUsd}`, cx, B.y + off(B.y, A.y), '#1f8a7f');
    s += pill(`Стоп ${fmtP(sl)} (${sgn(pct(sl))}%)${slUsd}`, cx, C.y + off(C.y, A.y), '#c94442');
    if (d.result) {
      // сделка, найденная детектором сетапа: показываем итог
      s += pill(`${d.type === 'long' ? 'Лонг' : 'Шорт'} ${fmtP(entry)} · ${d.result.text}`, cx, A.y, d.result.color);
      return s;
    }
    s += pill(`${d.type === 'long' ? 'Лонг' : 'Шорт'} ${fmtP(entry)} · R:R ${rrShown.toFixed(2)}${now}${c?.warns.length ? ' · ⚠' : ''}`, cx, A.y, c?.warns.length ? '#8a6d1f' : '#3a4252');

    // подробности — у выделенной позиции
    if (sel && c) {
      const lines = [
        { t: `Объём ${c.qtyStr} ${c.coin} ($${fmtCompact(c.notional)}) · маржа ${usd(c.margin)} при ×${c.leverage}`, cls: '#d7dce5' },
        { t: `Риск ${usd(c.loss)} = ${c.riskPct}% от $${fmtCompact(c.deposit)} · R:R с комиссиями ${c.rr.toFixed(2)}`, cls: '#d7dce5' },
        { t: `Комиссии ${usd(c.feesStop)} при стопе · ликвидация ≈ ${fmtP(c.liq)}`, cls: '#7c8698' },
        ...c.warns.map((w) => ({ t: `⚠ ${w}`, cls: '#f5c542' })),
      ];
      const bw = Math.max(...lines.map((l) => l.t.length)) * 6.4 + 18;
      const bh = lines.length * 16 + 10;
      const bottom = Math.max(A.y, B.y, C.y);
      const top = Math.min(A.y, B.y, C.y);
      let by = bottom + 10;
      if (by + bh > f.h - 2) by = top - bh - 10;
      const bx = Math.max(2, Math.min(f.w - bw - 2, x1));
      s += `<rect x="${bx}" y="${by}" width="${bw}" height="${bh}" rx="5" fill="#1a202b" stroke="#2f3747"/>`;
      lines.forEach((l, i) => { s += `<text x="${bx + 9}" y="${by + 18 + i * 16}" fill="${l.cls}">${l.t}</text>`; });
    }
    return s;
  }

  function makePosition(f, type, pt, p) {
    const up = type === 'long' ? 1 : -1;
    const l0 = Math.round((p.x - f.x0) / f.sp);
    const width = Math.max(10, Math.round((f.w * 0.18) / f.sp));
    return {
      type,
      color: type === 'long' ? '#26a69a' : '#ef5350',
      points: [
        { t: pt.t, p: pt.p },
        { t: logicalToMs(f, l0 + width), p: api.series.coordinateToPrice(p.y - up * 90) },
        { t: pt.t, p: api.series.coordinateToPrice(p.y + up * 45) },
      ],
    };
  }

  function fmtDur(ms) {
    const m = Math.round(ms / 60000);
    const d = Math.floor(m / 1440);
    const h = Math.floor((m % 1440) / 60);
    const mm = m % 60;
    if (d) return `${d}д${h ? ` ${h}ч` : ''}`;
    if (h) return `${h}ч${mm ? ` ${mm}м` : ''}`;
    return `${mm}м`;
  }

  function drawRuler(f, r) {
    const A = toXY(f, r.a);
    const B = toXY(f, r.b);
    const up = r.b.p >= r.a.p;
    const c = up ? '#4c8dff' : '#ef5350';
    const x1 = Math.min(A.x, B.x);
    const y1 = Math.min(A.y, B.y);
    const mx = (A.x + B.x) / 2;
    const my = (A.y + B.y) / 2;
    let s = `<rect x="${x1}" y="${y1}" width="${Math.abs(B.x - A.x)}" height="${Math.abs(B.y - A.y)}" fill="${c}" fill-opacity="0.18"/>`;
    s += line({ x: mx, y: A.y }, { x: mx, y: B.y }, c, 1.5);
    s += line({ x: A.x, y: my }, { x: B.x, y: my }, c, 1.5);
    const vy = B.y < A.y ? 6 : -6;
    const hx = B.x > A.x ? -6 : 6;
    if (Math.abs(B.y - A.y) > 8) s += `<polyline points="${mx - 4},${B.y + vy} ${mx},${B.y} ${mx + 4},${B.y + vy}" fill="none" stroke="${c}" stroke-width="1.5"/>`;
    if (Math.abs(B.x - A.x) > 8) s += `<polyline points="${B.x + hx},${my - 4} ${B.x},${my} ${B.x + hx},${my + 4}" fill="none" stroke="${c}" stroke-width="1.5"/>`;

    const dp = r.b.p - r.a.p;
    const pct = (dp / r.a.p) * 100;
    const sign = dp >= 0 ? '+' : '−';
    const bars = Math.round(msToLogical(f, r.b.t) - msToLogical(f, r.a.t));
    const t1 = `${sign}${fmtP(Math.abs(dp))}  (${sign}${Math.abs(pct).toFixed(2)}%)`;
    const t2 = `${bars} бар. · ${fmtDur(Math.abs(bars) * f.iv)}`;
    const w = Math.max(t1.length, t2.length) * 7 + 16;
    const h = 38;
    const lx = Math.max(2, Math.min(f.w - w - 2, mx - w / 2));
    let ly = up ? y1 - h - 6 : Math.max(A.y, B.y) + 6;
    ly = Math.max(2, Math.min(f.h - h - 2, ly));
    s += `<rect x="${lx}" y="${ly}" width="${w}" height="${h}" rx="4" fill="${c}"/>`;
    s += `<text x="${lx + w / 2}" y="${ly + 15}" fill="#fff" text-anchor="middle" font-weight="600">${t1}</text>`;
    s += `<text x="${lx + w / 2}" y="${ly + 31}" fill="#fff" text-anchor="middle">${t2}</text>`;
    return s;
  }

  function overlayShape(f, o) {
    const xOf = (t) => f.x0 + msToLogical(f, t) * f.sp;
    if (o.kind === 'band') {
      const x1 = xOf(o.t1);
      const x2 = xOf(o.t2);
      if (x2 < 0 || x1 > f.w) return '';
      return `<rect x="${x1}" y="0" width="${Math.max(0, x2 - x1)}" height="${f.h}" fill="#4c8dff" fill-opacity="0.05"/>`;
    }
    if (o.kind === 'box') {
      const x1 = xOf(o.t1);
      const x2 = xOf(o.t2);
      if (x2 < 0 || x1 > f.w) return '';
      const yt = api.series.priceToCoordinate(o.top);
      const yb = api.series.priceToCoordinate(o.bottom);
      if (yt == null || yb == null) return '';
      return `<rect x="${x1}" y="${yt}" width="${x2 - x1}" height="${yb - yt}" fill="${o.color}" fill-opacity="0.04"/>` +
        line({ x: x1, y: yt }, { x: x2, y: yt }, o.color, 1, 'stroke-dasharray="6 4" opacity="0.8"') +
        line({ x: x1, y: yb }, { x: x2, y: yb }, o.color, 1, 'stroke-dasharray="6 4" opacity="0.8"') +
        `<text x="${x1 + 4}" y="${yt - 4}" fill="${o.color}" opacity="0.9">${o.label}</text>`;
    }
    if (o.kind === 'trade') {
      const P = o.points.map((q) => toXY(f, q));
      if (Math.max(P[0].x, P[1].x) < 0 || Math.min(P[0].x, P[1].x) > f.w) return '';
      return position(f, o, P, false);
    }
    return '';
  }

  function render() {
    const f = frame();
    if (!f) { if (lastKey) { svg.innerHTML = ''; lastKey = ''; } return; }
    const ref = f.bars[f.bars.length - 1].close;
    const key = [f.x0, f.sp, f.w, f.h, f.psw, api.series.priceToCoordinate(ref), api.series.priceToCoordinate(ref * 0.9), version].join('|');
    if (key === lastKey) return;
    lastKey = key;

    const axis = [];
    let body = '';
    for (const o of overlay) body += overlayShape(f, o);
    if (!hidden) {
      for (const d of list) body += shape(f, d, d.id === selectedId || d.id === hover?.id, axis);
    }
    if (pending) body += shape(f, pending, true, axis);
    if (ruler) body += drawRuler(f, ruler);
    svg.innerHTML =
      `<defs><clipPath id="drawClip"><rect x="0" y="0" width="${f.w}" height="${f.h}"/></clipPath></defs>` +
      `<g clip-path="url(#drawClip)">${body}</g>${axis.join('')}`;
  }

  function loop() {
    if (!active) return;
    render();
    requestAnimationFrame(loop);
  }

  /* ---------- хранение ---------- */
  function save() {
    const sym = api.symbol();
    if (list.length) store[sym] = list; else delete store[sym];
    localStorage.setItem('drawings', JSON.stringify(store));
    api.onSave?.();
  }

  function add(d) {
    d.id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    if (isLevel(d) && api.autoAlert?.()) d.alert = true; // новым уровням — сразу алерт (настраивается в ⚙)
    list.push(d);
    selectedId = d.id;
    save();
  }

  /* ---------- мышь ---------- */
  function local(e) {
    const r = api.el.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  function decide(e, f, p) {
    if (!f || (e.button !== 0 && e.button !== 1)) return null;
    if (p.x > f.w || p.y > f.h) return null; // шкалы цены/времени — оставляем графику
    if (ruler && !ruler.done) return 'finishRuler';
    if (e.button === 1) return 'ruler';
    if (ruler && ruler.done) return 'dismissRuler';
    if (pending) return 'finishPending';
    if (e.shiftKey) return 'ruler';
    if (tool !== 'cursor') return 'create';
    lastHit = hitTest(f, p);
    return lastHit ? 'drag' : null;
  }

  function onPointerDown(e) {
    const f = frame();
    if (decide(e, f, local(e))) e.stopPropagation();
  }

  function onDown(e) {
    const f = frame();
    const p = local(e);
    const act = decide(e, f, p);
    if (!act) {
      if (selectedId && e.button === 0) { selectedId = null; bump(); }
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    const pt = fromXY(f, p.x, p.y);
    switch (act) {
      case 'ruler': ruler = { a: pt, b: pt, done: false, down: p, btn: e.button }; break;
      case 'finishRuler': ruler.b = pt; ruler.done = true; ruler.down = null; afterRuler(); break;
      case 'dismissRuler': ruler = null; break;
      case 'finishPending': pending.points[1] = pt; commitPending(); break;
      case 'create':
        if (tool === 'ruler') { ruler = { a: pt, b: pt, done: false, down: p, btn: e.button }; break; }
        if (TOOL[tool].pts === 'pos') { add(makePosition(f, tool, pt, p)); setTool('cursor'); break; }
        if (TOOL[tool].pts === 1) { add({ type: tool, color, points: [pt] }); setTool('cursor'); }
        else pending = { type: tool, color, points: [pt, pt], down: p };
        break;
      case 'drag': {
        const d = list.find((x) => x.id === lastHit.id);
        selectedId = d.id;
        drag = { id: d.id, handle: lastHit.handle, start: fromXY(f, p.x, p.y, false), orig: d.points.map((q) => ({ ...q })), moved: false };
        break;
      }
    }
    bump();
  }

  function onMove(e) {
    if (!active) return;
    const f = frame();
    if (!f) return;
    const p = local(e);
    if (ruler && !ruler.done) { ruler.b = fromXY(f, p.x, p.y); bump(); return; }
    if (pending) { pending.points[1] = fromXY(f, p.x, p.y); bump(); return; }
    if (drag) {
      const d = list.find((x) => x.id === drag.id);
      if (!d) { drag = null; return; }
      if (drag.handle >= 0) {
        d.points[drag.handle] = fromXY(f, p.x, p.y);
        if (d.type === 'long' || d.type === 'short') d.points[2].t = d.points[0].t; // стоп двигается только по вертикали
      } else {
        const cur = fromXY(f, p.x, p.y, false);
        const dt = cur.t - drag.start.t;
        const dp = cur.p - drag.start.p;
        d.points = drag.orig.map((q) => ({ t: q.t + dt, p: q.p + dp }));
      }
      drag.moved = true;
      bump();
      return;
    }
    const inside = p.x >= 0 && p.y >= 0 && p.x <= f.w && p.y <= f.h;
    const h = inside && tool === 'cursor' ? hitTest(f, p) : null;
    if (h?.id !== hover?.id || h?.handle !== hover?.handle) { hover = h; bump(); }
    updateCursor();
  }

  function onUp(e) {
    if (!active) return;
    const p = local(e);
    if (ruler && !ruler.done && ruler.down && e.button === ruler.btn) {
      if (dist(p, ruler.down) > 5) { ruler.done = true; afterRuler(); }
      else ruler.down = null; // клик без протяжки — линейка следует за мышью до следующего клика
      bump();
    } else if (pending && pending.down && e.button === 0) {
      if (dist(p, pending.down) > 5) commitPending();
      else pending.down = null;
      bump();
    } else if (drag) {
      if (drag.moved) save();
      drag = null;
      bump();
    }
    updateCursor();
  }

  function commitPending() {
    const { type, color: c, points } = pending;
    pending = null;
    add({ type, color: c, points });
    setTool('cursor');
  }

  /** Включить/снять алерт на выделенном уровне. */
  function toggleAlert() {
    const d = list.find((x) => x.id === selectedId);
    if (!d || !isLevel(d)) {
      if (typeof toast === 'function') toast('Выделите уровень (клик по линии), потом нажмите 🔔 или B');
      return;
    }
    d.alert = !d.alert;
    save();
    if (typeof toast === 'function') toast(d.alert ? `🔔 Алерт на ${fmtP(d.points[0].p)}: сообщу, когда цена дойдёт` : 'Алерт с уровня снят');
    renderBar();
    bump();
  }

  function afterRuler() {
    if (tool === 'ruler') setTool('cursor');
  }

  function updateCursor() {
    const cl = api.wrap.classList;
    const drawing = tool !== 'cursor' || pending || (ruler && !ruler.done);
    cl.toggle('c-cross', !!drawing);
    cl.toggle('c-move', !drawing && !!(drag || hover));
  }

  /* ---------- панель инструментов ---------- */
  function setTool(t) {
    tool = t;
    if (t !== 'cursor') selectedId = null;
    renderBar();
    updateCursor();
    bump();
  }

  function renderBar() {
    bar.querySelectorAll('[data-tool]').forEach((b) => b.classList.toggle('on', b.dataset.tool === tool));
    bar.querySelector('[data-act="magnet"]').classList.toggle('on', magnet);
    bar.querySelector('[data-act="clicklvl"]').classList.toggle('on', clickLevel);
    bar.querySelector('[data-act="hide"]').classList.toggle('on', hidden);
    const sel = list.find((x) => x.id === selectedId);
    bar.querySelector('[data-act="bell"]').classList.toggle('on', !!(sel && isLevel(sel) && sel.alert));
    const shown = sel ? sel.color : color;
    bar.querySelectorAll('[data-color]').forEach((b) => b.classList.toggle('on', b.dataset.color === shown));
  }

  function buildBar() {
    bar.innerHTML =
      TOOLS.map((t) => `<button data-tool="${t.id}" title="${t.title}">${ICON[t.id]}</button>`).join('') +
      '<div class="sep"></div>' +
      `<button data-act="clicklvl" title="Уровни правой кнопкой мыши — вкл/выкл\nКогда включено: правый клик по графику ставит уровень, правый клик по рисунку удаляет его">${ICON.clicklvl}</button>` +
      `<button data-act="bell" title="Алерт на уровень · клавиша B\nВыделите уровень кликом и нажмите — когда цена до него дойдёт, придёт уведомление (один раз). Уровень с алертом помечен колокольчиком. Куда присылать — в ⚙ Настройках">${ICON.bell}</button>` +
      `<button data-act="magnet" title="Магнит — вкл/выкл\nТочки рисунков прилипают к ценам свечи: открытие, максимум, минимум, закрытие">${ICON.magnet}</button>` +
      `<button data-act="hide" title="Скрыть / показать рисунки\nВременно спрятать все рисунки этой монеты, не удаляя их">${ICON.eye}</button>` +
      `<button data-act="clear" title="Удалить все рисунки\nСтирает все линии, уровни и позиции этой монеты (с подтверждением). Один рисунок: выделить и Del, или правый клик">${ICON.trash}</button>` +
      '<div class="sep"></div>' +
      COLORS.map((c) => `<button class="swatch" data-color="${c}" style="--c:${c}" title="Цвет рисунка\nПерекрашивает выделенный рисунок (выделить — клик по нему) и задаёт цвет следующих"></button>`).join('');

    bar.onclick = (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      b.blur();
      if (b.dataset.tool) {
        ruler = null;
        pending = null;
        setTool(b.dataset.tool === tool ? 'cursor' : b.dataset.tool);
        return;
      }
      if (b.dataset.color) {
        color = b.dataset.color;
        const d = list.find((x) => x.id === selectedId);
        if (d) { d.color = color; save(); }
        else if (typeof toast === 'function') toast('Этим цветом будут следующие рисунки. Чтобы перекрасить рисунок — выделите его кликом');
      }
      switch (b.dataset.act) {
        case 'clicklvl': clickLevel = !clickLevel; localStorage.setItem('drawClickLevel', clickLevel ? '1' : '0'); break;
        case 'magnet': magnet = !magnet; localStorage.setItem('drawMagnet', magnet ? '1' : '0'); break;
        case 'hide': hidden = !hidden; break;
        case 'bell': toggleAlert(); return;
        case 'clear':
          if (list.length && confirm(`Удалить все рисунки для ${api.symbol()}?`)) { list = []; selectedId = null; save(); }
          break;
      }
      renderBar();
      bump();
    };
    renderBar();
  }

  /* ---------- публичный интерфейс ---------- */
  return {
    init(opts) {
      api = opts;
      svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('class', 'draw-layer');
      api.wrap.appendChild(svg);
      bar = opts.toolbar;
      buildBar();
      api.wrap.addEventListener('pointerdown', onPointerDown, true);
      api.wrap.addEventListener('mousedown', onDown, true);
      api.wrap.addEventListener('auxclick', (e) => { if (e.button === 1) e.preventDefault(); });
      // правый клик: по рисунку — удалить его, по пустому месту — поставить уровень
      api.wrap.addEventListener('contextmenu', (e) => {
        const f = frame();
        if (!f) return;
        const p = local(e);
        if (p.x > f.w || p.y > f.h) return;
        e.preventDefault();
        const h = hitTest(f, p);
        if (h) {
          list = list.filter((d) => d.id !== h.id);
          if (selectedId === h.id) selectedId = null;
          hover = null;
          save();
        } else if (clickLevel) {
          add({ type: 'hline', color, points: [fromXY(f, p.x, p.y)] }); // остаётся выделенным — можно сразу перекрасить
        }
        bump();
        updateCursor();
      });
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    },

    setSymbol(sym) {
      list = store[sym] || [];
      selectedId = null;
      hover = null;
      pending = null;
      ruler = null;
      drag = null;
      bump();
    },

    setActive(on) {
      if (on === active) return;
      active = on;
      if (on) requestAnimationFrame(loop);
    },

    /** Горизонтальные уровни монеты — для отображения на мини-графиках. */
    /** Фигуры детектора сетапов (коробки дней, сессии, сделки). */
    setOverlay(items) { overlay = items || []; bump(); },

    /** Перерисовать (например, после смены настроек калькулятора). */
    refresh() { bump(); },

    levels(sym) {
      return (store[sym] || []).filter(isLevel).map((d) => ({ price: d.points[0].p, color: d.color, alert: !!d.alert }));
    },

    /** Все уровни с алертом по всем монетам. */
    alertLevels() {
      const out = [];
      for (const [sym, arr] of Object.entries(store)) {
        for (const d of arr) if (d.alert && isLevel(d)) out.push({ sym, id: d.id, price: d.points[0].p });
      }
      return out;
    },

    /** Алерт сработал — снять колокольчик (уровень остаётся). */
    disarm(sym, id) {
      const d = (store[sym] || []).find((x) => x.id === id);
      if (!d || !d.alert) return;
      d.alert = false;
      localStorage.setItem('drawings', JSON.stringify(store));
      if (bar) renderBar();
      bump();
    },

    /** Возвращает true, если клавиша обработана инструментами. */
    handleKey(e) {
      if (e.key === 'Escape') {
        if (ruler || pending) { ruler = null; pending = null; }
        else if (tool !== 'cursor') setTool('cursor');
        else if (selectedId) selectedId = null;
        else return false;
        updateCursor();
        bump();
        return true;
      }
      if (/^[bBиИ]$/.test(e.key) && !e.ctrlKey && !e.altKey && !e.metaKey) {
        toggleAlert();
        return true;
      }
      if ((e.key === 'Delete' || e.key === 'Backspace') && selectedId) {
        list = list.filter((d) => d.id !== selectedId);
        selectedId = null;
        hover = null;
        save();
        bump();
        return true;
      }
      return false;
    },
  };
})();
