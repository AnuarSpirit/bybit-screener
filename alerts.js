'use strict';

/* =========================================================================
 * Алерты: скринер сам сообщает о событиях — звуком, уведомлением на экране
 * и в Telegram (личный чат с ботом или группа).
 *
 * События:
 *   • level — цена дошла до уровня с колокольчиком (срабатывает один раз);
 *   • dens  — цена подошла к плотности; плотность съели или сняли;
 *   • spike — всплеск из ленты всплесков;
 *   • setup — новый сигнал сетапа «вынос + V-разворот» (проверка раз в 5 минут
 *             по закрытым 5-минутным свечам).
 *
 * Работает, пока вкладка скринера открыта (может быть в фоне). Telegram
 * вызывается прямо из браузера: токен бота хранится только в этом браузере
 * и уходит только на api.telegram.org.
 * ========================================================================= */

const Alerts = (() => {
  const TYPES = {
    level: { icon: '📏', name: 'Уровень' },
    dens: { icon: '🧱', name: 'Плотность' },
    spike: { icon: '⚡', name: 'Всплеск' },
    setup: { icon: '🎯', name: 'Сетап' },
  };
  const LOG_MAX = 200;
  const DENS_COOLDOWN = 15 * 60e3;  // одна и та же плотность — не чаще раза в 15 минут
  const SETUP_FRESH = 12 * 60e3;    // сигнал сетапа считается свежим 12 минут после закрытия свечи
  const M5 = 3e5;

  const cfg = () => settings.alerts;
  const load = (key, def) => { try { return JSON.parse(localStorage.getItem(key)) ?? def; } catch { return def; } };
  const log = load('alertsLog', []);
  const seen = load('alertsSeen', {}); // ключ события -> время; чтобы не повторять после перезагрузки
  const listeners = [];
  let unread = 0;
  let persistTimer = null;

  function persist() {
    clearTimeout(persistTimer);
    persistTimer = setTimeout(() => {
      const old = Date.now() - 2 * 864e5;
      for (const k of Object.keys(seen)) if (seen[k] < old) delete seen[k];
      localStorage.setItem('alertsLog', JSON.stringify(log));
      localStorage.setItem('alertsSeen', JSON.stringify(seen));
    }, 500);
  }

  /** true, если такое событие уже было недавно; иначе запоминает его. */
  function wasSeen(key, cooldown) {
    const now = Date.now();
    if (seen[key] && now - seen[key] < cooldown) return true;
    seen[key] = now;
    persist();
    return false;
  }

  const changed = () => { for (const fn of listeners) fn(); };
  const pct = (v) => `${v > 0 ? '+' : ''}${v.toFixed(2)}%`;
  const hhmm = (ms) => new Date(ms).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const escH = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const sideName = (s) => (s === 'b' ? 'на покупку' : 'на продажу');

  function inScope(type, sym) {
    const s = cfg().types[type].scope;
    if (s === 'marked') return settings.marks[sym] !== undefined;
    return inMarket(sym);
  }

  /* ---------- отправка события во все включённые каналы ---------- */
  function fire(type, sym, text, detail = '') {
    const a = cfg();
    const t = a.types[type];
    if (!a.on || !t.on) return false;
    const item = { ts: Date.now(), type, sym, text, detail };
    log.unshift(item);
    if (log.length > LOG_MAX) log.length = LOG_MAX;
    unread++;
    persist();
    changed();
    if (t.snd) beep(type);
    if (t.pop) popup(item);
    if (t.tg) Tg.send(item);
    if (document.visibilityState === 'visible') toast(`${TYPES[type].icon} ${short(sym)}: ${text}`);
    return true;
  }

  /* ---------- звук ---------- */
  let ac = null;
  function unlockAudio() {
    try {
      ac ??= new AudioContext();
      if (ac.state === 'suspended') ac.resume();
    } catch { /* нет звука — не страшно */ }
  }
  document.addEventListener('pointerdown', unlockAudio, true);
  document.addEventListener('keydown', unlockAudio, true);

  const TONES = { level: [880, 1175], dens: [660, 880], spike: [988], setup: [659, 880, 1319] };
  function beep(type) {
    if (!ac) return; // браузер не даёт играть звук, пока на странице не было ни одного клика
    let t0 = ac.currentTime + 0.01;
    for (const f of TONES[type]) {
      const o = ac.createOscillator();
      const g = ac.createGain();
      o.type = 'sine';
      o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(0.25, t0 + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.16);
      o.connect(g).connect(ac.destination);
      o.start(t0);
      o.stop(t0 + 0.18);
      t0 += 0.14;
    }
  }

  /* ---------- уведомление на экране (системное) ---------- */
  const popState = () => (!('Notification' in window) ? 'none' : Notification.permission);
  function popup(item) {
    if (popState() !== 'granted') return;
    try {
      const n = new Notification(`${TYPES[item.type].icon} ${item.sym} · ${TYPES[item.type].name}`, {
        body: item.text + (item.detail ? `\n${item.detail}` : ''),
        tag: `${item.type}|${item.sym}`,
        icon: 'icon.svg',
      });
      n.onclick = () => { window.focus(); openBig(item.sym); n.close(); };
    } catch (e) { console.warn('уведомление', e); }
  }

  /* ---------- Telegram ---------- */
  const Tg = (() => {
    const q = [];
    let busy = false;
    let lastError = '';
    let lastOk = 0;
    const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

    async function call(method, params = {}, token = cfg().tg.token) {
      // form-urlencoded — «простой» запрос: браузер шлёт его без предварительной проверки CORS
      const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, { method: 'POST', body: new URLSearchParams(params) });
      return r.json();
    }

    function explain(r) {
      const d = r.description || '';
      if (r.error_code === 401 || r.error_code === 404) return 'неверный токен — скопируйте его из @BotFather целиком';
      if (/chat not found/i.test(d)) return 'чат не найден — напишите боту /start или добавьте его в группу, затем «Найти чат»';
      if (/blocked/i.test(d)) return 'бот заблокирован в этом чате — разблокируйте его';
      if (/kicked|not a member/i.test(d)) return 'бота удалили из группы — добавьте его снова';
      return d || `ошибка ${r.error_code}`;
    }

    const ready = () => !!(cfg().tg.token && cfg().tg.chat);

    function format(item) {
      return `${TYPES[item.type].icon} <b>${esc(item.sym)}</b> — ${esc(item.text)}` +
        (item.detail ? `\n${esc(item.detail)}` : '') +
        `\n<i>${hhmm(item.ts)}</i> · <a href="https://www.bybit.com/trade/usdt/${item.sym}">Bybit</a>`;
    }

    function send(item) {
      if (!ready()) return;
      q.push(format(item));
      if (q.length > 50) q.splice(0, q.length - 50);
      pump();
    }

    async function pump() {
      if (busy) return;
      busy = true;
      while (q.length && ready()) {
        // если событий много — склеиваем их в одно сообщение (лимит Telegram — 4096 символов)
        const batch = [];
        let len = 0;
        while (q.length && batch.length < 10 && len + q[0].length < 3800) { len += q[0].length + 2; batch.push(q.shift()); }
        let wait = String(cfg().tg.chat).startsWith('-') ? 3100 : 1100; // в группу — не чаще 20 в минуту
        try {
          const r = await call('sendMessage', {
            chat_id: cfg().tg.chat, text: batch.join('\n\n'), parse_mode: 'HTML',
            link_preview_options: JSON.stringify({ is_disabled: true }),
          });
          if (r.ok) { lastOk = Date.now(); lastError = ''; }
          else if (r.error_code === 429) { q.unshift(...batch); wait = ((r.parameters?.retry_after || 5) + 1) * 1000; }
          else lastError = explain(r);
        } catch {
          q.unshift(...batch); // нет интернета — повторим позже
          lastError = 'нет связи с Telegram, повторю через 15 с';
          wait = 15e3;
        }
        changed();
        await new Promise((res) => setTimeout(res, wait));
      }
      busy = false;
    }

    /** Найти чаты, где бот получал сообщения или куда его добавили (за последние 24 часа). */
    async function findChats(token) {
      const me = await call('getMe', {}, token);
      if (!me.ok) throw new Error(explain(me));
      const up = await call('getUpdates', { limit: 100, timeout: 0 }, token);
      if (!up.ok) throw new Error(up.error_code === 409 ? 'у бота настроен вебхук — используйте отдельного бота для скринера' : explain(up));
      const chats = new Map();
      for (const u of up.result) {
        const c = (u.message || u.edited_message || u.channel_post || u.my_chat_member || u.chat_member)?.chat;
        if (!c) continue;
        const name = c.title || [c.first_name, c.last_name].filter(Boolean).join(' ') || c.username || String(c.id);
        chats.set(String(c.id), { id: String(c.id), name, kind: c.type === 'private' ? 'личный' : c.type === 'channel' ? 'канал' : 'группа' });
      }
      return { bot: me.result.username, chats: [...chats.values()] };
    }

    async function test() {
      const r = await call('sendMessage', {
        chat_id: cfg().tg.chat, parse_mode: 'HTML',
        text: '✅ <b>Скринер подключён.</b>\nСюда будут приходить алерты: уровни, плотности, всплески и сетапы — какие включены в настройках.',
      });
      if (!r.ok) { lastError = explain(r); throw new Error(lastError); }
      lastOk = Date.now();
      lastError = '';
    }

    return { send, findChats, test, ready, status: () => ({ lastError, lastOk, queued: q.length }) };
  })();

  /* ---------- уровни с колокольчиком ---------- */
  let levelIdx = new Map(); // sym -> [{ id, price }]
  const lastPx = new Map();  // sym -> { price, ms, high, low } — последняя минутная свеча

  function rebuildLevels() {
    levelIdx = new Map();
    for (const l of Draw.alertLevels()) {
      if (!levelIdx.has(l.sym)) levelIdx.set(l.sym, []);
      levelIdx.get(l.sym).push(l);
    }
  }

  function onTick(sym, bar) {
    const prev = lastPx.get(sym);
    lastPx.set(sym, { price: bar.close, ms: bar.ms, high: bar.high, low: bar.low });
    const lv = levelIdx.get(sym);
    const a = cfg();
    if (!lv || !prev || !a.on || !a.types.level.on) return;
    // диапазон, который цена прошла с прошлого обновления (с учётом новых теней свечи)
    let lo = Math.min(prev.price, bar.close);
    let hi = Math.max(prev.price, bar.close);
    if (bar.ms !== prev.ms) { lo = Math.min(lo, bar.low); hi = Math.max(hi, bar.high); }
    else {
      if (bar.high > prev.high) hi = Math.max(hi, bar.high);
      if (bar.low < prev.low) lo = Math.min(lo, bar.low);
    }
    let hit = false;
    for (const l of lv) {
      if (l.price < lo || l.price > hi) continue;
      hit = true;
      Draw.disarm(sym, l.id);
      fire('level', sym, `цена дошла до уровня ${fmtPrice(sym, l.price)} ${prev.price < l.price ? 'снизу ↑' : 'сверху ↓'}`,
        `Сейчас ${fmtPrice(sym, bar.close)}. Алерт снят — чтобы следить снова, выделите уровень и нажмите B`);
    }
    if (hit) rebuildLevels();
  }

  /* ---------- плотности ---------- */
  const densSt = new Map(); // `${sym}|${side}|${p}` -> { armed }

  function onDens() {
    const a = cfg();
    const t = a.types.dens;
    if (!a.on || !t.on) return;
    const live = new Set();
    for (const sym of Dens.symbols()) {
      if (!inScope('dens', sym)) continue;
      for (const d of Dens.get(sym) || []) {
        const key = `${sym}|${d.side}|${d.p}`;
        live.add(key);
        let st = densSt.get(key);
        if (!st) densSt.set(key, (st = { armed: true }));
        if (d.dist > t.near * 2) st.armed = true; // ушла далеко — при следующем подходе сообщим снова
        if (!st.armed || d.dist > t.near || d.age < t.minAge * 60e3) continue;
        st.armed = false;
        if (wasSeen(`dens|${key}`, DENS_COOLDOWN)) continue;
        fire('dens', sym, `цена в ${d.dist.toFixed(2)}% от плотности ${sideName(d.side)} $${fmtCompact(d.usd)} на ${fmtPrice(sym, d.p)}`,
          `Плотность стоит ${fmtAge(d.age)}`);
      }
    }
    for (const k of densSt.keys()) if (!live.has(k)) densSt.delete(k);
  }

  function onDensGone(ev) {
    const a = cfg();
    const t = a.types.dens;
    if (!a.on || !t.on || !t.gone || !inScope('dens', ev.sym)) return;
    if (ev.lastDist > t.near || ev.age < t.minAge * 60e3) return; // только те, к которым цена уже подошла
    if (wasSeen(`densgone|${ev.sym}|${ev.side}|${ev.p}`, DENS_COOLDOWN)) return;
    const what = `плотность ${sideName(ev.side)} $${fmtCompact(ev.usd)} на ${fmtPrice(ev.sym, ev.p)}`;
    const text = ev.eaten
      ? `${what} съели — ${ev.side === 'b' ? 'пробой вниз ↓' : 'пробой вверх ↑'}`
      : `${what} сняли (заявку убрали, цена до неё не дошла)`;
    fire('dens', ev.sym, text, `Стояла ${fmtAge(ev.age)}`);
  }

  /* ---------- всплески ---------- */
  function onSpike(e) {
    if (!inScope('spike', e.sym)) return;
    fire('spike', e.sym, `${e.ch5 >= 0 ? 'рост' : 'падение'} ${pct(e.ch5)} за 5 мин` +
      (Number.isFinite(e.volx) ? `, объём ×${e.volx.toFixed(1)} к среднему` : ''));
  }

  /* ---------- сетапы: проверка раз в 5 минут ---------- */
  let scan = { at: 0, n: 0, err: 0, busy: false };

  function setupSymbols() {
    const t = cfg().types.setup;
    const set = new Set(Object.keys(settings.marks).filter((s) => state.instruments.has(s) && inMarket(s)));
    if (t.scope === 'top') {
      [...state.tickers.values()].filter((r) => inMarket(r.symbol))
        .sort((x, y) => y.turnover - x.turnover).slice(0, t.top).forEach((r) => set.add(r.symbol));
    }
    return [...set];
  }

  async function scanSetups() {
    const a = cfg();
    const t = a.types.setup;
    if (!a.on || !t.on || scan.busy) return;
    scan.busy = true;
    changed();
    const syms = setupSymbols();
    const now = Date.now();
    let err = 0;
    await pool(syms, 3, async (sym) => {
      try {
        const { daily, m5 } = await Setups.loadData(sym, 1);
        for (const s of Setups.detect(daily, m5).signals) {
          if (s.entryMs < now - SETUP_FRESH) continue; // старые сигналы (вчера, утром) не шлём
          if (wasSeen(`setup|${sym}|${s.confirmMs}|${s.dir}`, 2 * 864e5)) continue;
          const long = s.dir === 'long';
          const pos = calcPosition(sym, s.dir, s.entry, s.tp, s.sl);
          fire('setup', sym,
            `${long ? 'ЛОНГ ↑' : 'ШОРТ ↓'}: вынос вчерашнего ${long ? 'минимума' : 'максимума'} ${fmtPrice(sym, long ? s.prevLow : s.prevHigh)} и V-разворот`,
            `Вход ≈${fmtPrice(sym, s.entry)} · стоп ${fmtPrice(sym, s.sl)} · цель ${fmtPrice(sym, s.tp)} (${settings.setup.rr}R)` +
            (pos ? ` · объём ${pos.qtyStr} ${pos.coin}, риск $${pos.loss.toFixed(2)}` : ''));
        }
      } catch (e) {
        err++;
        console.warn('сетапы', sym, e);
      }
    });
    scan = { at: Date.now(), n: syms.length, err, busy: false };
    changed();
  }

  function scheduleScan() {
    // через 20 секунд после закрытия каждой 5-минутной свечи
    let next = Math.floor(Date.now() / M5) * M5 + 20e3;
    if (next <= Date.now() + 1000) next += M5;
    setTimeout(async () => {
      await scanSetups().catch((e) => console.warn('сетапы', e));
      scheduleScan();
    }, next - Date.now());
  }

  /* ---------- вкладка «Алерты» ---------- */
  function statusLine() {
    const a = cfg();
    if (!a.on) return '<b class="down">Уведомления выключены</b> — кнопка 🔕 вверху';
    const tg = Tg.status();
    const parts = [];
    const pop = popState();
    parts.push(`экран: ${pop === 'granted' ? '<span class="up">разрешён</span>' : pop === 'denied' ? '<span class="down">запрещён в браузере</span>' : '<button class="lnk" data-open-settings="alerts">не разрешён — настроить</button>'}`);
    parts.push(`Telegram: ${!Tg.ready() ? '<button class="lnk" data-open-settings="tg">не подключён — подключить</button>' : tg.lastError ? `<button class="lnk down" data-open-settings="tg">${escH(tg.lastError)}</button>` : `<span class="up">${escH(cfg().tg.chatName || 'подключён')}</span>`}`);
    let n = 0;
    for (const l of levelIdx.values()) n += l.length;
    parts.push(`уровней с 🔔: ${n}`);
    if (a.types.setup.on) parts.push(scan.busy ? 'сетапы: проверка…' : scan.at ? `сетапы: ${scan.n} монет в ${hhmm(scan.at)}${scan.err ? `, ошибок ${scan.err}` : ''}` : 'сетапы: первая проверка скоро');
    return parts.join(' · ');
  }

  function render(el) {
    const head = `<div class="al-status">${statusLine()}</div>`;
    if (!log.length) {
      el.innerHTML = head + '<div class="feed-empty">Пока алертов не было. Поставьте уровень (правый клик по графику) — на нём будет колокольчик 🔔, и когда цена до него дойдёт, придёт уведомление. Что ещё присылать и куда — в ⚙ Настройках.</div>';
      return;
    }
    el.innerHTML = head + log.slice(0, 150).map((it, i) => `
      <div class="al${i < unread ? ' new' : ''}" data-s="${it.sym}">
        <span class="muted">${hhmm(it.ts)}</span>
        <b>${TYPES[it.type].icon} ${markDot(it.sym)}${short(it.sym)}</b>
        <span>${it.text}${it.detail ? `<br><span class="muted">${it.detail}</span>` : ''}</span>
      </div>`).join('');
  }

  /* ---------- окно настроек ---------- */
  // Одни и те же настройки событий видны в двух местах: карточки во вкладке «Уведомления»
  // и список «Что присылать в Telegram». Элементы помечены data-type (событие) и data-k (поле);
  // data-k="tgx" — галочка списка Telegram: включено = событие включено и идёт в Telegram.
  const typeBoxes = () => document.querySelectorAll('#settings [data-type]');

  /** Подсказка в списке Telegram: по каким монетам придут сообщения. */
  function tgHint(type) {
    const t = cfg().types[type];
    if (type === 'setup') return t.scope === 'marked' ? '· только отмеченные монеты' : `· ${t.top} самых ликвидных + отмеченные`;
    return t.scope === 'marked' ? '· только отмеченные монеты' : '· все монеты — сообщений будет много';
  }

  /** Разложить настройки по элементам окна (вызывается и после каждого изменения — чтобы обе вкладки совпадали). */
  function syncTypes() {
    const a = cfg();
    typeBoxes().forEach((box) => {
      const t = a.types[box.dataset.type];
      box.querySelectorAll('[data-k]').forEach((el) => {
        const k = el.dataset.k;
        if (k === 'tgx') el.checked = !!(t.on && t.tg);
        else if (el.type === 'checkbox') el.checked = !!t[k];
        else el.value = t[k];
      });
      if (box.classList.contains('al-card')) box.classList.toggle('off', !t.on);
    });
    document.querySelectorAll('#settings [data-hint]').forEach((el) => { el.textContent = tgHint(el.dataset.hint); });
    document.querySelectorAll('#settings .al-off').forEach((el) => { el.hidden = a.on; });
    // Telegram выбран хоть для одного события, а бот не подключён — подсказать, где подключить
    const wantTg = Object.values(a.types).some((t) => t.on && t.tg);
    $('tgMissing').hidden = Tg.ready() || !wantTg;
    document.querySelectorAll('#settings .pill input[data-k="tg"]').forEach((el) => {
      el.parentElement.classList.toggle('nc', !Tg.ready());
    });
  }

  function fillSettings() {
    const a = cfg();
    syncTypes();
    $('tgToken').value = a.tg.token;
    const sel = $('tgChat');
    sel.innerHTML = a.tg.chat ? `<option value="${escH(a.tg.chat)}" data-name="${escH(a.tg.chatName)}">${escH(a.tg.chatName || a.tg.chat)}</option>` : '<option value="">— нажмите «Найти чат» —</option>';
    $('tgHow').open = !Tg.ready(); // пока бот не подключён — инструкция раскрыта
    updatePopState();
    updateTgStatus();
  }

  /** Крупная строка состояния вверху вкладки «Telegram» и точка на самой вкладке. */
  function updateTgState() {
    const a = cfg();
    const st = Tg.status();
    let cls;
    let html;
    if (!a.tg.token) { cls = 'none'; html = '<b>Telegram не подключён.</b> Создайте бота и вставьте токен — шаги ниже.'; }
    else if (!a.tg.chat) { cls = 'none'; html = '<b>Почти готово:</b> токен есть, осталось нажать «Найти чат» и выбрать чат.'; }
    else if (st.lastError) { cls = 'bad'; html = `<b>Ошибка:</b> ${escH(st.lastError)}`; }
    else {
      cls = 'ok';
      html = `<b>Подключено</b> — сообщения приходят в чат «${escH(a.tg.chatName || a.tg.chat)}»` +
        (st.lastOk ? `, последнее отправлено в ${hhmm(st.lastOk)}.` : '. Проверить — кнопка «Тест» ниже.');
    }
    $('tgState').className = `tg-state ${cls}`;
    $('tgState').innerHTML = html;
    $('tgTabDot').className = `stab-dot ${cls}`;
    $('tgTabDot').title = cls === 'ok' ? 'Подключено' : cls === 'bad' ? 'Ошибка' : 'Не подключено';
  }

  function updatePopState() {
    const s = popState();
    $('aPopState').innerHTML = s === 'granted' ? '<span class="up">разрешены</span>'
      : s === 'denied' ? '<span class="down">запрещены в браузере</span> — разрешите в настройках сайта (значок слева от адреса)'
      : s === 'none' ? 'браузер не поддерживает' : 'не разрешены';
    $('aPopAsk').hidden = s !== 'default';
  }

  /** Строка под кнопками «Найти чат» / «Тест»: ответ на последнее действие. Заодно обновляет состояние вверху. */
  function updateTgStatus(msg, bad) {
    $('tgStatus').innerHTML = msg ? `<span class="${bad ? 'down' : 'up'}">${escH(msg)}</span>` : '';
    updateTgState();
    syncTypes();
  }

  function bindSettings() {
    typeBoxes().forEach((box) => {
      box.querySelectorAll('[data-k]').forEach((el) => {
        el.onchange = () => {
          const type = box.dataset.type;
          const t = cfg().types[type];
          const k = el.dataset.k;
          if (k === 'tgx') {
            t.tg = el.checked;
            if (el.checked) t.on = true; // попросили присылать в Telegram — значит, событие нужно
          } else {
            t[k] = el.type === 'checkbox' ? el.checked : el.tagName === 'SELECT' ? el.value : Math.max(0, +el.value || 0);
          }
          saveSettings();
          if (k === 'pop' && el.checked && popState() === 'default') Notification.requestPermission().then(updatePopState);
          if (type === 'dens' && k === 'scope') densSt.clear();
          syncTypes();
          changed();
        };
      });
    });
    document.querySelectorAll('#settings [data-al-enable]').forEach((b) => {
      b.onclick = () => { cfg().on = true; saveSettings(); syncTypes(); changed(); };
    });
    $('aPopAsk').onclick = () => Notification.requestPermission().then(() => { updatePopState(); changed(); });
    $('aTestLocal').onclick = () => {
      unlockAudio();
      beep('setup');
      popup({ type: 'level', sym: 'BTCUSDT', text: 'тест уведомления — так будут выглядеть алерты', detail: '' });
      if (popState() !== 'granted') toast('Звук — есть. Уведомления на экране не разрешены: нажмите «Разрешить»');
    };
    $('tgToken').onchange = (e) => {
      const v = e.target.value.trim();
      if (v === cfg().tg.token) return;
      cfg().tg.token = v;
      cfg().tg.chat = '';
      cfg().tg.chatName = '';
      saveSettings();
      fillSettings();
    };
    $('tgChat').onchange = (e) => {
      cfg().tg.chat = e.target.value;
      cfg().tg.chatName = e.target.selectedOptions[0]?.dataset.name || '';
      saveSettings();
      updateTgStatus();
      changed();
    };
    $('tgFind').onclick = async () => {
      const token = $('tgToken').value.trim();
      if (!token) { updateTgStatus('Сначала вставьте токен бота', true); return; }
      if (token !== cfg().tg.token) { cfg().tg.token = token; saveSettings(); }
      updateTgStatus('Ищу…');
      try {
        const { bot, chats } = await Tg.findChats(token);
        if (!chats.length) {
          updateTgStatus(`Бот @${bot} найден, но чатов пока нет. Откройте бота в Telegram и нажмите «Start» (или напишите /start в группе с ботом), затем снова «Найти чат».`, true);
          return;
        }
        const sel = $('tgChat');
        sel.innerHTML = chats.map((c) => `<option value="${escH(c.id)}" data-name="${escH(c.name)}">${escH(c.name)} (${c.kind})</option>`).join('');
        const keep = chats.find((c) => c.id === cfg().tg.chat) || chats[0];
        sel.value = keep.id;
        cfg().tg.chat = keep.id;
        cfg().tg.chatName = keep.name;
        saveSettings();
        updateTgStatus(`Бот @${bot}: найдено чатов — ${chats.length}. Выбран «${keep.name}». Нажмите «Тест».`);
        changed();
      } catch (e) {
        updateTgStatus(e.message.startsWith('Failed') || e.name === 'TypeError' ? 'Нет связи с Telegram' : e.message, true);
      }
    };
    $('tgTest').onclick = async () => {
      if (!Tg.ready()) { updateTgStatus('Сначала токен и «Найти чат»', true); return; }
      updateTgStatus('Отправляю…');
      try {
        await Tg.test();
        updateTgStatus('Готово — проверьте Telegram');
      } catch (e) {
        updateTgStatus(e.name === 'TypeError' ? 'Нет связи с Telegram' : e.message, true);
      }
      changed();
    };
  }

  /* ---------- публичный интерфейс ---------- */
  return {
    init() {
      rebuildLevels();
      Spikes.onTick(onTick);
      Spikes.onEvent(onSpike);
      Dens.onUpdate(onDens);
      Dens.onGone(onDensGone);
      setTimeout(() => { scanSetups(); scheduleScan(); }, 15e3);
    },
    onChange(fn) { listeners.push(fn); },
    /** Уровни нарисованы/удалены/перенесены — обновить список и подписки на цены. */
    levelsChanged() {
      rebuildLevels();
      if ([...levelIdx.keys()].some((s) => !Spikes.has(s))) refreshSpikeTracking();
      changed();
    },
    levelSymbols: () => [...levelIdx.keys()],
    render,
    unread: () => unread,
    markRead() { unread = 0; },
    clear() { log.length = 0; unread = 0; persist(); changed(); },
    fillSettings,
    bindSettings,
    scanNow: scanSetups,
    fire,
  };
})();
