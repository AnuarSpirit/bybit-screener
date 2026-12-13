'use strict';

/* =========================================================================
 * Резервная копия: всё, что скринер хранит в браузере, — в файл и обратно.
 *
 * В файл попадают: настройки (вместе с цветными метками монет, алертами
 * и — по галочке — ботом Telegram), все рисунки и уровни, режимы рисования.
 * История сработавших алертов не сохраняется.
 *
 * Загрузка из файла проходит через перезагрузку страницы: данные кладутся
 * в sessionStorage, а применяются при следующем старте — этот файл
 * подключается первым, до модулей, которые читают localStorage. Иначе
 * ещё работающая страница могла бы перезаписать загруженное старыми данными.
 * ========================================================================= */

const Backup = (() => {
  const APP = 'bybit-screener';
  const KEYS = ['screener', 'drawings', 'drawMagnet', 'drawClickLevel'];
  const PENDING = 'screenerImport';    // sessionStorage: файл, который нужно применить при старте
  const DONE = 'screenerImported';     // sessionStorage: после старта показать «загружено»
  const LAST = 'screenerBackupAt';     // localStorage: когда последний раз сохраняли в файл

  const parse = (s, def) => { try { return JSON.parse(s) ?? def; } catch { return def; } };
  const noTg = () => ({ token: '', chat: '', chatName: '' });

  /* ---------- применить загруженный файл (до старта остальных модулей) ---------- */
  (function applyPending() {
    const raw = sessionStorage.getItem(PENDING);
    if (!raw) return;
    sessionStorage.removeItem(PENDING);
    const file = parse(raw, null);
    if (!file || file.app !== APP || !file.data) return;
    const data = { ...file.data };
    // в файле нет бота Telegram — оставляем тот, что уже подключён в этом браузере
    if (data.screener && !data.screener.alerts?.tg?.token) {
      const cur = parse(localStorage.getItem('screener'), {});
      if (cur.alerts?.tg?.token) {
        data.screener = { ...data.screener, alerts: { ...data.screener.alerts, tg: cur.alerts.tg } };
      }
    }
    for (const k of KEYS) {
      if (data[k] === undefined) localStorage.removeItem(k);
      else localStorage.setItem(k, JSON.stringify(data[k]));
    }
    sessionStorage.setItem(DONE, file.exported || '1');
  })();

  /* ---------- что лежит в данных ---------- */
  function summarize(data) {
    const s = data.screener || {};
    const marks = Object.keys(s.marks || {}).length;
    let shapes = 0;
    let coins = 0;
    let bells = 0;
    for (const arr of Object.values(data.drawings || {})) {
      if (!Array.isArray(arr) || !arr.length) continue;
      coins++;
      shapes += arr.length;
      bells += arr.filter((d) => d.alert).length;
    }
    const tg = s.alerts?.tg;
    return { marks, shapes, coins, bells, tg: !!tg?.token, tgChat: tg?.chatName || '' };
  }

  function current() {
    const data = {};
    for (const k of KEYS) {
      const v = localStorage.getItem(k);
      if (v !== null) data[k] = parse(v, v);
    }
    return data;
  }

  const plural = (n, one, few, many) => {
    const m10 = n % 10;
    const m100 = n % 100;
    return `${n} ${m10 === 1 && m100 !== 11 ? one : m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20) ? few : many}`;
  };

  function describe(sum) {
    const parts = [
      plural(sum.marks, 'отмеченная монета', 'отмеченные монеты', 'отмеченных монет'),
      sum.shapes ? `${plural(sum.shapes, 'рисунок', 'рисунка', 'рисунков')} на ${plural(sum.coins, 'монете', 'монетах', 'монетах')}` +
        (sum.bells ? ` (${plural(sum.bells, 'уровень', 'уровня', 'уровней')} с 🔔)` : '') : 'рисунков нет',
      sum.tg ? `бот Telegram${sum.tgChat ? ` (чат «${sum.tgChat}»)` : ''}` : 'без бота Telegram',
    ];
    return parts.join(' · ');
  }

  const fmtDate = (d) => d.toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

  /* ---------- сохранить в файл ---------- */
  function exportFile(withTg) {
    const data = current();
    if (!withTg && data.screener?.alerts) data.screener = { ...data.screener, alerts: { ...data.screener.alerts, tg: noTg() } };
    const now = new Date();
    const file = { app: APP, v: 1, exported: now.toISOString(), data };
    const pad = (n) => String(n).padStart(2, '0');
    const name = `screener-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}.json`;
    const url = URL.createObjectURL(new Blob([JSON.stringify(file, null, 1)], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10e3);
    localStorage.setItem(LAST, String(now.getTime()));
    return { name, sum: summarize(data) };
  }

  /* ---------- загрузить из файла ---------- */
  /** Проверить файл. Возвращает { ok, error | sum, text }. */
  function readFile(text) {
    const file = parse(text, null);
    if (!file || typeof file !== 'object') return { ok: false, error: 'это не файл скринера: не удалось прочитать' };
    if (file.app !== APP || !file.data || typeof file.data !== 'object') return { ok: false, error: 'это не файл скринера' };
    return { ok: true, sum: summarize(file.data), exported: file.exported ? new Date(file.exported) : null, text };
  }

  /** Применить проверенный файл: перезагрузка страницы, данные подставятся при старте. */
  function applyFile(text) {
    sessionStorage.setItem(PENDING, text);
    location.reload();
  }

  /* ---------- вкладка «Резервная копия» в настройках ---------- */
  const $b = (id) => document.getElementById(id);

  function fill() {
    $b('bkSummary').textContent = describe(summarize(current()));
    const last = +localStorage.getItem(LAST);
    $b('bkLast').textContent = last ? `последний раз сохраняли ${fmtDate(new Date(last))}` : 'ещё ни разу не сохраняли';
  }

  function status(msg, bad) {
    $b('bkStatus').innerHTML = '';
    if (!msg) return;
    const span = document.createElement('span');
    span.className = bad ? 'down' : 'up';
    span.textContent = msg;
    $b('bkStatus').append(span);
  }

  function bind() {
    $b('bkExport').onclick = () => {
      const { name, sum } = exportFile($b('bkToken').checked);
      status(`Сохранено в «${name}» (папка «Загрузки»): ${describe(sum)}`);
      fill();
    };
    $b('bkImport').onclick = () => { $b('bkFile').value = ''; $b('bkFile').click(); };
    $b('bkFile').onchange = async (e) => {
      const f = e.target.files[0];
      if (!f) return;
      const r = readFile(await f.text());
      if (!r.ok) { status(`«${f.name}»: ${r.error}`, true); return; }
      const when = r.exported ? `сохранён ${fmtDate(r.exported)}` : '';
      const keepTg = !r.sum.tg && summarize(current()).tg;
      const ask = `Загрузить «${f.name}»${when ? ` (${when})` : ''}?\n\n` +
        `В файле: ${describe(r.sum)}.\n\n` +
        'Текущие метки, рисунки и настройки в этом браузере заменятся данными из файла.' +
        (keepTg ? '\nВаш бот Telegram останется подключённым.' : '');
      if (!confirm(ask)) { status('Загрузка отменена'); return; }
      applyFile(r.text);
    };
  }

  /** После старта страницы: сообщить, что данные из файла загружены. */
  function afterStart(notify) {
    const done = sessionStorage.getItem(DONE);
    if (!done) return;
    sessionStorage.removeItem(DONE);
    notify(`💾 Данные загружены из файла: ${describe(summarize(current()))}`);
  }

  return { fill, bind, afterStart, exportFile, readFile, summarize, current };
})();
