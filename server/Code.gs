/**
 * Бот присылает файл поездки (ваучер, билет, чек) в чат Telegram тому, кто нажал «Прислать в чат».
 *
 * Это Google Apps Script, опубликованный как веб-приложение («Выполнять от моего имени», доступ «Все»).
 * Токен бота в коде не хранится: он лежит в свойствах скрипта под именем BOT_TOKEN
 * (Настройки проекта → Свойства скрипта).
 *
 * Запрос: POST, тело JSON { t: <id поездки>, f: <id файла>, initData: <Telegram.WebApp.initData> }.
 * Кому слать, берём только из initData и только после проверки подписи Telegram,
 * поэтому файл уходит тому, кто сам открыл мини-приложение, и никому другому.
 */
const DB = 'https://trip-guide-ffb87-default-rtdb.europe-west1.firebasedatabase.app';
const MAX_BYTES = 8 * 1024 * 1024;        // больше приложение и не загружает
const MAX_AGE = 30 * 24 * 3600;           // подпись Telegram старше 30 дней не принимаем
const TRIP_RE = /^[A-Za-z0-9_-]{16,64}$/;
const FILE_RE = /^[a-z0-9]{6,24}$/i;

function doPost(e) {
  if (e && e.parameter && e.parameter.hook) return hookReply(e); // сообщение боту от Telegram, см. «ответы бота» ниже
  let res;
  try {
    const req = JSON.parse(e.postData.contents);
    res = req.a === 'nget' ? notifyGet(req) : req.a === 'nset' ? notifySet(req) : req.a === 'gset' ? groupSet(req) : req.a === 'parse_receipt' ? parseReceiptApi(req) : send(req);
  } catch (err) { res = { ok: false, error: 'bad_request' }; }
  // В журнал («Выполнения» в Apps Script) пишем только итог: без имён, id и токена.
  console.log((res.ok ? 'ok' : res.error) + (res.code ? ' ' + res.code : '') + (res.log ? ' · ' + res.log : ''));
  delete res.log;
  return out(res);
}

// Проверка, что всё настроено: открыть адрес веб-приложения в браузере.
function doGet() {
  const token = getToken();
  const q = airlabsQuotaGet();
  const res = { ok: true, token: !!token, airlabs: !!getAirlabsKey(), gemini: !!getGeminiKey(), airlabsUsed: q.n, airlabsLimit: 1000, selftest: selfTest(), bot: null };
  const last = Number(PropertiesService.getScriptProperties().getProperty('tick')) || 0;
  res.tickMinAgo = last ? Math.round((Date.now() - last) / 60000) : null; // сколько минут назад сработала проверка напоминаний
  if (token) {
    try {
      const j = JSON.parse(UrlFetchApp.fetch('https://api.telegram.org/bot' + token + '/getMe', { muteHttpExceptions: true }).getContentText());
      res.bot = j.ok ? j.result.username : null;
    } catch (err) { /* адрес запроса содержит токен, поэтому текст ошибки никуда не отдаём */ }
  }
  return out(res);
}

function out(obj) { return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON); }
function getToken() { return (PropertiesService.getScriptProperties().getProperty('BOT_TOKEN') || '').trim(); }
function getAirlabsKey() { return (PropertiesService.getScriptProperties().getProperty('AIRLABS_KEY') || '').trim(); }
function getGeminiKey() { return (PropertiesService.getScriptProperties().getProperty('GEMINI_KEY') || '').trim(); }

function send(req) {
  const token = getToken();
  if (!token) return { ok: false, error: 'no_token' };
  if (!req || !TRIP_RE.test(req.t || '') || !FILE_RE.test(req.f || '')) return { ok: false, error: 'bad_request' };

  const fields = verify(req.initData, token);
  if (!fields) return { ok: false, error: 'auth' };
  if (Math.abs(Date.now() / 1000 - Number(fields.auth_date)) > MAX_AGE) return { ok: false, error: 'auth' };
  let user; try { user = JSON.parse(fields.user); } catch (err) { user = null; }
  if (!user || !user.id) return { ok: false, error: 'auth' };

  let file;
  try {
    const r = UrlFetchApp.fetch(DB + '/trips/' + req.t + '/files/' + req.f + '.json', { muteHttpExceptions: true });
    file = r.getResponseCode() === 200 ? JSON.parse(r.getContentText()) : null;
  } catch (err) { return { ok: false, error: 'db' }; }
  const m = file && typeof file.data === 'string' ? /^data:([^;,]+);base64,/.exec(file.data.slice(0, 80)) : null;
  if (!m) return { ok: false, error: 'not_found' };
  const bytes = Utilities.base64Decode(file.data.slice(m[0].length));
  if (bytes.length > MAX_BYTES) return { ok: false, error: 'too_big' };
  const pdf = m[1].indexOf('pdf') >= 0;
  const blob = Utilities.newBlob(bytes, pdf ? 'application/pdf' : 'image/jpeg', fileName(file.name, pdf));

  let code = 0, j = null;
  try {
    const r = UrlFetchApp.fetch('https://api.telegram.org/bot' + token + '/sendDocument', {
      method: 'post', payload: { chat_id: String(user.id), document: blob }, muteHttpExceptions: true });
    code = r.getResponseCode(); j = JSON.parse(r.getContentText());
  } catch (err) { return { ok: false, error: 'telegram' }; } // текст ошибки не отдаём: в нём адрес с токеном
  if (j && j.ok) return { ok: true };
  const log = j && j.description ? String(j.description).slice(0, 120) : '';
  if (code === 403) return { ok: false, error: 'write', log: log };      // бот не может написать первым
  return { ok: false, error: 'telegram', code: code, log: log };
}

// Имя файла такое же, как при скачивании в приложении.
function fileName(name, pdf) {
  const base = String(name || '').replace(/\.[a-z0-9]{2,5}$/i, '').replace(/[\\/:*?"<>|\x00-\x1f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  return (base || (pdf ? 'document' : 'photo')) + (pdf ? '.pdf' : '.jpg');
}

/**
 * Проверка подписи Telegram (https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app):
 * ключ = HMAC-SHA256("WebAppData", токен); подпись = HMAC-SHA256(ключ, строки "имя=значение" по алфавиту через \n, без hash).
 * Возвращает поля initData или null.
 */
function verify(initData, token) {
  if (typeof initData !== 'string' || !initData || initData.length > 8192) return null;
  const fields = {};
  try {
    initData.split('&').forEach(function (p) {
      const i = p.indexOf('='); if (i < 1) return;
      fields[decodeURIComponent(p.slice(0, i))] = decodeURIComponent(p.slice(i + 1).replace(/\+/g, ' '));
    });
  } catch (err) { return null; }
  const hash = fields.hash; delete fields.hash;
  if (!/^[0-9a-f]{64}$/.test(hash || '') || !fields.auth_date || !fields.user) return null;
  const dcs = Object.keys(fields).sort().map(function (k) { return k + '=' + fields[k]; }).join('\n');
  const key = Utilities.computeHmacSha256Signature(Utilities.newBlob(token).getBytes(), Utilities.newBlob('WebAppData').getBytes());
  const sig = Utilities.computeHmacSha256Signature(Utilities.newBlob(dcs).getBytes(), key);
  return hex(sig) === hash ? fields : null;
}
function hex(bytes) { return bytes.map(function (b) { return ((b + 256) % 256).toString(16).padStart(2, '0'); }).join(''); }

// Самопроверка подписи на выдуманном токене: верная строка проходит, испорченная нет.
function selfTest() {
  const token = '1234567:TEST-TOKEN-NOT-REAL';
  const good = 'auth_date=1700000000&query_id=AAHtest&signature=c2lnbmF0dXJl&user=%7B%22id%22%3A42%2C%22first_name%22%3A%22%D0%A2%D0%B5%D1%81%D1%82%20%D0%98%D0%BC%D1%8F%22%2C%22allows_write_to_pm%22%3Atrue%7D&hash=97408d71e41b309739805d01c3a7e4887de1ff86fc2b2b1948fc49ce925acffb';
  try {
    const f = verify(good, token);
    return !!f && JSON.parse(f.user).id === 42 && verify(good.replace('%3A42', '%3A43'), token) === null && verify(good, token + 'x') === null;
  } catch (err) { return false; }
}

/* ---------------- оформление бота ----------------
 * Эти функции из интернета недоступны. Их запускают вручную в редакторе Apps Script:
 * выбрать функцию в списке над кодом и нажать «Выполнить». Результат виден в «Журнале выполнения».
 */
const SITE = 'https://nikitamojet-creator.github.io/trip-2026/';
const BOT_ABOUT = 'Вся поездка компании в одном месте: маршрут, брони, план по дням и общие траты. Бесплатно.';
const BOT_DESCRIPTION = [
  'Вся поездка компании в одном месте: для поездки с друзьями или семьёй.',
  '',
  '🗺 Маршрут на карте и план по дням',
  '🎫 Билеты, жильё и ваучеры под рукой',
  '💰 Общие траты: сразу видно, кто кому должен',
  '🔔 Напомню о рейсе и заселении',
  '',
  'Создай поездку и позови друзей ссылкой: дополнять может каждый. Бесплатно и без регистрации.',
  '',
  'Чтобы начать, нажми «Запустить».',
].join('\n');

// Вызов Bot API. Текст сетевой ошибки не показываем: в нём адрес запроса с токеном.
function tg(method, payload) {
  try {
    const r = UrlFetchApp.fetch('https://api.telegram.org/bot' + getToken() + '/' + method, { method: 'post', payload: payload || {}, muteHttpExceptions: true });
    return JSON.parse(r.getContentText());
  } catch (err) { return { ok: false, description: 'запрос не выполнен' }; }
}

// Что сейчас выставлено у бота.
function botInfo() {
  ['getMe', 'getMyName', 'getMyDescription', 'getMyShortDescription', 'getMyCommands', 'getChatMenuButton'].forEach(function (m) {
    const j = tg(m); console.log(m + ': ' + JSON.stringify(j.ok ? j.result : j.description));
  });
  const w = tg('getWebhookInfo'), url = w.ok && w.result.url ? w.result.url : '';
  // сам адрес не показываем: в нём секрет
  console.log('приём сообщений: ' + (url ? url.split('/')[2] + ', в очереди ' + w.result.pending_update_count +
    (w.result.last_error_message ? ', последняя ошибка: ' + w.result.last_error_message + ' (' + new Date(w.result.last_error_date * 1000).toISOString() + ')' : ', ошибок нет') : 'выключен'));
}

// Описание и подпись в профиле. Кнопку меню «Путеводитель» не трогаем: она уже открывает приложение.
function show(name, j) { console.log(name + ': ' + (j.ok ? 'готово' : 'ошибка · ' + j.description)); }
function setupBot() {
  show('описание', tg('setMyDescription', { description: BOT_DESCRIPTION }));
  show('подпись в профиле', tg('setMyShortDescription', { short_description: BOT_ABOUT }));
}

// Аватарка: картинка лежит на сайте (bot-avatar.jpg).
function setupBotPhoto() {
  let img;
  try { img = UrlFetchApp.fetch(SITE + 'bot-avatar.jpg').getBlob().setName('avatar.jpg'); }
  catch (err) { console.log('аватарка: не удалось скачать картинку с сайта'); return; }
  const j = tg('setMyProfilePhoto', { photo: JSON.stringify({ type: 'static', photo: 'attach://file' }), file: img });
  console.log('аватарка: ' + (j.ok ? 'готово' : 'ошибка · ' + j.description));
}

/* ---------------- ответы бота ----------------
 * Бот отвечает на «Запустить» и на любое личное сообщение: присылает приветствие с кнопкой, которая открывает приложение.
 * Telegram шлёт сообщения на адрес веб-приложения с параметром hook=<секрет>. Секрет создаёт setupHook и хранит
 * в свойствах скрипта (HOOK_SECRET), поэтому подделать сообщение от Telegram нельзя.
 */
const EXEC_URL = 'https://script.google.com/macros/s/AKfycbwn8iqhT26OHLXsmSVSLkM6H6akVfBY4sGEKRRZqG2ihJRZHwIwlbdYs2DuX2hO4eufpA/exec';
// Приветствие на «Запустить»: картинка с экранами приложения, что умеет и три шага, кнопка «Создать поездку».
// Картинка лежит на сайте (bot-welcome.jpg). Если Telegram не смог её забрать, приходит тот же текст без картинки.
const HELLO_PIC = SITE + 'bot-welcome.jpg?v=1';
const HELLO = [
  'Привет! Здесь вся поездка компании в одном месте.',
  '',
  '🗺 Маршрут на карте и план по дням',
  '🎫 Билеты, жильё и ваучеры под рукой',
  '💰 Общие траты: сразу видно, кто кому должен',
  '',
  'Как начать:',
  '1. Создай поездку: название, даты, кто едет',
  '2. Добавь города, билеты и жильё',
  '3. Позови друзей ссылкой, дополнять сможет каждый',
  '',
  'Тебе уже прислали приглашение? Просто открой его.',
  'Бесплатно и без регистрации.',
].join('\n');
const HELLO_KB = [[{ text: '✈️ Создать поездку', web_app: { url: SITE + '?new' } }], [{ text: '🧭 Мои поездки', web_app: { url: SITE + '?home' } }]];
const OFFLINE_PIC = SITE + 'offline-guide.jpg?v=1';
const HELLO_TRIP = 'Привет! Тебя позвали в поездку. Нажми кнопку ниже: она откроется и останется в твоём списке поездок.';
const HELLO_ANY = 'Отвечать на сообщения я не умею, зато открываю путеводитель. Нажми кнопку ниже.';

function hookReply(e) {
  // Telegram ждёт ответ 200 без переадресации: страницу HtmlService Google отдаёт сразу, а JSON только через переадресацию.
  const done = HtmlService.createHtmlOutput('ok');
  try {
    const secret = PropertiesService.getScriptProperties().getProperty('HOOK_SECRET');
    if (!secret || e.parameter.hook !== secret) return done;
    const up = JSON.parse(e.postData.contents);
    // Telegram повторяет сообщение, если не дождался ответа: на каждое отвечаем один раз.
    const cache = CacheService.getScriptCache(), key = 'u' + up.update_id;
    if (cache.get(key)) return done;
    cache.put(key, '1', 3600);
    if (up.callback_query) { hookCallback(up.callback_query); return done; }
    const m = up.message;
    if (!m || !m.chat) return done;
    if (m.chat.type === 'group' || m.chat.type === 'supergroup') { hookGroup(m); return done; }
    if (m.chat.type !== 'private') return done;
    const chat = String(m.chat.id);
    const tgFile = extractTgFile(m);
    if (tgFile) {
      const uTrip = findUserTrip(chat);
      if (!uTrip) {
        tg('sendMessage', { chat_id: chat, reply_to_message_id: m.message_id,
          text: 'Пока не знаю, к какой поездке крепить файл. Открой поездку через бота (или включи 🔔 Напоминания в приложении), а потом снова пришли файл сюда.',
          reply_markup: JSON.stringify({ inline_keyboard: [[{ text: '🧭 Мои поездки', web_app: { url: SITE + '?home' } }]] }) });
        return done;
      }
      handleIncomingFile(m, tgFile, chat, uTrip, false);
      return done;
    }
    const txt = String(m.text || '').trim();
    const start = /^\/start(?:@\w+)?(?:\s+(\S+))?/.exec(txt);
    const trip = start && start[1] && TRIP_RE.test(start[1]) ? start[1] : '';
    if (trip) props().setProperty('u:' + chat, trip);
    const uid = m.from ? String(m.from.id) : chat;
    const cashKey = 'cashwait:' + chat + ':' + uid;
    if (txt === '💵 Чек (наличка)' || /^\/(?:cash|cash_receipt)(?:@\w+)?$/i.test(txt)) {
      const uTrip = findUserTrip(chat);
      if (!uTrip) { tg('sendMessage', { chat_id: chat, text: 'Сначала открой поездку в мини-приложении, чтобы я знал, куда добавлять чеки.' }); return done; }
      askCashInput(chat, uTrip, m, false); return done;
    }
    if (txt === '📥 Неразобранное' || /^\/inbox(?:@\w+)?$/i.test(txt)) {
      const uTrip = findUserTrip(chat);
      if (!uTrip) { tg('sendMessage', { chat_id: chat, text: 'Сначала открой поездку в мини-приложении.' }); return done; }
      sendInboxList(chat, uTrip, false); return done;
    }
    const cashArg = /^\/(?:cash|cash_receipt)(?:@\w+)?\s+(.+)/i.exec(txt) || /^(?:#?чек|receipt)\s+(.+)/i.exec(txt);
    if (cashArg) {
      const uTrip = findUserTrip(chat);
      if (uTrip) { handleCashText(m, cashArg[1], chat, uTrip, false); return done; }
    }
    if (txt && txt.charAt(0) !== '/' && cache.get(cashKey)) {
      const uTrip = cache.get(cashKey);
      cache.remove(cashKey);
      handleCashText(m, txt, chat, uTrip, false);
      return done;
    }
    const cmdM = /^\/(route|next|today|notify|debts|flights|offline|trip)(?:@\w+)?(?:\s+(\S+))?$/i.exec(txt);
    if (cmdM) { hookPrivateCmd(cmdM[1].toLowerCase(), chat, (cmdM[2] || '').toLowerCase()); return done; }
    if (start && !trip) { sendHello(chat); return done; }
    if (trip) {
      tg('sendMessage', { chat_id: chat, text: '✅ Поездка подключена! Кидай сюда фото чеков (без тегов) или жми «💵 Чек (наличка)» внизу.', reply_markup: JSON.stringify(DM_REPLY_KB) });
    }
    const text = trip ? HELLO_TRIP : HELLO_ANY;
    const button = { text: trip ? '🧭 Открыть поездку' : '🧭 Открыть путеводитель', web_app: { url: trip ? SITE + '?t=' + trip : SITE } };
    tg('sendMessage', { chat_id: chat, text: text, reply_markup: JSON.stringify({ inline_keyboard: [[button]] }) });
  } catch (err) { /* что бы ни случилось, Telegram должен получить обычный ответ, иначе он будет повторять сообщение */ }
  return done;
}

function sendHello(chat) {
  const kb = JSON.stringify({ inline_keyboard: HELLO_KB });
  const j = tg('sendPhoto', { chat_id: chat, photo: HELLO_PIC, caption: HELLO, reply_markup: kb });
  if (!j.ok) tg('sendMessage', { chat_id: chat, text: HELLO, reply_markup: kb });
}

function escH(s) { return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function pushGroupMsg(chat, trip, text, isHtml) {
  const botUrl = 'https://t.me/Ana7_Travel_bot?startapp=' + trip;
  const p = { chat_id: String(chat), text: text.slice(0, 3900),
    reply_markup: JSON.stringify({ inline_keyboard: [[{ text: '🧭 Открыть поездку', url: botUrl }]] }) };
  if (isHtml) p.parse_mode = 'HTML';
  return tg('sendMessage', p);
}
function extractTripId(s) {
  s = String(s || '').trim();
  const m = /(?:connect_|[?&](?:t|startapp)=)([A-Za-z0-9_-]{16,64})/.exec(s) || /^([A-Za-z0-9_-]{16,64})$/.exec(s);
  return m && TRIP_RE.test(m[1]) ? m[1] : '';
}
function groupDebtsText(trip) {
  const rs = UrlFetchApp.fetchAll(['meta', 'expenses'].map(function (x) { return { url: DB + '/trips/' + trip + '/' + x + '.json', muteHttpExceptions: true }; }));
  const meta = rs[0].getResponseCode() === 200 ? JSON.parse(rs[0].getContentText()) : null;
  const exps = rs[1].getResponseCode() === 200 ? (JSON.parse(rs[1].getContentText()) || {}) : {};
  if (!meta) return 'Поездка не найдена.';
  const base = (meta.money && meta.money.base) || 'RUB';
  const fams = ((meta.money && meta.money.families) || []).filter(function (f) { return f && f.id && f.members && f.members.length >= 2; });
  const walletOf = function (p) {
    for (let i = 0; i < fams.length; i++) if (fams[i].members.indexOf(p) >= 0) return String(fams[i].name || fams[i].members.join(' + ')).trim();
    return p;
  };
  const bal = {}; let total = 0;
  const add = function (k, v) { bal[k] = (bal[k] || 0) + v; };
  Object.keys(exps).forEach(function (id) {
    const e = exps[id]; if (!e || !e.payer) return;
    const amt = Number(e.amount) || 0, rate = (!e.cur || e.cur === base) ? 1 : (Number(e.rate) || 0), A = amt * rate;
    if (!(A > 0)) return;
    const wp = walletOf(e.payer);
    if (e.kind === 'tr') {
      if (e.recv) { const wr = walletOf(e.recv); if (wp !== wr) { add(wp, A); add(wr, -A); } }
      return;
    }
    const ppl = (e.ppl && e.ppl.length) ? e.ppl : (meta.people || []);
    if (!ppl.length) return;
    const sg = e.kind === 'inc' ? -1 : 1;
    add(wp, sg * A); total += sg * A;
    if (e.split && e.split !== 'eq' && e.parts) {
      const weights = ppl.map(function (p, i) {
        const v = Array.isArray(e.parts) ? e.parts[i] : e.parts[p];
        return Math.max(0, v == null ? (e.split === 'sh' ? 1 : 0) : (Number(v) || 0));
      });
      const sumW = weights.reduce(function (a, b) { return a + b; }, 0);
      ppl.forEach(function (p, i) {
        const share = sumW ? A * (weights[i] / sumW) : (A / ppl.length);
        add(walletOf(p), -sg * share);
      });
    } else {
      ppl.forEach(function (p) { add(walletOf(p), -sg * (A / ppl.length)); });
    }
  });
  const deb = [], cre = [];
  Object.keys(bal).forEach(function (p) { const v = Math.round(bal[p]); if (v < -1) deb.push([p, -v]); else if (v > 1) cre.push([p, v]); });
  const deals = [];
  while (deb.length && cre.length) {
    deb.sort(function (a, b) { return b[1] - a[1]; }); cre.sort(function (a, b) { return b[1] - a[1]; });
    const d = deb[0], c = cre[0], v = Math.min(d[1], c[1]);
    deals.push('• <b>' + escH(d[0]) + '</b> → <b>' + escH(c[0]) + '</b>: <code>' + v.toLocaleString('ru-RU') + ' ' + escH(base) + '</code>');
    d[1] -= v; c[1] -= v;
    if (d[1] <= 1) deb.shift(); if (c[1] <= 1) cre.shift();
  }
  const head = '💰 <b>' + escH(meta.title || 'Поездка') + '</b> · всего <code>' + Math.round(total).toLocaleString('ru-RU') + ' ' + escH(base) + '</code>';
  return head + '\n\n' + (deals.length ? 'Кто кому переводит:\n' + deals.join('\n') : 'Все в расчёте 🎉');
}
function upcomingEvents(d, name, z, onlyToday, limit) {
  const now = Date.now(), evs = [], seen = {};
  const todayIso = Utilities.formatDate(new Date(now), z.of('', '') || 'Europe/Moscow', 'yyyy-MM-dd');
  const mine = function (x) { return !name || !x.who || !x.who.length || x.who.indexOf(name) >= 0; };
  Object.keys(d.transport || {}).forEach(function (id) {
    const t = d.transport[id]; if (!t || !t.depart || !mine(t)) return;
    const date = String(t.depart).slice(0, 10), time = String(t.depart).length > 10 ? String(t.depart).slice(11, 16) : '';
    if (!/^\d{4}-\d\d-\d\d$/.test(date)) return;
    if (onlyToday ? date !== todayIso : date < todayIso) return;
    const tz = z.of(t.from, date), at = localToUtc(date + 'T' + (time || '23:59'), tz);
    if (!onlyToday && at < now - 1800000) return;
    const k = 't|' + date + '|' + time + '|' + norm(t.from) + '|' + norm(t.to);
    if (seen[k]) return; seen[k] = 1;
    const g = GO[t.type] || GO.other;
    const isTodo = t.status === 'todo';
    const live = liveShortTxt(t.live);
    const label = (isTodo ? '⏳ ' : g[0] + ' ') + '<b>' + escH(cityOf(t.from)) + ' → ' + escH(cityOf(t.to)) + '</b>' + (t.number ? ' <i>(' + escH(t.number) + ')</i>' : '') + (isTodo ? ' <i>(не куплен)</i>' : '') + (live ? ' · ' + escH(live) : '');
    evs.push({ day: date, time: time, at: at, rank: 1, text: '• <code>' + dayTxt(date) + (time ? ' ' + time : '') + '</code> · ' + label });
  });
  Object.keys(d.stays || {}).forEach(function (id) {
    const x = d.stays[id]; if (!x) return;
    const ci = /^\d{4}-\d\d-\d\d$/.test(String(x.checkin || '')) ? x.checkin : '';
    const co = /^\d{4}-\d\d-\d\d$/.test(String(x.checkout || '')) ? x.checkout : '';
    if (ci && (onlyToday ? ci === todayIso : ci >= todayIso)) {
      if (mine(x.who && x.who.length ? x : { who: stopWho(d, x.city, ci) })) {
        const at = localToUtc(ci + 'T14:00', z.of(x.city, ci));
        if (onlyToday || at >= now - 3600000) {
          evs.push({ day: ci, time: '', at: at, rank: 2, text: '• <code>' + dayTxt(ci) + '</code> · 🏨 Заселение: <b>' + escH(x.name || 'жильё') + '</b>' + (x.city ? ', ' + escH(x.city) : '') + (x.status === 'todo' ? ' <i>(не забронировано)</i>' : '') });
        }
      }
    }
    if (co && x.status !== 'todo' && (onlyToday ? co === todayIso : co >= todayIso)) {
      if (mine(x.who && x.who.length ? x : { who: stopWho(d, x.city, co) })) {
        const at = localToUtc(co + 'T11:00', z.of(x.city, co));
        if (onlyToday || at >= now - 3600000) {
          evs.push({ day: co, time: '', at: at, rank: 0, text: '• <code>' + dayTxt(co) + '</code> · 🧳 Выезд: <b>' + escH(x.name || 'жильё') + '</b>' + (x.city ? ', ' + escH(x.city) : '') });
        }
      }
    }
  });
  Object.keys(d.places || {}).forEach(function (id) {
    const p = d.places[id]; if (!p || p.done || !p.day || !/^\d{4}-\d\d-\d\d$/.test(String(p.day))) return;
    if (onlyToday ? p.day !== todayIso : p.day < todayIso) return;
    const who = stopWho(d, p.city, p.day);
    if (who && !mine({ who: who })) return;
    const tm = /^\d\d:\d\d$/.test(String(p.time || '')) ? String(p.time) : '';
    const at = localToUtc(p.day + 'T' + (tm || '23:59'), z.of(p.city, p.day));
    if (!onlyToday && at < now - 1800000) return;
    const ic = PCAT[p.cat] || '📍';
    evs.push({ day: p.day, time: tm, at: at, rank: 2, text: '• <code>' + dayTxt(p.day) + (tm ? ' ' + tm : '') + '</code> · ' + ic + ' <b>' + escH(p.name) + '</b>' + (p.city ? ' <i>(' + escH(p.city) + ')</i>' : '') });
  });
  Object.keys(d.plans || {}).forEach(function (id) {
    const p = d.plans[id]; if (!p || !p.day || !/^\d{4}-\d\d-\d\d$/.test(String(p.day))) return;
    if (onlyToday ? p.day !== todayIso : p.day < todayIso) return;
    const tm = /^\d\d:\d\d$/.test(String(p.time || '')) ? String(p.time) : '';
    const at = localToUtc(p.day + 'T' + (tm || '23:59'), z.of('', p.day));
    if (!onlyToday && at < now - 1800000) return;
    const ic = PKIND_IC[p.kind] || '🎯';
    const txt = p.text || p.link || '';
    if (!txt) return;
    evs.push({ day: p.day, time: tm, at: at, rank: 2, text: '• <code>' + dayTxt(p.day) + (tm ? ' ' + tm : '') + '</code> · ' + ic + ' ' + escH(String(txt).slice(0, 90)) });
  });
  evs.sort(function (a, b) { return a.day.localeCompare(b.day) || (a.time || '99:99').localeCompare(b.time || '99:99') || a.rank - b.rank; });
  let ideasCity = '', ideas = [];
  if (onlyToday) {
    const stToday = Object.keys(d.stops || {}).map(function (k) { return d.stops[k]; })
      .filter(function (s) { return s && s.city && mine(s) && s.from && s.from <= todayIso && (!s.to || todayIso <= s.to); }).pop();
    if (stToday) {
      ideasCity = stToday.city;
      ideas = Object.keys(d.places || {}).map(function (k) { return d.places[k]; })
        .filter(function (p) { return p && !p.done && !p.day && norm(p.city) === norm(ideasCity); }).slice(0, 5);
    }
  }
  return { todayIso: todayIso, items: evs.slice(0, limit || 5), ideasCity: ideasCity, ideas: ideas };
}
function plur(n, a, b, c) { const m = n % 100, k = n % 10; return m >= 11 && m <= 19 ? c : k === 1 ? a : k >= 2 && k <= 4 ? b : c; }
function routeText(d, name, showAll) {
  const mine = function (x) { return !name || !x.who || !x.who.length || x.who.indexOf(name) >= 0; };
  const allStops = Object.keys(d.stops || {}).map(function (id) { const s = d.stops[id]; return s ? Object.assign({ id: id }, s) : null; })
    .filter(function (s) { return s && s.city && mine(s); })
    .sort(function (a, b) { return String(a.from || '').localeCompare(String(b.from || '')) || String(a.to || '').localeCompare(String(b.to || '')); });
  const trs = Object.keys(d.transport || {}).map(function (id) { return d.transport[id]; })
    .filter(function (t) { return t && t.depart && mine(t); })
    .sort(function (a, b) { return String(a.depart || '').localeCompare(String(b.depart || '')); });
  const daysDiff = function (a, b) { return Math.round((localToUtc(b + 'T00:00', 'UTC') - localToUtc(a + 'T00:00', 'UTC')) / 86400000); };
  const todayIso = Utilities.formatDate(new Date(), 'Europe/Moscow', 'yyyy-MM-dd');
  const title = escH((d.meta && d.meta.title) || 'Поездка');
  if (!allStops.length) return '🗺 <b>' + title + '</b>\n\nГорода ещё не добавлены.';
  // однодневные вылазки вкладываем под их базовый город
  const mainStops = [], dayTrips = [];
  allStops.forEach(function (s) {
    const isDay = !!(s.from && s.from === s.to);
    const host = isDay ? allStops.find(function (h) { return h !== s && h.from && h.to && h.from !== h.to && h.from <= s.from && s.from <= h.to; }) : null;
    if (host) dayTrips.push({ stop: s, hostId: host.id });
    else mainStops.push(s);
  });
  const upcoming = mainStops.filter(function (s) { return (s.to || s.from || '') >= todayIso; });
  const pool = upcoming.length ? upcoming : mainStops;
  const shown = showAll ? pool : pool.slice(0, 4);
  const rest = pool.length - shown.length;
  const lines = ['🗺 <b>' + title + '</b>' + (showAll ? '' : ' · ближайшие города')];
  let hasTodo = false;
  const used = {};
  shown.forEach(function (s) {
    const isDay = !!(s.from && s.from === s.to);
    const n = s.from && s.to && s.to > s.from ? daysDiff(s.from, s.to) : 0;
    const legs = [];
    trs.forEach(function (t, ti) {
      if (used[ti]) return;
      const dt = String(t.depart).slice(0, 10);
      if (norm(t.to) === norm(s.city) && (!s.from || (dt >= dayAdd(s.from, -1) && dt <= dayAdd(s.from, 1)))) {
        used[ti] = 1; legs.push(t);
      }
    });
    const leg = legs[0];
    lines.push('');
    if (leg) {
      const dt = String(leg.depart).slice(0, 10), tm = String(leg.depart).length > 10 ? String(leg.depart).slice(11, 16) : '';
      const g = GO[leg.type] || GO.other, td = leg.status === 'todo';
      if (td) hasTodo = true;
      const ic = td ? '⏳' : g[0];
      lines.push(ic + ' <code>' + dayTxt(dt) + (tm ? ' ' + tm : '') + '</code> ' + escH(cityOf(leg.from)) + ' → <b>' + escH(s.city) + '</b>' + (leg.number ? ' <i>(' + escH(leg.number) + ')</i>' : td ? ' <i>(' + g[1] + ')</i>' : ''));
    } else {
      lines.push('📍 <code>' + dayTxt(s.from) + '</code> <b>' + escH(s.city) + '</b>');
    }
    const rng = isDay ? dayTxt(s.from) + ' · 1 день' : (dayTxt(s.from) + (s.to ? ' – ' + dayTxt(s.to) : '') + (n ? ' · ' + n + ' ' + plur(n, 'ночь', 'ночи', 'ночей') : ''));
    lines.push('   🛏 ' + rng);
    dayTrips.filter(function (dt) { return dt.hostId === s.id; }).forEach(function (dt) {
      const ds = dt.stop;
      const dLegs = trs.filter(function (t) { const d0 = String(t.depart).slice(0, 10); return d0 === ds.from && (norm(t.to) === norm(ds.city) || norm(t.from) === norm(ds.city)); });
      const anyTodo = dLegs.some(function (t) { return t.status === 'todo'; });
      if (anyTodo) hasTodo = true;
      const ic = dLegs.length ? (GO[dLegs[0].type] || GO.other)[0] : '🧭';
      lines.push('   ↳ <code>' + dayTxt(ds.from) + '</code> <b>' + escH(ds.city) + '</b> <i>(1 день' + (dLegs.length ? ' · ' + ic + ' туда и обратно' : '') + (anyTodo ? ' ⏳' : '') + ')</i>');
    });
  });
  if (showAll || rest === 0) {
    const homeLegs = trs.filter(function (t, ti) { return !used[ti] && (norm(t.to) === 'домой' || !allStops.some(function (s) { return norm(s.city) === norm(t.to); })); });
    if (homeLegs.length) {
      const seenH = {};
      lines.push('', '🏠 <b>Обратно домой</b>');
      homeLegs.forEach(function (t) {
        const dt = String(t.depart).slice(0, 10), tm = String(t.depart).length > 10 ? String(t.depart).slice(11, 16) : '';
        const k = dt + '|' + tm + '|' + norm(t.from) + '|' + norm(t.to) + '|' + (t.who || []).join(',');
        if (seenH[k]) return; seenH[k] = 1;
        const td = t.status === 'todo'; if (td) hasTodo = true;
        const who = t.who && t.who.length ? t.who.join(', ') : '';
        const meta = [who, td ? '⏳' : ''].filter(Boolean).join(' · ');
        lines.push('   • <code>' + dayTxt(dt) + (tm ? ' ' + tm : '') + '</code> ' + escH(cityOf(t.from)) + ' → ' + escH(cityOf(t.to)) + (meta ? ' <i>(' + escH(meta) + ')</i>' : ''));
      });
    }
  }
  if (rest > 0) lines.push('', '<i>… и ещё ' + rest + ' ' + plur(rest, 'город', 'города', 'городов') + ' · весь маршрут: /route all</i>');
  if (hasTodo) lines.push('<i>⏳ — билет ещё не куплен</i>');
  return lines.join('\n');
}
function notifyPreviewText(d, sub, z) {
  const list = nextList(remindersFor(d, sub, z), Date.now(), 6);
  const head = '🔔 <b>Ближайшие уведомления от бота</b> (' + escH((d.meta && d.meta.title) || 'Поездка') + ')';
  if (!list.length) return head + '\n\nЗапланированных уведомлений пока нет. Проверь настройки в приложении → 🔔 Напоминания.';
  return head + '\n\n' + list.map(function (r) { return '• <code>' + escH(r.when) + '</code> → ' + escH(r.text); }).join('\n') + '\n\n<i>Время указано местное для города события</i>';
}
function sendOffline(chat, trip, title, isGroup) {
  const webUrl = SITE + '?t=' + trip;
  const caption = [
    '📴 Как сделать путеводитель «' + (title || 'Поездка') + '» доступным без интернета:',
    '',
    '1️⃣ Нажми «🌐 Открыть в браузере» ниже (на iPhone — Safari, на Android — Chrome).',
    '2️⃣ Добавь страницу на экран «Домой»:',
    '   • iPhone: кнопка «Поделиться» ⬆️ → «На экран „Домой“» → «Добавить»',
    '   • Android: меню ⋮ → «Добавить на главный экран» → «Установить»',
    '3️⃣ Открой иконку один раз с интернетом — маршрут, билеты, жильё и расходы сохранятся в телефоне и будут открываться даже в авиарежиме ✈️',
    '',
    '🔗 Прямая ссылка: ' + webUrl
  ].join('\n');
  const openBtn = isGroup
    ? { text: '🧭 Открыть в Telegram', url: 'https://t.me/Ana7_Travel_bot?startapp=' + trip }
    : { text: '🧭 Открыть в Telegram', web_app: { url: webUrl } };
  const kb = JSON.stringify({ inline_keyboard: [[{ text: '🌐 Открыть в браузере', url: webUrl }], [openBtn]] });
  const j = tg('sendPhoto', { chat_id: String(chat), photo: OFFLINE_PIC, caption: caption, reply_markup: kb });
  if (!j.ok) tg('sendMessage', { chat_id: String(chat), text: caption, reply_markup: kb });
}
function handleCmd(cmd, chat, trip, sub, isGroup, arg) {
  const reply = function (text, day, isHtml) { return isGroup ? pushGroupMsg(chat, trip, text, isHtml) : pushMsg(chat, trip, text, day, isHtml); };
  if (cmd === 'debts') { reply(groupDebtsText(trip), '', true); return; }
  const d = tripData(trip);
  if (!d.meta) { tg('sendMessage', { chat_id: String(chat), text: 'Поездка не найдена.' }); return; }
  const title = d.meta.title || 'Поездка';
  if (cmd === 'offline') { sendOffline(chat, trip, title, isGroup); return; }
  if (cmd === 'trip' || cmd === 'pin') {
    if (isGroup) {
      const botUrl = 'https://t.me/Ana7_Travel_bot?startapp=' + trip;
      const pj = tg('sendMessage', {
        chat_id: String(chat),
        text: '🧭 <b>Поездка «' + escH(title) + '»</b>\n<i>Нажми «💵 Чек (наличка)», чтобы быстро закинуть трату в «Неразобранное», или кидай фото чека с подписью «чек».</i>',
        parse_mode: 'HTML',
        reply_markup: JSON.stringify({ inline_keyboard: [
          [{ text: '🧭 Открыть поездку', url: botUrl }],
          [{ text: '💵 Чек (наличка)', callback_data: 'ibc|ask' }, { text: '📥 Неразобранное', url: botUrl + '__ib_all' }]
        ] })
      });
      if (cmd === 'pin' && pj && pj.ok && pj.result && pj.result.message_id) tg('pinChatMessage', { chat_id: String(chat), message_id: pj.result.message_id, disable_notification: 'true' });
    } else {
      tg('sendMessage', { chat_id: String(chat), text: '🧭 Поездка «' + title + '» · кнопки для быстрых чеков закреплены внизу 👇', reply_markup: JSON.stringify(DM_REPLY_KB) });
      reply('🧭 Открыть поездку «' + title + '»');
    }
    return;
  }
  if (cmd === 'route') { reply(routeText(d, isGroup ? '' : (sub && sub.n) || '', arg === 'all' || arg === 'весь'), '', true); return; }
  const z = zones(d);
  if (cmd === 'flights') {
    const txt = flightsStatusText(trip, d, z); z.flush();
    reply(txt, '', true); return;
  }
  if (cmd === 'notify') {
    const effSub = isGroup ? { n: '', k: effKinds(sub || { k: ['go', 'stay', 'plan', 'todo'] }), l: (sub && sub.l) || ['eve', 'morn', 'h3'] } : Object.assign({}, sub, { k: effKinds(sub) });
    const txt = notifyPreviewText(d, effSub, z); z.flush();
    reply(txt, '', true); return;
  }
  if (cmd === 'next' || cmd === 'today') {
    const isToday = cmd === 'today', res = upcomingEvents(d, isGroup ? '' : (sub && sub.n) || '', z, isToday, isToday ? 12 : 6); z.flush();
    const head = isToday ? '📅 <b>Сегодня (' + dayTxt(res.todayIso) + ')</b> · ' + escH(title) : '🧭 <b>Ближайшее: ' + escH(title) + '</b>';
    let body = res.items.length ? res.items.map(function (r) { return r.text; }).join('\n')
      : (isToday ? 'На сегодня запланированных событий нет.' : 'Ближайших событий пока не найдено.');
    if (isToday && res.ideas && res.ideas.length) {
      body += '\n\n📍 <b>Куда сходить в ' + escH(res.ideasCity) + ':</b>\n' + res.ideas.map(function (p) { return '• ' + (PCAT[p.cat] || '📍') + ' ' + escH(p.name); }).join('\n');
    }
    reply(head + '\n\n' + body, res.items[0] ? res.items[0].day : (isToday ? res.todayIso : ''), true);
  }
}
function hookGroup(m) {
  const txt = String(m.text || '').trim(), chat = String(m.chat.id);
  const tgFile = extractTgFile(m);
  if (tgFile) {
    const gTrip = props().getProperty('g:' + chat);
    if (!gTrip) return;
    const cap = resolveCaption(m);
    const isReplyToBot = !!(m.reply_to_message && m.reply_to_message.from && m.reply_to_message.from.is_bot);
    const tagged = /@ana7_travel_bot/i.test(cap) || /(?:^|\s)(?:#?(?:чек|сч[её]т|receipt)|#(?:билет|бронь|док|документ|файл|ваучер|страховка|посадочный|ticket|booking))(?:\s|$|[.,!?:])/i.test(cap) || isReplyToBot;
    // В групповом чате PDF ловим автоматически; фото/скрины — по слову «чек», упоминанию бота, тегу или ответу боту.
    if (tgFile.isPdf || tagged) handleIncomingFile(m, tgFile, chat, gTrip, true);
    return;
  }
  if (!txt) return;
  const gTripNow = props().getProperty('g:' + chat);
  const uid = m.from ? String(m.from.id) : '';
  const cache = CacheService.getScriptCache();
  if (gTripNow && txt.charAt(0) !== '/') {
    const cashKey = 'cashwait:' + chat + ':' + uid;
    if (uid && cache.get(cashKey)) {
      cache.remove(cashKey);
      handleCashText(m, txt, chat, gTripNow, true);
      return;
    }
    const gCash = /^(?:#чек|@ana7_travel_bot\s+чек)\s+(.+)/i.exec(txt) || /^чек\s+(\d[\s\d.,]*.*)/i.exec(txt);
    if (gCash) { handleCashText(m, gCash[1], chat, gTripNow, true); return; }
    return;
  }
  if (txt.charAt(0) !== '/') return;
  const conn = /^\/(?:start|connect)(?:@\w+)?\s+(.+)/i.exec(txt);
  if (conn) {
    const trip = extractTripId(conn[1]);
    if (!trip) { tg('sendMessage', { chat_id: chat, text: 'Не нашёл ссылку на поездку. Открой поездку в мини-приложении → 🔔 Напоминания → «📋 /connect» и отправь команду сюда.' }); return; }
    const d = tripData(trip);
    if (!d.meta) { tg('sendMessage', { chat_id: chat, text: 'Поездка не найдена.' }); return; }
    const st = subsLoad(trip);
    st.g = { id: chat, title: String(m.chat.title || 'Чат поездки').slice(0, 60), k: ['go', 'stay', 'plan', 'todo', 'edit', 'inbox'], l: ['eve', 'morn', 'h3'], ib: { d: 1, t: ['21:00'] }, v: 3 };
    if (st.lg == null) st.lg = Date.now();
    st.nx = 0;
    subsSave(trip, st);
    props().setProperty('g:' + chat, trip);
    const botUrl = 'https://t.me/Ana7_Travel_bot?startapp=' + trip;
    const pj = tg('sendMessage', {
      chat_id: chat,
      text: '✅ Чат подключён к поездке «' + (d.meta.title || 'Поездка') + '»!\n\nКоманды в чате:\n• /cash — записать чек наличкой в неразобранное\n• /inbox — неразобранные чеки\n• /route — ближайшие города (/route all — весь)\n• /next — ближайшие переезды и заселения\n• /flights — статус и задержки рейсов\n• /today — что запланировано сегодня\n• /notify — какие уведомления придут следующими\n• /debts — кто кому сколько должен\n• /offline — инструкция как сделать офлайн\n• /trip — открыть поездку\n\n🧾 Фото чеков кидай с подписью «чек» (или просто в личку боту без тегов) — распознаю позиции для разбора в 1 тап.\n📎 PDF (билеты, ваучеры, страховки) креплю автоматически.',
      reply_markup: JSON.stringify({ inline_keyboard: [
        [{ text: '🧭 Открыть поездку', url: botUrl }],
        [{ text: '💵 Чек (наличка)', callback_data: 'ibc|ask' }, { text: '📥 Неразобранное', url: botUrl + '__ib_all' }]
      ] })
    });
    if (pj && pj.ok && pj.result && pj.result.message_id) tg('pinChatMessage', { chat_id: chat, message_id: pj.result.message_id, disable_notification: 'true' });
    return;
  }
  const trip = gTripNow;
  if (/^\/disconnect(?:@\w+)?$/i.test(txt)) {
    if (trip) { const st = subsLoad(trip); if (st.g && String(st.g.id) === chat) { delete st.g; subsSave(trip, st); } props().deleteProperty('g:' + chat); }
    tg('sendMessage', { chat_id: chat, text: 'Чат отключён от поездки.' });
    return;
  }
  const gCashCmd = /^\/(?:cash|cash_receipt)(?:@\w+)?(?:\s+(.+))?$/i.exec(txt);
  if (gCashCmd) {
    if (!trip) { tg('sendMessage', { chat_id: chat, text: 'Чат ещё не привязан к поездке. Открой поездку → 🔔 Напоминания → «📋 /connect».' }); return; }
    if (gCashCmd[1]) handleCashText(m, gCashCmd[1], chat, trip, true);
    else askCashInput(chat, trip, m, true);
    return;
  }
  if (/^\/inbox(?:@\w+)?$/i.test(txt)) {
    if (!trip) { tg('sendMessage', { chat_id: chat, text: 'Чат ещё не привязан к поездке.' }); return; }
    sendInboxList(chat, trip, true);
    return;
  }
  const cmdM = /^\/(route|next|today|notify|debts|flights|offline|trip|pin)(?:@\w+)?(?:\s+(\S+))?$/i.exec(txt);
  if (!cmdM) {
    if (/^\/connect(?:@\w+)?$/i.test(txt)) tg('sendMessage', { chat_id: chat, text: 'Открой поездку в мини-приложении → 🔔 Напоминания → «📋 /connect» и отправь полученную команду сюда.' });
    return;
  }
  if (!trip) {
    tg('sendMessage', { chat_id: chat, text: 'Чат ещё не привязан к поездке. Открой поездку в мини-приложении → 🔔 Напоминания → «📋 /connect» и отправь команду сюда.' });
    return;
  }
  const st = subsLoad(trip);
  handleCmd(cmdM[1].toLowerCase(), chat, trip, st.g, true, (cmdM[2] || '').toLowerCase());
}

function findUserTrip(chat) {
  const all = props().getProperties();
  const keys = Object.keys(all);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (key.slice(0, 2) !== 'n:') continue;
    let st; try { st = JSON.parse(all[key]); } catch (err) { continue; }
    if (st && st.u && st.u[chat]) return key.slice(2);
  }
  const saved = all['u:' + chat] || '';
  return TRIP_RE.test(saved) ? saved : '';
}
function hookPrivateCmd(cmd, chat, arg) {
  const all = props().getProperties(), found = [];
  Object.keys(all).forEach(function (key) {
    if (key.slice(0, 2) !== 'n:') return;
    let st; try { st = JSON.parse(all[key]); } catch (err) { return; }
    if (st && st.u && st.u[chat]) found.push({ trip: key.slice(2), sub: st.u[chat] });
  });
  if (!found.length) {
    const saved = all['u:' + chat] || '';
    if (TRIP_RE.test(saved)) { handleCmd(cmd, chat, saved, null, false, arg); return; }
    tg('sendMessage', { chat_id: chat, text: 'Пока не вижу твоей активной поездки. Открой поездку и включи 🔔 Напоминания в шапке — тогда все команды заработают и в личке.',
      reply_markup: JSON.stringify({ inline_keyboard: [[{ text: '🧭 Мои поездки', web_app: { url: SITE + '?home' } }]] }) });
    return;
  }
  handleCmd(cmd, chat, found[0].trip, found[0].sub, false, arg);
}

/* ---------------- приём файлов из чата и AI-распознавание ----------------
 * Принимает PDF и фото (в личке — любые; в группе — PDF автоматически, фото по @Ana7_Travel_bot или тегу #билет/#бронь).
 * Если задан GEMINI_KEY в ScriptProperties, распознаёт документ через Gemini 2.5 Flash (с thinkingBudget: 0),
 * иначе использует эвристику по имени файла, номеру рейса и PNR. При уверенности крепит к рейсу/жилью,
 * иначе кладёт в «Общие файлы» (notes). Под ответом всегда есть кнопки «В другое место» и «Убрать».
 */
const USER_ALIAS = { nikita: 'Никита', diana: 'Диана', stas: 'Стас', stanislav: 'Стас', marina: 'Марина', frolov: 'Фролов' };
function genUid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }
function fbPut(trip, path, val) {
  return UrlFetchApp.fetch(DB + '/trips/' + trip + '/' + path + '.json', { method: 'put', contentType: 'application/json', payload: JSON.stringify(val), muteHttpExceptions: true });
}
function fbPatch(trip, path, val) {
  return UrlFetchApp.fetch(DB + '/trips/' + trip + '/' + path + '.json', { method: 'patch', contentType: 'application/json', payload: JSON.stringify(val), muteHttpExceptions: true });
}
function fbDel(trip, path) {
  return UrlFetchApp.fetch(DB + '/trips/' + trip + '/' + path + '.json', { method: 'delete', muteHttpExceptions: true });
}
function fbLog(trip, by, items) {
  if (!items || !items.length) return;
  const at = Date.now(), key = 'L' + ('00000000000000' + at).slice(-14) + Math.random().toString(36).slice(2, 6);
  fbPut(trip, 'log/' + key, { at: at, by: by || 'Бот', items: items });
}
function resolveCaption(m) {
  let cap = String(m.caption || '').trim();
  const mg = m.media_group_id ? 'mg:' + m.media_group_id : '';
  if (mg) {
    const cache = CacheService.getScriptCache();
    if (cap) cache.put(mg, cap, 120);
    else cap = cache.get(mg) || '';
  }
  return cap;
}
function extractTgFile(m) {
  if (m.document) {
    const doc = m.document, mime = String(doc.mime_type || '').toLowerCase(), name = String(doc.file_name || '');
    const isPdf = mime === 'application/pdf' || /\.pdf$/i.test(name);
    const isImg = /^image\/(jpe?g|png|webp|gif)$/.test(mime) || /\.(jpe?g|png|webp)$/i.test(name);
    if (!isPdf && !isImg) return null;
    return { fileId: doc.file_id, name: name || (isPdf ? 'document.pdf' : 'image.jpg'), mime: isPdf ? 'application/pdf' : (mime || 'image/jpeg'), isPdf: isPdf, size: Number(doc.file_size || 0) };
  }
  if (Array.isArray(m.photo) && m.photo.length) {
    let pick = m.photo[m.photo.length - 1];
    for (let i = m.photo.length - 1; i >= 0; i--) { if ((m.photo[i].file_size || 0) <= 2500000) { pick = m.photo[i]; break; } }
    return { fileId: pick.file_id, name: 'photo_' + Utilities.formatDate(new Date(), 'UTC', 'MMdd_HHmm') + '.jpg', mime: 'image/jpeg', isPdf: false, size: Number(pick.file_size || 0) };
  }
  return null;
}
function senderName(from, people) {
  const ppl = Array.isArray(people) ? people : [];
  if (!from) return '';
  const cands = [from.first_name, from.last_name, from.username].filter(Boolean);
  for (let i = 0; i < cands.length; i++) {
    const l = String(cands[i]).trim().toLowerCase();
    for (let j = 0; j < ppl.length; j++) if (String(ppl[j]).toLowerCase() === l) return ppl[j];
    if (USER_ALIAS[l] && ppl.indexOf(USER_ALIAS[l]) >= 0) return USER_ALIAS[l];
  }
  return String(from.first_name || '').trim();
}
function cleanObj(o) {
  const r = {};
  Object.keys(o || {}).forEach(function (k) { if (o[k] !== undefined && o[k] !== '' && o[k] !== null) r[k] = o[k]; });
  return r;
}
function tripSummaryForAi(d) {
  const stops = Object.keys(d.stops || {}).map(function (id) { const s = d.stops[id]; return s ? (s.city + ' (' + (s.from || '') + '..' + (s.to || '') + ')') : ''; }).filter(Boolean);
  const trs = Object.keys(d.transport || {}).map(function (id) {
    const t = d.transport[id]; if (!t) return '';
    return id + ' | ' + (t.depart || '') + ' | ' + (t.from || '') + ' -> ' + (t.to || '') + (t.number ? ' | ' + t.number : '') + (t.confirmation ? ' | PNR:' + t.confirmation : '') + (t.who && t.who.length ? ' | ' + t.who.join(',') : '');
  }).filter(Boolean);
  const sts = Object.keys(d.stays || {}).map(function (id) {
    const s = d.stays[id]; if (!s) return '';
    return id + ' | ' + (s.checkin || '') + '..' + (s.checkout || '') + ' | ' + (s.city || '') + ' | ' + (s.name || '') + (s.confirmation ? ' | №:' + s.confirmation : '');
  }).filter(Boolean);
  return 'Участники: ' + ((d.meta && d.meta.people) || []).join(', ')
    + '\nГорода маршрута:\n' + (stops.join('\n') || 'нет')
    + '\nБилеты/переезды (transport):\n' + (trs.join('\n') || 'нет')
    + '\nЖильё (stays):\n' + (sts.join('\n') || 'нет');
}
function classifyFileWithGemini(b64, mime, fileNameStr, caption, by, d) {
  const key = getGeminiKey();
  if (!key) return null;
  const prompt = [
    'Ты классификатор документов путешествия. Посмотри прикреплённый документ (PDF или фото) и сопоставь его с поездкой.',
    tripSummaryForAi(d),
    'Файл: ' + fileNameStr + (caption ? ' | Подпись: ' + caption : '') + (by ? ' | Отправил: ' + by : ''),
    '',
    'Верни СТРОГО JSON-объект без лишнего текста:',
    '{',
    '  "sec": "transport" | "stays" | "notes",',
    '  "id": "точное id из списка transport или stays, либо пустая строка если sec=notes",',
    '  "confidence": "high" | "medium" | "low",',
    '  "date": "YYYY-MM-DD (дата перелёта/посадки/заезда/начала действия документа, НЕ дата покупки; или пусто)",',
    '  "city": "название города из списка городов маршрута, если относится к городу, иначе пусто",',
    '  "title": "короткое понятное название на русском (до 55 символов), напр. Посадочный SL 525 · Никита или Страховка · Диана",',
    '  "pnr": "код брони/PNR заглавными если чётко виден, иначе пусто",',
    '  "passenger": "имя из списка Участники если документ явно на одного участника, иначе пусто",',
    '  "kind": "boarding" | "ticket" | "stay" | "insurance" | "visa" | "receipt" | "other"',
    '}',
    'Правила:',
    '- Выбирай sec="transport" и id ТОЛЬКО если рейс/паром/маршрут/дата из документа явно совпадают с этой строкой transport.',
    '- Выбирай sec="stays" и id ТОЛЬКО если отель/жильё или город+даты заезда явно совпадают с этой строкой stays.',
    '- Если это страховка, виза, eSIM, паспорт, чек, справка, или билет/отель, которого НЕТ в списке, либо не уверен — ставь sec="notes", id="".',
    '- Учитывай транслитерацию фамилий и имён (NAZAROV/NIKITA=Никита, IVANOVA/DIANA=Диана, KHRUSTALEV/STANISLAV=Стас, KOSTANYAN/MARINA=Марина).'
  ].join('\n');
  const body = {
    contents: [{ parts: [{ inline_data: { mime_type: mime, data: b64 } }, { text: prompt }] }],
    generationConfig: { responseMimeType: 'application/json', thinkingConfig: { thinkingBudget: 0 }, temperature: 0.1, maxOutputTokens: 350 }
  };
  const models = ['gemini-3.1-flash-lite', 'gemini-2.5-flash'];
  for (let i = 0; i < models.length; i++) {
    try {
      const r = UrlFetchApp.fetch('https://generativelanguage.googleapis.com/v1beta/models/' + models[i] + ':generateContent?key=' + encodeURIComponent(key), {
        method: 'post', contentType: 'application/json', payload: JSON.stringify(body), muteHttpExceptions: true
      });
      const code = r.getResponseCode();
      if (code === 429 || code === 503 || code === 500 || code === 404) continue;
      if (code !== 200) { console.log('gemini ' + models[i] + ' http ' + code); return null; }
      const j = JSON.parse(r.getContentText());
      const parts = j && j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts;
      const outPart = Array.isArray(parts) ? (parts.find(function (p) { return p && !p.thought && p.text; }) || parts[parts.length - 1]) : null;
      let txt = outPart && outPart.text;
      if (!txt) continue;
      txt = String(txt).replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
      const parsed = JSON.parse(txt);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch (err) { console.log('gemini err: ' + String(err).slice(0, 80)); }
  }
  return null;
}
function classifyFileFallback(fileNameStr, caption, d) {
  const hay = (String(fileNameStr || '') + ' ' + String(caption || '')).toUpperCase();
  const hayFlat = hay.replace(/[\s\-_]/g, '');
  const trIds = Object.keys(d.transport || {});
  for (let i = 0; i < trIds.length; i++) {
    const id = trIds[i], t = d.transport[id]; if (!t) continue;
    const num = String(t.number || '').replace(/[\s\-]/g, '').toUpperCase();
    const pnr = String(t.confirmation || '').trim().toUpperCase();
    if ((num.length >= 4 && hayFlat.indexOf(num) >= 0) || (pnr.length >= 5 && hay.indexOf(pnr) >= 0)) {
      return { sec: 'transport', id: id, confidence: 'high', date: String(t.depart || '').slice(0, 10), title: String(fileNameStr || '').replace(/\.[^.]+$/, ''), kind: 'ticket' };
    }
  }
  const stIds = Object.keys(d.stays || {});
  for (let i = 0; i < stIds.length; i++) {
    const id = stIds[i], s = d.stays[id]; if (!s) continue;
    const pnr = String(s.confirmation || '').trim().toUpperCase();
    if (pnr.length >= 5 && hay.indexOf(pnr) >= 0) {
      return { sec: 'stays', id: id, confidence: 'high', date: String(s.checkin || ''), title: String(fileNameStr || '').replace(/\.[^.]+$/, ''), kind: 'stay' };
    }
  }
  return { sec: 'notes', id: '', confidence: 'low', date: '', city: '', title: String(caption || fileNameStr || 'Документ').replace(/@ana7_travel_bot/ig, '').replace(/#\S+/g, '').trim().slice(0, 60) || 'Документ', kind: 'other' };
}
function fileTargetLabel(d, sec, id) {
  if (sec === 'transport' && d.transport && d.transport[id]) {
    const t = d.transport[id], g = GO[t.type] || GO.other;
    const dt = t.depart ? dayTxt(String(t.depart).slice(0, 10)) : '';
    return g[0] + ' <b>' + escH(cityOf(t.from)) + ' → ' + escH(cityOf(t.to)) + '</b>' + (dt || t.number ? ' (' + [dt, t.number ? escH(t.number) : ''].filter(Boolean).join(', ') + ')' : '');
  }
  if (sec === 'stays' && d.stays && d.stays[id]) {
    const s = d.stays[id];
    const dt = s.checkin ? dayTxt(s.checkin) : '';
    return '🏨 <b>' + escH(s.name || s.city || 'Жильё') + '</b>' + (dt ? ' (' + dt + ')' : '');
  }
  return '📂 <b>Общие файлы</b>';
}
function fileActionKeyboard(trip, fid, isNote, isGroup) {
  const openBtn = isGroup
    ? { text: '🧭 Открыть файл', url: 'https://t.me/Ana7_Travel_bot?startapp=' + trip + '__f_' + fid }
    : { text: '🧭 Открыть файл', web_app: { url: SITE + '?t=' + trip + '&f=' + fid } };
  const moveLbl = isNote ? '📌 Привязать к билету/жилью' : '🔄 В другое место';
  return JSON.stringify({ inline_keyboard: [
    [{ text: moveLbl, callback_data: 'fm|' + fid }, { text: '🗑 Убрать', callback_data: 'fd|' + fid }],
    [openBtn]
  ] });
}
function handleIncomingFile(m, tgFile, chat, trip, isGroup) {
  if (tgFile.size > 4 * 1024 * 1024) {
    tg('sendMessage', { chat_id: chat, reply_to_message_id: m.message_id, text: '⚠️ Файл больше 4 МБ — слишком тяжёлый для офлайн-кэша. Сожми PDF или пришли скриншот.' });
    return;
  }
  const gf = tg('getFile', { file_id: tgFile.fileId });
  if (!gf.ok || !gf.result || !gf.result.file_path) {
    tg('sendMessage', { chat_id: chat, reply_to_message_id: m.message_id, text: 'Не удалось скачать файл из Telegram. Попробуй отправить ещё раз.' });
    return;
  }
  let bytes;
  try {
    const dl = UrlFetchApp.fetch('https://api.telegram.org/file/bot' + getToken() + '/' + gf.result.file_path, { muteHttpExceptions: true });
    if (dl.getResponseCode() !== 200) throw new Error('http ' + dl.getResponseCode());
    bytes = dl.getBlob().getBytes();
  } catch (err) {
    tg('sendMessage', { chat_id: chat, reply_to_message_id: m.message_id, text: 'Не удалось забрать файл из Telegram.' });
    return;
  }
  const b64 = Utilities.base64Encode(bytes);
  const dataUrl = 'data:' + tgFile.mime + ';base64,' + b64;
  if (dataUrl.length >= 5900000) {
    tg('sendMessage', { chat_id: chat, reply_to_message_id: m.message_id, text: '⚠️ Файл слишком большой (макс. ~4 МБ).' });
    return;
  }
  const d = tripData(trip);
  if (!d.meta) { tg('sendMessage', { chat_id: chat, reply_to_message_id: m.message_id, text: 'Поездка не найдена.' }); return; }
  const cap = resolveCaption(m);
  const by = senderName(m.from, d.meta.people) || 'Участник';
  const explicitReceipt = !tgFile.isPdf && /(?:^|\s)(?:#?(?:чек|сч[её]т|receipt))(?:\s|$|[.,!?:])/i.test(cap);
  const ai = explicitReceipt ? { kind: 'receipt' } : (classifyFileWithGemini(b64, tgFile.mime, tgFile.name, cap, by, d) || classifyFileFallback(tgFile.name, cap, d));
  if (!tgFile.isPdf && ai.kind === 'receipt') {
    handleIncomingReceipt(m, tgFile, b64, dataUrl, cap, by, chat, trip, d, isGroup);
    return;
  }
  const docDate = /^\d{4}-\d\d-\d\d$/.test(String(ai.date || '')) ? String(ai.date) : '';
  const cleanTitle = String(ai.title || '').trim().slice(0, 80) || String(tgFile.name || 'Документ').replace(/\.[^.]+$/, '');
  const now = Date.now(), fid = genUid();
  const displayName = cleanTitle + (tgFile.isPdf ? '.pdf' : '.jpg');
  const fileMeta = cleanObj({ name: displayName, type: tgFile.mime, by: by, at: now, docDate: docDate || undefined, kind: ai.kind || undefined });

  const rSave = fbPut(trip, 'files/' + fid, Object.assign({ data: dataUrl }, fileMeta));
  if (rSave.getResponseCode() !== 200) {
    tg('sendMessage', { chat_id: chat, reply_to_message_id: m.message_id, text: 'Ошибка сохранения файла в базу (' + rSave.getResponseCode() + ').' });
    return;
  }

  let destSec = 'notes', destId = '';
  const validTr = ai.sec === 'transport' && ai.id && d.transport && d.transport[ai.id];
  const validSt = ai.sec === 'stays' && ai.id && d.stays && d.stays[ai.id];
  if ((validTr || validSt) && (ai.confidence === 'high' || ai.confidence === 'medium')) {
    destSec = ai.sec;
    destId = ai.id;
    // Атомарная запись только по ключу files/<fid>, чтобы параллельные загрузки не затирали друг друга.
    fbPut(trip, destSec + '/' + destId + '/files/' + fid, fileMeta);
    const patch = { updatedAt: now, updatedBy: by };
    const curRec = d[destSec][destId];
    if (curRec.status === 'todo') patch.status = 'booked';
    const pnr = String(ai.pnr || '').trim().toUpperCase();
    if (destSec === 'transport' && /^[A-Z0-9]{5,8}$/.test(pnr) && !curRec.confirmation && !(curRec.pnrs && Object.keys(curRec.pnrs).length)) {
      patch.confirmation = pnr;
    }
    fbPatch(trip, destSec + '/' + destId, patch);
    fbLog(trip, by, [{ sec: destSec, id: destId, op: 'edit', t: destSec === 'transport' ? (cityOf(curRec.from) + ' → ' + cityOf(curRec.to)) : (curRec.name || curRec.city || 'Жильё'), ch: [['files', null, cleanObj({ [fid]: fileMeta })]] }]);
  } else {
    destSec = 'notes';
    destId = genUid();
    const stopCities = Object.keys(d.stops || {}).map(function (k) { return d.stops[k] && d.stops[k].city; }).filter(Boolean);
    const matchedCity = stopCities.find(function (c) { return norm(c) === norm(ai.city || ''); }) || '';
    const noteObj = cleanObj({
      text: cleanTitle,
      city: matchedCity || undefined,
      docDate: docDate || undefined,
      kind: ai.kind || undefined,
      fromBot: true,
      author: by,
      files: { [fid]: fileMeta },
      createdAt: now,
      updatedAt: now,
      updatedBy: by
    });
    fbPut(trip, 'notes/' + destId, noteObj);
    fbLog(trip, by, [{ sec: 'notes', id: destId, op: 'add', t: cleanTitle }]);
  }

  const targetLbl = fileTargetLabel(d, destSec, destId);
  const subParts = [];
  if (cleanTitle) subParts.push(escH(cleanTitle));
  if (docDate && destSec === 'notes') subParts.push(dayTxt(docDate));
  if (ai.pnr && destSec === 'notes') subParts.push('PNR: ' + escH(String(ai.pnr).toUpperCase()));
  const text = (destSec === 'notes' ? '📎 Сохранил в ' + targetLbl : '📎 Прикрепил к ' + targetLbl)
    + (subParts.length ? '\n<i>' + subParts.join(' · ') + '</i>' : '');
  tg('sendMessage', {
    chat_id: chat,
    reply_to_message_id: m.message_id,
    text: text,
    parse_mode: 'HTML',
    reply_markup: fileActionKeyboard(trip, fid, destSec === 'notes', isGroup)
  });
}
function findFileLocation(trip, fid) {
  const secs = ['transport', 'stays', 'notes', 'expenses', 'places'];
  const rs = UrlFetchApp.fetchAll(secs.map(function (x) { return { url: DB + '/trips/' + trip + '/' + x + '.json', muteHttpExceptions: true }; }));
  const found = [], all = {};
  secs.forEach(function (sec, i) {
    const obj = rs[i].getResponseCode() === 200 ? (JSON.parse(rs[i].getContentText()) || {}) : {};
    all[sec] = obj;
    Object.keys(obj).forEach(function (id) {
      if (obj[id] && obj[id].files && obj[id].files[fid]) found.push({ sec: sec, id: id, rec: obj[id], meta: obj[id].files[fid] });
    });
  });
  return { found: found, all: all };
}
function hookCallback(cq) {
  const dataStr = String(cq.data || ''), msg = cq.message;
  if (!msg || !msg.chat) { tg('answerCallbackQuery', { callback_query_id: cq.id }); return; }
  const chat = String(msg.chat.id), isGroup = msg.chat.type === 'group' || msg.chat.type === 'supergroup';
  const trip = isGroup ? props().getProperty('g:' + chat) : findUserTrip(chat);
  if (!trip) { tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'Поездка не найдена' }); return; }
  const parts = dataStr.split('|'), act = parts[0], fid = parts[1];
  if (act === 'ibc' || act === 'iba' || act === 'ibd') {
    handleInboxCallback(cq, act, fid, chat, trip, msg, isGroup);
    return;
  }
  if (!FILE_RE.test(fid || '')) { tg('answerCallbackQuery', { callback_query_id: cq.id }); return; }

  const loc = findFileLocation(trip, fid);
  const d = { transport: loc.all.transport || {}, stays: loc.all.stays || {}, notes: loc.all.notes || {} };

  if (act === 'fm') {
    const rows = [];
    const trs = Object.keys(d.transport).map(function (id) { return Object.assign({ id: id }, d.transport[id]); })
      .sort(function (a, b) { return String(a.depart || '9').localeCompare(String(b.depart || '9')); });
    trs.slice(0, 16).forEach(function (t) {
      const dt = t.depart ? dayTxt(String(t.depart).slice(0, 10)) + ' ' : '';
      const g = (GO[t.type] || GO.other)[0];
      rows.push([{ text: (g + ' ' + dt + cityOf(t.from) + ' → ' + cityOf(t.to) + (t.number ? ' · ' + t.number : '')).slice(0, 60), callback_data: 'ft|' + fid + '|t|' + t.id }]);
    });
    const sts = Object.keys(d.stays).map(function (id) { return Object.assign({ id: id }, d.stays[id]); })
      .sort(function (a, b) { return String(a.checkin || '9').localeCompare(String(b.checkin || '9')); });
    sts.slice(0, 12).forEach(function (s) {
      const dt = s.checkin ? dayTxt(s.checkin) + ' ' : '';
      rows.push([{ text: ('🏨 ' + dt + (s.name || s.city || 'Жильё')).slice(0, 60), callback_data: 'ft|' + fid + '|s|' + s.id }]);
    });
    rows.push([{ text: '📂 В общие файлы (Заметки)', callback_data: 'ft|' + fid + '|n' }]);
    rows.push([{ text: '↩ Назад', callback_data: 'fb|' + fid }]);
    tg('editMessageReplyMarkup', { chat_id: chat, message_id: msg.message_id, reply_markup: JSON.stringify({ inline_keyboard: rows }) });
    tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'Выбери, куда прикрепить' });
    return;
  }

  if (act === 'fb') {
    const cur = loc.found[0];
    tg('editMessageReplyMarkup', { chat_id: chat, message_id: msg.message_id, reply_markup: fileActionKeyboard(trip, fid, !cur || cur.sec === 'notes', isGroup) });
    tg('answerCallbackQuery', { callback_query_id: cq.id });
    return;
  }

  if (act === 'fd') {
    loc.found.forEach(function (f) {
      if (f.sec === 'notes' && f.rec.fromBot && Object.keys(f.rec.files || {}).length <= 1) fbDel(trip, 'notes/' + f.id);
      else fbDel(trip, f.sec + '/' + f.id + '/files/' + fid);
    });
    tg('editMessageText', { chat_id: chat, message_id: msg.message_id, text: '🗑 Файл убран из поездки.' });
    tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'Убрано' });
    return;
  }

  if (act === 'ft') {
    const tgtCode = parts[2], tgtId = parts[3] || '';
    const tgtSec = tgtCode === 't' ? 'transport' : tgtCode === 's' ? 'stays' : 'notes';
    if (tgtSec !== 'notes' && !(d[tgtSec] && d[tgtSec][tgtId])) {
      tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'Карточка не найдена' }); return;
    }
    let meta = loc.found[0] ? loc.found[0].meta : null;
    if (!meta) {
      const fObj = getJson(DB + '/trips/' + trip + '/files/' + fid + '.json');
      if (!fObj) { tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'Файл не найден' }); return; }
      meta = cleanObj({ name: fObj.name || 'Документ', type: fObj.type || 'application/pdf', by: fObj.by, at: fObj.at || Date.now(), docDate: fObj.docDate });
    }
    // Убираем со старого места
    loc.found.forEach(function (f) {
      if (f.sec === tgtSec && f.id === tgtId) return;
      if (f.sec === 'notes' && f.rec.fromBot && Object.keys(f.rec.files || {}).length <= 1) fbDel(trip, 'notes/' + f.id);
      else fbDel(trip, f.sec + '/' + f.id + '/files/' + fid);
    });
    const now = Date.now(), by = String((cq.from && cq.from.first_name) || meta.by || 'Участник');
    if (tgtSec === 'notes') {
      const alreadyNote = loc.found.find(function (f) { return f.sec === 'notes'; });
      if (!alreadyNote) {
        const nid = genUid(), title = String(meta.name || 'Документ').replace(/\.[^.]+$/, '');
        fbPut(trip, 'notes/' + nid, cleanObj({ text: title, docDate: meta.docDate || undefined, fromBot: true, author: meta.by || by, files: { [fid]: meta }, createdAt: now, updatedAt: now, updatedBy: by }));
      }
    } else {
      fbPut(trip, tgtSec + '/' + tgtId + '/files/' + fid, meta);
      const patch = { updatedAt: now, updatedBy: by };
      if (d[tgtSec][tgtId].status === 'todo') patch.status = 'booked';
      fbPatch(trip, tgtSec + '/' + tgtId, patch);
    }
    const lbl = fileTargetLabel(d, tgtSec, tgtId);
    const titleStr = String(meta.name || '').replace(/\.[^.]+$/, '');
    tg('editMessageText', {
      chat_id: chat, message_id: msg.message_id, parse_mode: 'HTML',
      text: '✅ Перенесено в ' + lbl + (titleStr ? '\n<i>' + escH(titleStr) + '</i>' : ''),
      reply_markup: fileActionKeyboard(trip, fid, tgtSec === 'notes', isGroup)
    });
    tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'Перенесено' });
  }
}

/* ---------------- чеки, наличка и «Неразобранное» (inbox) ---------------- */
const DM_REPLY_KB = { keyboard: [[{ text: '💵 Чек (наличка)' }, { text: '📥 Неразобранное' }]], resize_keyboard: true, is_persistent: true };
const CUR_SYM_GS = { RUB: '₽', THB: '฿', IDR: 'Rp', KZT: '₸', USD: '$', EUR: '€', VND: '₫', MYR: 'RM', SGD: 'S$', CNY: '¥', JPY: '¥', KRW: '₩', AED: 'د.إ', TRY: '₺', GEL: '₾', GBP: '£' };
const CC_CUR_GS = {
  'таиланд': 'THB', thailand: 'THB', 'бангкок': 'THB', 'пхукет': 'THB', 'чиангмай': 'THB', 'пханган': 'THB', 'панган': 'THB', 'ко тао': 'THB', 'самуи': 'THB', 'чумпхон': 'THB', 'краби': 'THB', 'паттайя': 'THB',
  'индонезия': 'IDR', indonesia: 'IDR', 'бали': 'IDR', 'гили': 'IDR', 'нуса': 'IDR', 'убуд': 'IDR', 'джакарта': 'IDR', 'ломбок': 'IDR',
  'казахстан': 'KZT', kazakhstan: 'KZT', 'шымкент': 'KZT', 'алматы': 'KZT', 'астана': 'KZT',
  'россия': 'RUB', russia: 'RUB', 'москва': 'RUB', 'петербург': 'RUB',
  'вьетнам': 'VND', vietnam: 'VND', 'малайзия': 'MYR', malaysia: 'MYR', 'сингапур': 'SGD', singapore: 'SGD',
  'турция': 'TRY', turkey: 'TRY', 'оаэ': 'AED', 'дубай': 'AED', 'грузия': 'GEL', georgia: 'GEL', 'япония': 'JPY', 'китай': 'CNY'
};
function curSymGs(c) { return CUR_SYM_GS[String(c || '').toUpperCase()] || String(c || '₽'); }
function fmtCurGs(v, cur) { return fmtEditNum(v, 2) + ' ' + curSymGs(cur); }
function tripCurOn(d, isoDate) {
  const base = (d && d.meta && d.meta.money && d.meta.money.base) || 'RUB';
  const stops = Object.keys((d && d.stops) || {}).map(function (id) { return d.stops[id]; }).filter(function (s) { return s && s.from; })
    .sort(function (a, b) { return String(a.from).localeCompare(String(b.from)); });
  const hit = stops.filter(function (s) { return s.from <= isoDate && (s.to || s.from) >= isoDate; }).pop() || stops[0];
  if (hit) {
    const hay = (String(hit.country || '') + ' ' + String(hit.city || '')).toLowerCase();
    const ks = Object.keys(CC_CUR_GS);
    for (let i = 0; i < ks.length; i++) if (hay.indexOf(ks[i]) >= 0) return CC_CUR_GS[ks[i]];
  }
  return base;
}
function tripLocalNow(d, z, now) {
  const utcDay = Utilities.formatDate(new Date(now), 'UTC', 'yyyy-MM-dd');
  const stops = Object.keys((d && d.stops) || {}).map(function (id) { return d.stops[id]; }).filter(function (s) { return s && s.city && s.from; })
    .sort(function (a, b) { return String(a.from).localeCompare(String(b.from)); });
  const hit = stops.filter(function (s) { return s.from <= utcDay && (s.to || s.from) >= utcDay; }).pop() || stops[0];
  const tz = (hit && z ? z.of(hit.city, utcDay) : '') || 'Europe/Moscow';
  const p = Utilities.formatDate(new Date(now), tz, 'yyyy-MM-dd|HH|mm').split('|');
  return { tz: tz, city: hit ? hit.city : '', day: p[0], hhmm: p[1] + ':' + p[2], min: Number(p[1]) * 60 + Number(p[2]) };
}
function fetchRateGs(cur, base, d) {
  cur = String(cur || '').toUpperCase(); base = String(base || 'RUB').toUpperCase();
  if (!cur || cur === base) return 1;
  const fixed = d && d.meta && d.meta.money && d.meta.money.rates && Number(d.meta.money.rates[cur]);
  if (fixed > 0) return fixed;
  const cache = CacheService.getScriptCache(), ck = 'fx:' + cur + ':' + base;
  const cached = Number(cache.get(ck));
  if (cached > 0) return cached;
  const urls = ['https://latest.currency-api.pages.dev/v1/currencies/usd.min.json', 'https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/usd.min.json'];
  for (let i = 0; i < urls.length; i++) {
    try {
      const j = getJson(urls[i]), t = j && j.usd;
      if (t && t[cur.toLowerCase()] > 0 && t[base.toLowerCase()] > 0) {
        const r = Number((t[base.toLowerCase()] / t[cur.toLowerCase()]).toPrecision(8));
        cache.put(ck, String(r), 21600);
        return r;
      }
    } catch (err) {}
  }
  return 0;
}
function sanitizeParsedReceipt(raw, todayIso, curHint) {
  raw = raw && typeof raw === 'object' ? raw : {};
  const curRaw = String(raw.cur || curHint || 'RUB').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 3);
  const cur = curRaw.length === 3 ? curRaw : (curHint || 'RUB');
  const rawDt = String(raw.date || '');
  const dt = /^202[5-8]-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/.test(rawDt) ? rawDt : todayIso;
  const validCats = ['food', 'home', 'move', 'fun', 'shop', 'other'];
  const cat = validCats.indexOf(String(raw.cat || '')) >= 0 ? String(raw.cat) : 'food';
  const title = String(raw.title || '').trim().slice(0, 64) || 'Чек';
  let total = Math.round((Number(raw.total) || 0) * 100) / 100;
  const tax = Math.max(0, Math.round((Number(raw.tax) || 0) * 100) / 100);
  const discount = Math.max(0, Math.round((Number(raw.discount) || 0) * 100) / 100);
  const items = [];
  if (Array.isArray(raw.items)) {
    raw.items.slice(0, 35).forEach(function (x, i) {
      if (!x || typeof x !== 'object') return;
      const price = Math.round((Number(x.price) || 0) * 100) / 100;
      const name = String(x.name || x.orig || '').trim().slice(0, 70);
      if (!name || !(price > 0)) return;
      const orig = String(x.orig || '').trim().slice(0, 70);
      const qty = Math.max(1, Math.min(99, Math.round(Number(x.qty) || 1)));
      items.push({ id: 'i' + (i + 1), name: name, orig: orig && orig.toLowerCase() !== name.toLowerCase() ? orig : '', qty: qty, price: price, who: [] });
    });
  }
  const sumItems = Math.round(items.reduce(function (a, x) { return a + x.price; }, 0) * 100) / 100;
  if (!(total > 0) && sumItems > 0) total = Math.max(0, Math.round((sumItems + tax - discount) * 100) / 100);
  if (!items.length && total > 0) items.push({ id: 'i1', name: title, orig: '', qty: 1, price: total, who: [] });
  return { title: title, date: dt, cur: cur, total: total, tax: tax, discount: discount, cat: cat, items: items };
}
function parseReceiptWithGemini(b64, mime, caption, d, todayIso, curHint) {
  const key = getGeminiKey();
  if (!key) return null;
  const prompt = [
    'Ты эксперт по чекам и скринам оплат из путешествий (Таиланд, Индонезия, Азия, Европа — 7-Eleven, кафе, рестораны, такси Grab/Bolt, магазины, переводы).',
    'Сегодня: ' + todayIso + '. Вероятная валюта страны: ' + curHint + '.' + (caption ? ' Подпись пользователя: ' + caption : ''),
    '',
    'Верни СТРОГО один JSON-объект (не массив!) без лишнего текста:',
    '{',
    '  "title": "короткое понятное название места или сути на русском (до 45 символов, напр. 7-Eleven, Ужин в кафе, Grab такси)",',
    '  "date": "YYYY-MM-DD (дата с чека если чётко видна и это 2025-2028; в тайских чеках буддийский год 69/70 = 2026/2027; иначе ' + todayIso + ')",',
    '  "cur": "3-буквенный ISO-код валюты (THB, IDR, RUB, KZT, USD, EUR и т.д.; если не указана — ' + curHint + ')",',
    '  "total": 640,',
    '  "tax": 0,',
    '  "discount": 0,',
    '  "cat": "food" | "home" | "move" | "fun" | "shop" | "other",',
    '  "items": [',
    '    { "orig": "точный текст строки с чека", "name": "Пиво Chang ×2", "qty": 2, "price": 130 }',
    '  ]',
    '}',
    'Правила:',
    '- СНАЧАЛА аккуратно перепиши оригинальную строку с чека в поле orig (если чек уже на русском, orig=""), ПОТОМ переведи именно прочитанный текст на понятный точный русский в поле name (+ бренд/вкус/объём и ×кол-во если qty > 1).',
    '- В тайских чеках 7-Eleven буква "H" в начале названия — технический флаг полки/акции, игнорируй её при переводе.',
    '- Чётко расшифровывай фонетические названия брендов и товаров на тайском/индонезийском по слогам (чипсы Doritos/Pringles/Karamucho/Lays, пиво Chang/Singha/San Miguel, сидр Moose, онигири, соль, яйца, газировка и т.п.).',
    '- ЗАПРЕЩЕНО писать бесполезные заглушки "Напиток", "Товар", "Продукт", "Еда" — всегда называй конкретный продукт и бренд/вкус!',
    '- price в items — итоговая сумма ЭТОЙ СТРОКИ (уже умноженная на qty, если qty > 1). Все числа положительные.',
    '- НЕ включай строки Total / Subtotal / Итого / Cash / Change / Сдача / Наличные / VAT / Service Charge в items!',
    '- Если отдельно указаны Service Charge (10%) или VAT (7%), сложи их в поле tax; скидку — в discount; итоговую сумму к оплате — в total.',
    '- Если это банковский скрин, такси или короткий чек без позиций — верни 1 позицию с названием title и price = total.',
    '- Учитывай, что в Таиланде цены в THB (฿), в Индонезии в IDR (часто 150.000 = 150000, без копеек).'
  ].join('\n');
  const models = [
    ['gemini-3-flash-preview', { mediaResolution: 'MEDIA_RESOLUTION_HIGH', thinkingConfig: { thinkingLevel: 'MINIMAL' } }],
    ['gemini-3.5-flash-lite', { thinkingConfig: { thinkingLevel: 'MINIMAL' } }],
    ['gemini-2.5-flash', { mediaResolution: 'MEDIA_RESOLUTION_HIGH', thinkingConfig: { thinkingBudget: 512 } }],
    ['gemini-3.1-flash-lite', { thinkingConfig: { thinkingBudget: 0 } }]
  ];
  for (let i = 0; i < models.length; i++) {
    if (i > 0) Utilities.sleep(500);
    const mdl = models[i][0], extra = models[i][1];
    const genCfg = Object.assign({ responseMimeType: 'application/json', temperature: 0.1, maxOutputTokens: 2800 }, extra);
    const body = {
      contents: [{ parts: [{ inline_data: { mime_type: mime, data: b64 } }, { text: prompt }] }],
      generationConfig: genCfg
    };
    try {
      const r = UrlFetchApp.fetch('https://generativelanguage.googleapis.com/v1beta/models/' + mdl + ':generateContent?key=' + encodeURIComponent(key), {
        method: 'post', contentType: 'application/json', payload: JSON.stringify(body), muteHttpExceptions: true
      });
      const code = r.getResponseCode();
      if (code === 429 || code === 503 || code === 500 || code === 404) { console.log('receipt gemini ' + mdl + ' http ' + code + ' retry'); continue; }
      if (code !== 200) { console.log('receipt gemini ' + mdl + ' http ' + code); return null; }
      const j = JSON.parse(r.getContentText());
      const parts = j && j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts;
      const outPart = Array.isArray(parts) ? (parts.find(function (p) { return p && !p.thought && p.text; }) || parts[parts.length - 1]) : null;
      let txt = outPart && outPart.text;
      if (!txt) continue;
      txt = String(txt).replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
      let parsed = JSON.parse(txt);
      if (Array.isArray(parsed)) parsed = parsed[0];
      if (parsed && typeof parsed === 'object') return sanitizeParsedReceipt(parsed, todayIso, curHint);
    } catch (err) { console.log('receipt gemini err: ' + String(err).slice(0, 80)); }
  }
  return null;
}
function parseCashText(rawText, todayIso, curHint) {
  let s = String(rawText || '').trim();
  const numM = /(\d+(?:[\s\u00a0]\d{3})*(?:[.,]\d{1,2})?)\s*([кk](?=$|[\s.,!?:;])|тыс\.?)?/i.exec(s);
  let amount = 0, cur = curHint || 'RUB';
  if (numM) {
    amount = Number(numM[1].replace(/[\s\u00a0]/g, '').replace(',', '.')) || 0;
    if (numM[2]) amount *= 1000;
    amount = Math.round(amount * 100) / 100;
    s = (s.slice(0, numM.index) + ' ' + s.slice(numM.index + numM[0].length)).trim();
  }
  const B1 = '(?:^|[\\s.,!?:;])', B2 = '(?=$|[\\s.,!?:;])';
  const curRules = [
    [new RegExp(B1 + '(?:бат[а-яё]*|thb|б\\.?)' + B2 + '|฿', 'i'), 'THB'],
    [new RegExp(B1 + '(?:руп[а-яё]*|idr|rp\\.?)' + B2, 'i'), 'IDR'],
    [new RegExp(B1 + '(?:руб[а-яё]*|rub|р\\.?)' + B2 + '|₽', 'i'), 'RUB'],
    [new RegExp(B1 + '(?:тг|тенге|kzt)' + B2 + '|₸', 'i'), 'KZT'],
    [new RegExp(B1 + '(?:долл[а-яё]*|usd|бакс[а-яё]*)' + B2 + '|\\$', 'i'), 'USD'],
    [new RegExp(B1 + '(?:евро|eur)' + B2 + '|€', 'i'), 'EUR'],
    [new RegExp(B1 + '(?:донг[а-яё]*|vnd)' + B2 + '|₫', 'i'), 'VND'],
    [new RegExp(B1 + '(?:ринг[а-яё]*|myr)' + B2, 'i'), 'MYR']
  ];
  for (let i = 0; i < curRules.length; i++) {
    if (curRules[i][0].test(s)) { cur = curRules[i][1]; s = s.replace(curRules[i][0], ' ').trim(); break; }
  }
  const title = s.replace(/^[\s\-—:.,]+|[\s\-—:.,]+$/g, '').replace(/\s+/g, ' ').slice(0, 64) || 'Наличные';
  const low = title.toLowerCase();
  const cat = /кафе|ужин|обед|завтрак|еда|кофе|пиво|бар|напит|манго|блин|фрукт|суп|пицц|7-?11|магазин|продукт|ресторан|вино|сидр|чай|вод/.test(low) ? 'food'
    : /такси|байк|бензин|заправ|паром|трансфер|метро|автобус|grab|bolt|аэропорт|билет|проезд/.test(low) ? 'move'
    : /отель|вилл|жиль|номер|гест|airbnb|депозит/.test(low) ? 'home'
    : /массаж|билет|экскурс|пляж|парк|дайв|серф|вход|музей/.test(low) ? 'fun'
    : /аптек|сувенир|одежд|крем|сим|esim|лаундри|стирк|прачеч/.test(low) ? 'shop' : 'other';
  const items = amount > 0 ? [{ id: 'i1', name: title, orig: '', qty: 1, price: amount, who: [] }] : [];
  return { title: title, date: todayIso, cur: cur, total: amount, tax: 0, discount: 0, cat: cat, items: items };
}
function receiptActionKb(trip, rid, isGroup) {
  const openBtn = isGroup
    ? { text: '📋 Разобрать по позициям', url: 'https://t.me/Ana7_Travel_bot?startapp=' + trip + '__ib_' + rid }
    : { text: '📋 Разобрать по позициям', web_app: { url: SITE + '?t=' + trip + '&ib=' + rid } };
  return JSON.stringify({ inline_keyboard: [
    [{ text: '⚡ На всех поровну', callback_data: 'iba|' + rid }, { text: '🗑 Убрать', callback_data: 'ibd|' + rid }],
    [openBtn]
  ] });
}
function receiptCardText(rec) {
  const head = (rec.source === 'cash' ? '💵 <b>Наличка в «Неразобранном»</b>' : '🧾 <b>Чек в «Неразобранном»</b>');
  const sumTxt = rec.total > 0 ? ' · <b>' + escH(fmtCurGs(rec.total, rec.cur)) + '</b>' : '';
  const dtTxt = rec.date ? ' <i>(' + dayTxt(rec.date) + ')</i>' : '';
  const lines = [head, escH(rec.title || 'Чек') + sumTxt + dtTxt];
  const meta = [rec.payer ? 'Платил: ' + escH(rec.payer) : '', rec.items && rec.items.length > 1 ? 'позиций: ' + rec.items.length : ''].filter(Boolean);
  if (meta.length) lines.push('<i>' + meta.join(' · ') + '</i>');
  if (rec.items && rec.items.length > 1) {
    lines.push('');
    rec.items.slice(0, 6).forEach(function (it) {
      lines.push('• ' + escH(it.name) + ' — ' + escH(fmtCurGs(it.price, rec.cur)));
    });
    if (rec.items.length > 6) lines.push('<i>… и ещё ' + (rec.items.length - 6) + '</i>');
  }
  return lines.join('\n');
}
function handleIncomingReceipt(m, tgFile, b64, dataUrl, cap, by, chat, trip, d, isGroup) {
  const z = zones(d), loc = tripLocalNow(d, z, Date.now()); z.flush();
  const curHint = tripCurOn(d, loc.day);
  const cleanCap = String(cap || '').replace(/@ana7_travel_bot/ig, '').replace(/(?:^|\s)#?(?:чек|сч[её]т|receipt)(?=$|[\s.,!?:;])/ig, ' ').trim();
  const parsed = parseReceiptWithGemini(b64, tgFile.mime, cleanCap, d, loc.day, curHint);
  const now = Date.now(), fid = genUid(), rid = genUid();
  const title = (parsed && parsed.title) || cleanCap || 'Чек';
  const fileMeta = cleanObj({ name: title.slice(0, 60) + '.jpg', type: tgFile.mime, by: by, at: now, kind: 'receipt' });
  const rSave = fbPut(trip, 'files/' + fid, Object.assign({ data: dataUrl }, fileMeta));
  if (rSave.getResponseCode() !== 200) {
    tg('sendMessage', { chat_id: chat, reply_to_message_id: m.message_id, text: 'Ошибка сохранения фото чека (' + rSave.getResponseCode() + ').' });
    return;
  }
  const rec = cleanObj({
    title: title,
    date: (parsed && parsed.date) || loc.day,
    cur: (parsed && parsed.cur) || curHint,
    total: parsed ? parsed.total : 0,
    tax: parsed && parsed.tax ? parsed.tax : undefined,
    discount: parsed && parsed.discount ? parsed.discount : undefined,
    cat: (parsed && parsed.cat) || 'food',
    payer: (d.meta && Array.isArray(d.meta.people) && d.meta.people.indexOf(by) >= 0) ? by : ((d.meta && d.meta.people && d.meta.people[0]) || by),
    status: parsed ? 'ready' : 'failed',
    source: 'photo',
    fileId: fid,
    files: { [fid]: fileMeta },
    items: (parsed && parsed.items) || [],
    note: cleanCap || undefined,
    by: by,
    createdAt: now,
    updatedAt: now
  });
  fbPut(trip, 'inbox/' + rid, rec);
  tg('sendMessage', {
    chat_id: chat,
    reply_to_message_id: m.message_id,
    text: receiptCardText(rec) + (parsed ? '' : '\n⚠️ <i>Не удалось разобрать сумму автоматически — можно вбить вручную в приложении.</i>'),
    parse_mode: 'HTML',
    reply_markup: receiptActionKb(trip, rid, isGroup)
  });
}
function askCashInput(chat, trip, m, isGroup) {
  const from = m && m.from ? m.from : null;
  const uid = from ? String(from.id) : chat;
  CacheService.getScriptCache().put('cashwait:' + chat + ':' + uid, trip, 300);
  const whoMention = isGroup && from && from.first_name ? escH(from.first_name) + ', напиши' : 'Напиши';
  const p = {
    chat_id: chat,
    text: '💵 ' + whoMention + ' сумму и за что — добавлю в «Неразобранное».\n<i>Например: 350 бат блины и манго · или · 1200 такси</i>',
    parse_mode: 'HTML',
    reply_markup: JSON.stringify({ force_reply: true, selective: !!isGroup, input_field_placeholder: '350 бат блины и манго' })
  };
  if (m && m.message_id) p.reply_to_message_id = m.message_id;
  tg('sendMessage', p);
}
function handleCashText(m, textArg, chat, trip, isGroup) {
  const d = tripData(trip);
  if (!d.meta) { tg('sendMessage', { chat_id: chat, text: 'Поездка не найдена.' }); return; }
  const z = zones(d), loc = tripLocalNow(d, z, Date.now()); z.flush();
  const curHint = tripCurOn(d, loc.day);
  const parsed = parseCashText(textArg, loc.day, curHint);
  if (!(parsed.total > 0)) {
    tg('sendMessage', { chat_id: chat, reply_to_message_id: m.message_id, text: 'Не увидел сумму 🤔 Напиши числом, например: 350 бат блины или 1200 такси' });
    return;
  }
  const by = senderName(m.from, d.meta.people) || 'Участник';
  const payer = (d.meta.people && d.meta.people.indexOf(by) >= 0) ? by : ((d.meta.people && d.meta.people[0]) || by);
  const now = Date.now(), rid = genUid();
  const rec = cleanObj({
    title: parsed.title,
    date: parsed.date,
    cur: parsed.cur,
    total: parsed.total,
    cat: parsed.cat,
    payer: payer,
    status: 'ready',
    source: 'cash',
    items: parsed.items,
    by: by,
    createdAt: now,
    updatedAt: now
  });
  fbPut(trip, 'inbox/' + rid, rec);
  tg('sendMessage', {
    chat_id: chat,
    reply_to_message_id: m.message_id,
    text: receiptCardText(rec),
    parse_mode: 'HTML',
    reply_markup: receiptActionKb(trip, rid, isGroup)
  });
}
function inboxDigestMsg(trip, d, inboxObj, isGroup, isReminder) {
  const list = Object.keys(inboxObj || {}).map(function (id) { return Object.assign({ id: id }, inboxObj[id]); })
    .filter(function (x) { return x && x.title; })
    .sort(function (a, b) { return (b.createdAt || 0) - (a.createdAt || 0); });
  if (!list.length) return null;
  const byCur = {};
  list.forEach(function (x) { if (x.total > 0) { const c = x.cur || 'RUB'; byCur[c] = (byCur[c] || 0) + Number(x.total); } });
  const sumStr = Object.keys(byCur).map(function (c) { return fmtCurGs(byCur[c], c); }).join(' + ');
  const head = (isReminder ? '📥 <b>Напоминание: неразобранные чеки</b>' : '📥 <b>Неразобранные чеки</b>')
    + ' (' + list.length + ' ' + plur(list.length, 'шт.', 'шт.', 'шт.') + (sumStr ? ' на ' + escH(sumStr) : '') + ')';
  const rows = list.slice(0, 10).map(function (x) {
    const ic = x.source === 'cash' ? '💵' : '🧾';
    const dt = x.date ? dayTxt(x.date) + ' · ' : '';
    const amt = x.total > 0 ? ' — <b>' + escH(fmtCurGs(x.total, x.cur)) + '</b>' : '';
    const who = x.payer ? ' <i>(' + escH(x.payer) + ')</i>' : '';
    return '• ' + ic + ' ' + dt + escH(x.title) + amt + who;
  });
  if (list.length > 10) rows.push('<i>… и ещё ' + (list.length - 10) + '</i>');
  const openBtn = isGroup
    ? { text: '📋 Разобрать чеки (' + list.length + ')', url: 'https://t.me/Ana7_Travel_bot?startapp=' + trip + '__ib_all' }
    : { text: '📋 Разобрать чеки (' + list.length + ')', web_app: { url: SITE + '?t=' + trip + '&ib=all' } };
  const kb = JSON.stringify({ inline_keyboard: [[openBtn], [{ text: '💵 Записать наличку', callback_data: 'ibc|ask' }]] });
  return { text: head + '\n\n' + rows.join('\n'), reply_markup: kb, count: list.length };
}
function sendInboxList(chat, trip, isGroup) {
  const d = tripData(trip);
  if (!d.meta) { tg('sendMessage', { chat_id: chat, text: 'Поездка не найдена.' }); return; }
  const inboxObj = getJson(DB + '/trips/' + trip + '/inbox.json') || {};
  const msg = inboxDigestMsg(trip, d, inboxObj, isGroup, false);
  if (!msg) {
    const p = { chat_id: chat, text: '📥 В «Неразобранном» пусто — все чеки разобраны 🎉' };
    if (!isGroup) p.reply_markup = JSON.stringify(DM_REPLY_KB);
    else p.reply_markup = JSON.stringify({ inline_keyboard: [[{ text: '💵 Записать наличку', callback_data: 'ibc|ask' }]] });
    tg('sendMessage', p);
    return;
  }
  tg('sendMessage', { chat_id: chat, text: msg.text, parse_mode: 'HTML', reply_markup: msg.reply_markup });
}
function handleInboxCallback(cq, act, rid, chat, trip, msg, isGroup) {
  if (act === 'ibc') {
    tg('answerCallbackQuery', { callback_query_id: cq.id });
    askCashInput(chat, trip, { from: cq.from }, isGroup);
    return;
  }
  if (!FILE_RE.test(rid || '')) { tg('answerCallbackQuery', { callback_query_id: cq.id }); return; }
  const rec = getJson(DB + '/trips/' + trip + '/inbox/' + rid + '.json');
  if (!rec) {
    tg('editMessageText', { chat_id: chat, message_id: msg.message_id, text: '✅ Этот чек уже разобран или удалён.' });
    tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'Уже обработано' });
    return;
  }
  if (act === 'ibd') {
    fbDel(trip, 'inbox/' + rid);
    tg('editMessageText', { chat_id: chat, message_id: msg.message_id, text: '🗑 Чек убран из «Неразобранного».' });
    tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'Убрано' });
    return;
  }
  if (act === 'iba') {
    const d = tripData(trip);
    const ppl = (d.meta && Array.isArray(d.meta.people) && d.meta.people.length) ? d.meta.people : [rec.payer || 'Участник'];
    if (!(Number(rec.total) > 0)) {
      tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'Не указана сумма — открой в приложении', show_alert: true });
      return;
    }
    const base = (d.meta && d.meta.money && d.meta.money.base) || 'RUB';
    const cur = rec.cur || base;
    const rate = cur === base ? undefined : (fetchRateGs(cur, base, d) || undefined);
    if (cur !== base && !rate) {
      tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'Нет курса валюты — разбери в приложении', show_alert: true });
      return;
    }
    const by = senderName(cq.from, ppl) || rec.payer || 'Участник';
    const payer = ppl.indexOf(rec.payer) >= 0 ? rec.payer : ppl[0];
    const noteLines = [];
    if (rec.items && rec.items.length > 1) {
      rec.items.forEach(function (it) { noteLines.push('• ' + it.name + ' — ' + fmtCurGs(it.price, cur)); });
    }
    if (rec.note) noteLines.push(rec.note);
    const now = Date.now(), eid = genUid();
    const recItems = Array.isArray(rec.items) && rec.items.length ? rec.items.map(function (it) {
      return cleanObj({ id: it.id, name: it.name, orig: it.orig || undefined, qty: it.qty > 1 ? it.qty : undefined, price: Number(it.price) || 0, who: ppl });
    }) : [];
    const receiptObj = recItems.length ? cleanObj({
      items: recItems, source: rec.source || 'photo', fileId: rec.fileId || undefined,
      tax: rec.tax || undefined, discount: rec.discount || undefined
    }) : undefined;
    const exp = cleanObj({
      kind: 'exp',
      title: rec.title || 'Чек',
      cat: rec.cat || 'food',
      amount: Number(rec.total),
      cur: cur,
      rate: rate,
      payer: payer,
      ppl: ppl,
      date: rec.date || Utilities.formatDate(new Date(now), 'UTC', 'yyyy-MM-dd'),
      note: noteLines.join('\n') || undefined,
      files: rec.files || undefined,
      receipt: receiptObj,
      createdAt: now,
      createdBy: by,
      updatedAt: now,
      updatedBy: by
    });
    fbPut(trip, 'expenses/' + eid, exp);
    fbDel(trip, 'inbox/' + rid);
    fbLog(trip, by, [{ sec: 'expenses', id: eid, op: 'add', t: exp.title + ', ' + fmtCurGs(exp.amount, cur), d: dayTxt(exp.date) }]);
    tg('editMessageText', {
      chat_id: chat, message_id: msg.message_id, parse_mode: 'HTML',
      text: '✅ <b>Записано в расходы на всех поровну!</b>\n' + escH(exp.title) + ' · <b>' + escH(fmtCurGs(exp.amount, cur)) + '</b> <i>(' + dayTxt(exp.date) + ' · платил ' + escH(payer) + ')</i>'
    });
    tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'Добавлено в расходы ✓' });
  }
}
function parseReceiptApi(req) {
  if (!req || !TRIP_RE.test(req.t || '') || !FILE_RE.test(req.f || '')) return { ok: false, error: 'bad_request' };
  let b64 = '', mime = 'image/jpeg';
  if (req.b64 && typeof req.b64 === 'string' && req.b64.length > 100 && req.b64.length < 2500000) {
    b64 = req.b64;
    mime = /^image\/(jpe?g|png|webp)$/.test(String(req.mime || '')) ? String(req.mime) : 'image/jpeg';
  } else {
    const fObj = getJson(DB + '/trips/' + req.t + '/files/' + req.f + '.json');
    if (!fObj || !fObj.data) return { ok: false, error: 'not_found' };
    const m = /^data:([^;]+);base64,(.+)$/.exec(String(fObj.data));
    if (!m) return { ok: false, error: 'bad_file' };
    mime = m[1]; b64 = m[2];
  }
  let day = /^\d{4}-\d\d-\d\d$/.test(String(req.day || '')) ? String(req.day) : '';
  let curHint = /^[A-Z]{3}$/.test(String(req.cur || '').toUpperCase()) ? String(req.cur).toUpperCase() : '';
  let d = null;
  if (!day || !curHint) {
    d = tripData(req.t);
    if (!d.meta) return { ok: false, error: 'not_found' };
    const z = zones(d), loc = tripLocalNow(d, z, Date.now()); z.flush();
    if (!day) day = loc.day;
    if (!curHint) curHint = tripCurOn(d, day);
  }
  const parsed = parseReceiptWithGemini(b64, mime, String(req.cap || ''), d, day, curHint);
  if (!parsed) {
    if (req.rid && FILE_RE.test(req.rid)) fbPatch(req.t, 'inbox/' + req.rid, { status: 'failed', updatedAt: Date.now() });
    return { ok: false, error: 'parse_failed' };
  }
  if (req.rid && FILE_RE.test(req.rid)) {
    const patch = cleanObj({
      title: parsed.title, date: parsed.date, cur: parsed.cur, total: parsed.total,
      tax: parsed.tax || undefined, discount: parsed.discount || undefined,
      cat: parsed.cat, items: parsed.items, status: 'ready', updatedAt: Date.now()
    });
    fbPatch(req.t, 'inbox/' + req.rid, patch);
  }
  return { ok: true, parsed: parsed };
}

// Проверка приветствия без отправки: картинка открывается с сайта, текст влезает в подпись к фото (до 1024 знаков).
function checkHello() {
  let pic = 'нет ответа';
  try { const r = UrlFetchApp.fetch(HELLO_PIC, { muteHttpExceptions: true }); pic = r.getResponseCode() + ', ' + r.getBlob().getBytes().length + ' байт, ' + r.getBlob().getContentType(); } catch (err) {}
  console.log('картинка: ' + pic);
  console.log('подпись: ' + HELLO.length + ' знаков из 1024; описание бота: ' + BOT_DESCRIPTION.length + ' из 512; подпись в профиле: ' + BOT_ABOUT.length + ' из 120');
}

// Включить ответы бота. Запускается вручную в редакторе, как и функции оформления.
function setupHook() {
  const props = PropertiesService.getScriptProperties();
  let secret = props.getProperty('HOOK_SECRET');
  if (!secret) { secret = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, ''); props.setProperty('HOOK_SECRET', secret); }
  // старые неотвеченные «Запустить» сбрасываем, чтобы бот не ответил на них разом
  show('приём сообщений', tg('setWebhook', { url: EXEC_URL + '?hook=' + secret, allowed_updates: JSON.stringify(['message', 'callback_query']), drop_pending_updates: 'true' }));
  show('команды', tg('setMyCommands', { commands: JSON.stringify([
    { command: 'cash', description: 'Записать чек наличкой в неразобранное' },
    { command: 'inbox', description: 'Неразобранные чеки' },
    { command: 'route', description: 'Ближайшие города маршрута (/route all — весь)' },
    { command: 'next', description: 'Ближайшие перелёты и заселения' },
    { command: 'flights', description: 'Статус и задержки ближайших рейсов' },
    { command: 'today', description: 'Что запланировано сегодня' },
    { command: 'notify', description: 'Какие уведомления придут следующими' },
    { command: 'debts', description: 'Кто кому сколько должен' },
    { command: 'offline', description: 'Как сделать приложение офлайн' },
    { command: 'trip', description: 'Открыть поездку' },
    { command: 'connect', description: 'Привязать чат к поездке' }
  ]) }));
}

// Выключить ответы бота.
function removeHook() {
  show('приём сообщений выключен', tg('deleteWebhook', { drop_pending_updates: 'true' }));
  show('команды убраны', tg('deleteMyCommands', {}));
}

/* ---------------- напоминания ----------------
 * Каждый участник сам включает напоминания в приложении (экран «Напоминания»). Настройки лежат в свойствах
 * скрипта: ключ n:<id поездки>, внутри по номеру пользователя Telegram: имя в поездке, о чём и когда напоминать.
 * Раз в 10 минут срабатывает tick (триггер по времени): читает поездки, где кто-то подписан, и шлёт то, чему пришло время.
 * Время в билетах местное, поэтому для каждого события берём часовой пояс его города.
 */
const KINDS = ['go', 'stay', 'plan', 'todo', 'edit', 'inbox'];   // выезды; жильё; места и планы дня; не куплено; правки других; неразобранные чеки
const LEADS = ['eve', 'morn', 'h3', 'h1'];      // накануне в 20:00; утром в 08:00; за 3 часа; за час
const MAX_TRIPS = 400, MAX_SUBS = 40;
const GO = { plane: ['✈️', 'вылет'], train: ['🚆', 'поезд'], ferry: ['⛴️', 'паром'], bus: ['🚌', 'автобус'], transfer: ['🚐', 'трансфер'], other: ['🚕', 'выезд'] };
const PCAT = { food: '🍜', sight: '🏛', beach: '🏖', nature: '🌿', cafe: '☕️', bar: '🍸', shop: '🛍', activity: '🎢', other: '📍' };
const PKIND_IC = { do: '🎯', note: '📝', link: '🔗' };
const LEAD_TXT = { eve: 'Завтра', morn: 'Сегодня', h3: 'Через 3 часа', h1: 'Через час' };
const MON = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
const SEC_TXT = { stops: 'маршрут', stays: 'жильё', transport: 'билет', places: 'место', notes: 'заметка', todo: 'дело', options: 'вариант', meta: 'поездка', expenses: 'трата', plans: 'план дня', inbox: 'чек' };
function cleanIb(x) {
  x = x && typeof x === 'object' ? x : {};
  const d = [1, 2, 3].indexOf(Number(x.d)) >= 0 ? Number(x.d) : 1;
  const rawT = Array.isArray(x.t) ? x.t : [];
  const out = [], seen = {};
  rawT.forEach(function (v) {
    const m = /^(\d{1,2}):(\d\d)$/.exec(String(v || '').trim());
    if (!m) return;
    const hh = Number(m[1]), mm = Number(m[2]);
    if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return;
    const s = (hh < 10 ? '0' : '') + hh + ':' + m[2];
    if (!seen[s] && out.length < 3) { seen[s] = 1; out.push(s); }
  });
  if (!out.length) out.push('21:00');
  out.sort();
  return { d: d, t: out };
}
function effKinds(sub, isGroup) {
  const k = (sub && Array.isArray(sub.k)) ? sub.k.slice() : [];
  if ((!sub || !sub.v) && k.indexOf('plan') < 0 && (k.indexOf('go') >= 0 || k.indexOf('stay') >= 0)) k.push('plan');
  if (isGroup && (!sub || (sub.v || 0) < 3) && k.indexOf('inbox') < 0) k.push('inbox');
  return k;
}

function props() { return PropertiesService.getScriptProperties(); }
function subsLoad(trip) { try { return JSON.parse(props().getProperty('n:' + trip)) || { u: {} }; } catch (err) { return { u: {} }; } }
function subsSave(trip, st) { if (Object.keys(st.u || {}).length || st.g) props().setProperty('n:' + trip, JSON.stringify(st)); else props().deleteProperty('n:' + trip); }

// Кто прислал запрос: номер пользователя из подписанных данных Telegram.
function whoIs(req) {
  const token = getToken();
  if (!token) return { error: 'no_token' };
  if (!req || !TRIP_RE.test(req.t || '')) return { error: 'bad_request' };
  const f = verify(req.initData, token);
  if (!f || Math.abs(Date.now() / 1000 - Number(f.auth_date)) > MAX_AGE) return { error: 'auth' };
  let u; try { u = JSON.parse(f.user); } catch (err) { u = null; }
  return u && u.id ? { id: String(u.id) } : { error: 'auth' };
}

// Данные поездки, нужные для напоминаний (без файлов и прочего).
function tripData(trip) {
  const secs = ['meta', 'stops', 'transport', 'stays', 'places', 'plans'];
  const rs = UrlFetchApp.fetchAll(secs.map(function (x) { return { url: DB + '/trips/' + trip + '/' + x + '.json', muteHttpExceptions: true }; }));
  const d = {};
  secs.forEach(function (x, i) { d[x] = rs[i].getResponseCode() === 200 ? JSON.parse(rs[i].getContentText()) : null; });
  ['stops', 'transport', 'stays', 'places', 'plans'].forEach(function (x) { d[x] = d[x] || {}; });
  return d;
}

/* --- часовые пояса --- */
function cityOf(s) { return String(s || '').split(',')[0].replace(/\(.*?\)/g, '').trim(); }
function norm(s) { return cityOf(s).toLowerCase(); }
function getJson(url) { try { const r = UrlFetchApp.fetch(url, { muteHttpExceptions: true }); return r.getResponseCode() === 200 ? JSON.parse(r.getContentText()) : null; } catch (err) { return null; } }
function tzByCoord(lat, lng) {
  const j = getJson('https://api.open-meteo.com/v1/forecast?latitude=' + (+lat).toFixed(3) + '&longitude=' + (+lng).toFixed(3) + '&timezone=auto&forecast_days=1&daily=sunrise');
  return j && j.timezone ? j.timezone : '';
}
// По названию ищем осторожно: «Бали» есть и в Индии. Если страна известна, берём только совпадение по стране.
function tzByName(city, country) {
  const j = getJson('https://geocoding-api.open-meteo.com/v1/search?count=10&language=ru&name=' + encodeURIComponent(cityOf(city)));
  let rs = j && j.results ? j.results.filter(function (x) { return x.timezone; }) : [];
  if (country) rs = rs.filter(function (x) { return String(x.country || '').toLowerCase() === String(country).trim().toLowerCase(); });
  rs.sort(function (a, b) { return (b.population || 0) - (a.population || 0); });
  return rs.length ? rs[0].timezone : '';
}
// Возвращает функцию «пояс места на дату». Найденные пояса запоминаются в свойстве tz, чтобы не спрашивать каждый раз.
function zones(d) {
  let cache; try { cache = JSON.parse(props().getProperty('tz')) || {}; } catch (err) { cache = {}; }
  let dirty = false;
  const memo = function (key, find) { if (!cache[key]) { const v = find(); if (v) { cache[key] = v; dirty = true; } } return cache[key] || ''; };
  const byCoord = function (lat, lng) { return memo('c:' + (+lat).toFixed(2) + ',' + (+lng).toFixed(2), function () { return tzByCoord(lat, lng); }); };
  const byName = function (city, country) { return memo('n:' + String(country || '').trim().toLowerCase() + '|' + norm(city), function () { return tzByName(city, country); }); };
  const stops = Object.keys(d.stops).map(function (k) { return d.stops[k]; }).filter(function (x) { return x && x.city; })
    .sort(function (a, b) { return String(a.from || '').localeCompare(String(b.from || '')); });
  // остановка: свои координаты → такая же остановка с координатами → название и страна → ближайшая по маршруту в той же стране → просто ближайшая
  const tz = stops.map(function (x) { return x.lat != null && x.lng != null ? byCoord(x.lat, x.lng) : ''; });
  stops.forEach(function (x, i) { if (!tz[i]) { const j = stops.findIndex(function (y, k) { return tz[k] && norm(y.city) === norm(x.city); }); if (j >= 0) tz[i] = tz[j]; } });
  stops.forEach(function (x, i) { if (!tz[i] && x.country) tz[i] = byName(x.city, x.country); });
  const near = function (i, same) {
    for (let k = 1; k < stops.length; k++) for (const j of [i - k, i + k])
      if (stops[j] && tz[j] && (!same || String(stops[j].country || '').toLowerCase() === String(stops[i].country || '').toLowerCase())) return tz[j];
    return '';
  };
  stops.forEach(function (x, i) { if (!tz[i]) tz[i] = near(i, true) || near(i, false); });
  const on = function (date) { return stops.findIndex(function (x, k) { return tz[k] && date && String(x.from) <= date && date <= String(x.to); }); };
  return {
    of: function (place, date) {
      const c = norm(place);
      let i = stops.findIndex(function (x, k) { return tz[k] && norm(x.city) === c && date && String(x.from) <= date && date <= String(x.to); });
      if (i < 0) i = stops.findIndex(function (x, k) { return tz[k] && norm(x.city) === c; });
      if (i >= 0) return tz[i];
      const t = c ? byName(place, '') : '';       // город вне маршрута, например откуда вылетаем из дома
      if (t) return t;
      i = on(date);
      return i >= 0 ? tz[i] : (tz.filter(Boolean)[0] || 'Europe/Moscow');
    },
    flush: function () { if (dirty) { props().setProperty('tz', JSON.stringify(cache)); dirty = false; } },
  };
}
function tzOffsetMin(tz, ms) { const z = Utilities.formatDate(new Date(ms), tz, 'Z'); return (z.charAt(0) === '-' ? -1 : 1) * (Number(z.slice(1, 3)) * 60 + Number(z.slice(3, 5))); }
// Местное время 'ГГГГ-ММ-ДДTЧЧ:ММ' в поясе tz → момент времени (мс).
function localToUtc(s, tz) {
  const m = /^(\d{4})-(\d\d)-(\d\d)(?:T(\d\d):(\d\d))?/.exec(String(s)); if (!m) return NaN;
  const g = Date.UTC(+m[1], m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0));
  const t = g - tzOffsetMin(tz, g) * 60000;
  return g - tzOffsetMin(tz, t) * 60000;
}
function dayAdd(d, n) { const m = /^(\d{4})-(\d\d)-(\d\d)/.exec(d); return new Date(Date.UTC(+m[1], m[2] - 1, +m[3] + n)).toISOString().slice(0, 10); }
function dayTxt(d) { const m = /^(\d{4})-(\d\d)-(\d\d)/.exec(d); return m ? Number(m[3]) + ' ' + MON[m[2] - 1] : ''; }
function whenTxt(ms, tz) { const p = Utilities.formatDate(new Date(ms), tz, 'd|M|HH:mm').split('|'); return p[0] + ' ' + MON[p[1] - 1] + ', ' + p[2]; }

/* --- что и когда напомнить одному участнику --- */
function remindersFor(d, sub, zone) {
  const out = [], seen = {}, k = sub.k || [], l = sub.l || [];
  const mine = function (x) { return !sub.n || !x.who || !x.who.length || x.who.indexOf(sub.n) >= 0; };
  const add = function (key, at, tz, text, rank, day) { if (!isNaN(at) && !seen[key]) { seen[key] = 1; out.push({ at: at, tz: tz, text: text, rank: rank, day: day || '' }); } };
  Object.keys(d.transport).forEach(function (id) {
    const t = d.transport[id]; if (!t || !t.depart || !mine(t)) return;
    const date = String(t.depart).slice(0, 10), time = String(t.depart).length > 10 ? String(t.depart).slice(11, 16) : '';
    if (!/^\d{4}-\d\d-\d\d$/.test(date)) return;
    const tz = zone.of(t.from, date), g = GO[t.type] || GO.other, route = (t.from || '?') + ' → ' + (t.to || '?');
    const same = date + '|' + norm(t.from) + '|' + norm(t.to) + '|' + time;   // один и тот же рейс могли записать дважды
    if (t.status === 'todo') {
      if (k.indexOf('todo') < 0) return;
      [[7, 'Через неделю'], [2, 'Послезавтра']].forEach(function (p) {
        add('todo|' + same + '|' + p[0], localToUtc(dayAdd(date, -p[0]) + 'T10:00', tz), tz,
          '🔎 ' + p[1] + ' ' + g[1] + ': ' + cityOf(t.from) + ' → ' + cityOf(t.to) + ' (' + dayTxt(date) + '). Билет ещё не куплен.', 4, date);
      });
      return;
    }
    if (k.indexOf('go') < 0) return;
    const code = (t.pnrs && sub.n && t.pnrs[sub.n]) || t.confirmation;
    const dep = time ? localToUtc(date + 'T' + time, tz) : NaN;
    const arr = t.arrive && String(t.arrive).length > 10 ? String(t.arrive).slice(11, 16) : '';
    l.forEach(function (lead) {
      let at, lbl = LEAD_TXT[lead];
      if (lead === 'eve') at = localToUtc(dayAdd(date, -1) + 'T20:00', tz);
      else if (lead === 'morn') { if (time && time < '09:00') return; at = localToUtc(date + 'T08:00', tz); } // ранний выезд: утреннее пришло бы слишком поздно
      else {
        const cm = /^(m|h|d)(\d{1,3})$/.exec(lead); if (!cm) return;
        const n = Number(cm[2]);
        if (cm[1] === 'm') { if (!time) return; at = dep - n * 60000; lbl = 'Через ' + n + ' мин'; }
        else if (cm[1] === 'h') { if (!time) return; at = dep - n * 3600000; lbl = lbl || ('Через ' + n + ' ' + plur(n, 'час', 'часа', 'часов')); }
        else { at = localToUtc(dayAdd(date, -n) + 'T10:00', tz); lbl = 'Через ' + n + ' ' + plur(n, 'день', 'дня', 'дней'); }
      }
      const lines = [g[0] + ' ' + lbl + ' ' + g[1] + (t.number ? ' ' + t.number : '') + (time ? ' в ' + time : ''), route];
      if (arr) lines.push('Прибытие в ' + arr);
      if (code) lines.push('Бронь: ' + code);
      add('go|' + same + '|' + lead, at, tz, lines.join('\n'), 2, date);
    });
  });
  Object.keys(d.stays).forEach(function (id) {
    const x = d.stays[id]; if (!x || !/^\d{4}-\d\d-\d\d$/.test(String(x.checkin || ''))) return;
    if (!mine(x.who && x.who.length ? x : { who: stopWho(d, x.city, x.checkin) })) return;
    const tz = zone.of(x.city, x.checkin), name = x.name || 'жильё', where = x.city ? ', ' + x.city : '';
    if (x.status === 'todo') {
      if (k.indexOf('todo') < 0) return;
      [[7, 'Через неделю'], [2, 'Послезавтра']].forEach(function (p) {
        add('todo|s|' + id + '|' + p[0], localToUtc(dayAdd(x.checkin, -p[0]) + 'T10:00', tz), tz,
          '🔎 ' + p[1] + ' заселение' + (x.city ? ': ' + x.city : '') + ' (' + dayTxt(x.checkin) + '). Жильё ещё не забронировано.', 4, x.checkin);
      });
      return;
    }
    if (k.indexOf('stay') < 0) return;
    const more = (x.address ? '\nАдрес: ' + x.address : '') + (x.confirmation ? '\nБронь: ' + x.confirmation : '');
    const outDay = /^\d{4}-\d\d-\d\d$/.test(String(x.checkout || '')) ? x.checkout : '';
    if (l.indexOf('eve') >= 0) {
      add('in|' + id + '|eve', localToUtc(dayAdd(x.checkin, -1) + 'T20:00', tz), tz, '🏨 Завтра заселение: ' + name + where + more, 3, x.checkin);
      if (outDay) add('out|' + id + '|eve', localToUtc(dayAdd(outDay, -1) + 'T20:00', tz), tz, '🧳 Завтра выезд из жилья: ' + name + where, 1, outDay);
    }
    if (l.indexOf('morn') >= 0) {
      add('in|' + id + '|morn', localToUtc(x.checkin + 'T08:00', tz), tz, '🏨 Сегодня заселение: ' + name + where + more, 3, x.checkin);
      if (outDay) add('out|' + id + '|morn', localToUtc(outDay + 'T08:00', tz), tz, '🧳 Сегодня выезд из жилья: ' + name + where, 1, outDay);
    }
    l.forEach(function (lead) {
      const dm = /^d(\d{1,2})$/.exec(lead); if (!dm) return;
      const n = Number(dm[1]);
      add('in|' + id + '|' + lead, localToUtc(dayAdd(x.checkin, -n) + 'T10:00', tz), tz, '🏨 Через ' + n + ' ' + plur(n, 'день', 'дня', 'дней') + ' заселение: ' + name + where + more, 3, x.checkin);
    });
  });
  // Места по датам, планы дня и подсказки «куда сходить в городе»
  if (effKinds(sub).indexOf('plan') >= 0) {
    const byDay = {}, byCity = {}, introDays = {};
    const myStops = Object.keys(d.stops || {}).map(function (sid) { return d.stops[sid]; })
      .filter(function (s) { return s && s.city && mine(s); })
      .sort(function (a, b) { return String(a.from || '').localeCompare(String(b.from || '')); });
    const cityOnDay = function (day) {
      const hit = myStops.filter(function (s) { return s.from && s.from <= day && (!s.to || day <= s.to); }).pop();
      return hit ? hit.city : '';
    };
    Object.keys(d.places || {}).forEach(function (id) {
      const p = d.places[id]; if (!p || p.done || !p.name) return;
      const ic = PCAT[p.cat] || '📍';
      if (p.day && /^\d{4}-\d\d-\d\d$/.test(String(p.day))) {
        const who = stopWho(d, p.city, p.day);
        if (who && !mine({ who: who })) return;
        const tm = /^\d\d:\d\d$/.test(String(p.time || '')) ? String(p.time) : '';
        (byDay[p.day] = byDay[p.day] || []).push({ id: 'p:' + id, ic: ic, title: p.name, city: p.city || '', time: tm, note: p.notes || '', link: p.link || '' });
      } else if (p.city) {
        const ck = norm(p.city);
        (byCity[ck] = byCity[ck] || []).push({ ic: ic, title: p.name });
      }
    });
    Object.keys(d.plans || {}).forEach(function (id) {
      const p = d.plans[id]; if (!p || !p.day || !/^\d{4}-\d\d-\d\d$/.test(String(p.day))) return;
      const txt = p.text || p.link || ''; if (!txt) return;
      const tm = /^\d\d:\d\d$/.test(String(p.time || '')) ? String(p.time) : '';
      (byDay[p.day] = byDay[p.day] || []).push({ id: 'd:' + id, ic: PKIND_IC[p.kind] || '🎯', title: String(txt).slice(0, 110), city: cityOnDay(p.day), time: tm, note: '', link: p.text && p.link ? p.link : '' });
    });
    myStops.forEach(function (s) {
      if (!s.from || !/^\d{4}-\d\d-\d\d$/.test(String(s.from))) return;
      const ck = norm(s.city);
      if ((byCity[ck] || []).length && !introDays[s.from]) introDays[s.from] = s.city;
    });
    const allDays = {};
    Object.keys(byDay).forEach(function (day) { allDays[day] = 1; });
    Object.keys(introDays).forEach(function (day) { allDays[day] = 1; });
    Object.keys(allDays).sort().forEach(function (day) {
      const items = (byDay[day] || []).sort(function (a, b) { return (a.time || '99:99').localeCompare(b.time || '99:99'); });
      const city = (items[0] && items[0].city) || introDays[day] || cityOnDay(day);
      const ideas = city ? (byCity[norm(city)] || []).slice(0, 5) : [];
      const tz = zone.of(city, day);
      const where = city ? ' в ' + city : '';
      const fmtIt = function (x) { return '• ' + (x.time ? x.time + ' · ' : '') + x.ic + ' ' + x.title; };
      if (l.indexOf('morn') >= 0 && (items.length || (introDays[day] && ideas.length))) {
        const lines = [];
        if (items.length) {
          lines.push('📍 Сегодня' + where + ' (' + dayTxt(day) + '):');
          items.slice(0, 8).forEach(function (x) { lines.push(fmtIt(x)); });
          if (ideas.length) {
            lines.push('', 'Куда ещё заглянуть' + where + ':');
            ideas.slice(0, 4).forEach(function (x) { lines.push('• ' + x.ic + ' ' + x.title); });
          }
        } else {
          lines.push('📍 Места в ' + city + ' (куда заглянуть):');
          ideas.forEach(function (x) { lines.push('• ' + x.ic + ' ' + x.title); });
        }
        add('plan|' + day + '|morn', localToUtc(day + 'T08:00', tz), tz, lines.join('\n'), 5, day);
      }
      if (l.indexOf('eve') >= 0 && items.length) {
        const lines = ['📍 Завтра' + where + ' (' + dayTxt(day) + '):'];
        items.slice(0, 8).forEach(function (x) { lines.push(fmtIt(x)); });
        add('plan|' + day + '|eve', localToUtc(dayAdd(day, -1) + 'T20:00', tz), tz, lines.join('\n'), 5, day);
      }
      l.forEach(function (lead) {
        const dm = /^d(\d{1,2})$/.exec(lead);
        if (dm && items.length) {
          const n = Number(dm[1]);
          add('plan|' + day + '|' + lead, localToUtc(dayAdd(day, -n) + 'T10:00', tz), tz,
            '📍 Через ' + n + ' ' + plur(n, 'день', 'дня', 'дней') + where + ' (' + dayTxt(day) + '): ' + items[0].ic + ' ' + items[0].title + (items.length > 1 ? ' и ещё ' + (items.length - 1) : ''), 5, day);
          return;
        }
        const cm = /^(m|h)(\d{1,3})$/.exec(lead);
        if (!cm) return;
        const n = Number(cm[2]);
        const lbl = LEAD_TXT[lead] || (cm[1] === 'm' ? 'Через ' + n + ' мин' : 'Через ' + n + ' ' + plur(n, 'час', 'часа', 'часов'));
        items.forEach(function (x) {
          if (!x.time) return;
          const evMs = localToUtc(day + 'T' + x.time, tz);
          const at = cm[1] === 'm' ? evMs - n * 60000 : evMs - n * 3600000;
          const lines = [x.ic + ' ' + lbl + ' (' + x.time + '): ' + x.title + (x.city ? ' · ' + x.city : '')];
          if (x.note) lines.push(String(x.note).slice(0, 140));
          if (x.link) lines.push(x.link);
          add('pev|' + x.id + '|' + lead, at, tz, lines.join('\n'), 2, day);
        });
      });
    });
  }
  out.sort(function (a, b) { return a.at - b.at || a.rank - b.rank; });
  return out;
}
// Кто по маршруту в этом городе на эту дату (у жилья участники часто не отмечены).
function stopWho(d, city, date) {
  const c = norm(city), ss = Object.keys(d.stops).map(function (k) { return d.stops[k]; }).filter(function (x) { return x && norm(x.city) === c; });
  const hit = ss.filter(function (x) { return String(x.from) <= date && date <= String(x.to); })[0] || ss[0];
  return hit && hit.who && hit.who.length ? hit.who : null;
}
function nextList(list, now, n) {
  return list.filter(function (r) { return r.at > now; }).slice(0, n).map(function (r) { return { when: whenTxt(r.at, r.tz), text: r.text.split('\n')[0] }; });
}
function pushMsg(chat, trip, text, day, isHtml) {
  const row = day && /^\d{4}-\d\d-\d\d$/.test(day)
    ? [{ text: '📅 Открыть ' + dayTxt(day), web_app: { url: SITE + '?t=' + trip + '&d=' + day } }, { text: '🧭 Поездка', web_app: { url: SITE + '?t=' + trip } }]
    : [{ text: '🧭 Открыть поездку', web_app: { url: SITE + '?t=' + trip } }];
  const p = { chat_id: chat, text: text.slice(0, 3900), reply_markup: JSON.stringify({ inline_keyboard: [row] }) };
  if (isHtml) p.parse_mode = 'HTML';
  return tg('sendMessage', p);
}
function cleanLeads(arr) {
  const out = [], seen = {};
  (arr || []).forEach(function (v) {
    v = String(v || '');
    if (seen[v]) return;
    if (LEADS.indexOf(v) >= 0) { seen[v] = 1; out.push(v); return; }
    const m = /^(m|h|d)(\d{1,3})$/.exec(v); if (!m) return;
    const n = Number(m[2]);
    if ((m[1] === 'm' && n >= 5 && n <= 180) || (m[1] === 'h' && n >= 1 && n <= 72) || (m[1] === 'd' && n >= 1 && n <= 14)) {
      if (out.length < 10) { seen[v] = 1; out.push(v); }
    }
  });
  return out;
}
function cleanSub(x) {
  x = x || {};
  return { on: 1, v: 3, n: String(x.n || '').slice(0, 40), k: KINDS.filter(function (v) { return (x.k || []).indexOf(v) >= 0; }), l: cleanLeads(x.l), ib: cleanIb(x.ib) };
}

/* --- запросы из приложения --- */
function notifyGet(req) {
  const w = whoIs(req); if (w.error) return { ok: false, error: w.error };
  const st = subsLoad(req.t), sub = st.u[w.id];
  const group = st.g ? { title: st.g.title || 'Чат поездки', k: effKinds(st.g, true), l: st.g.l || [], ib: cleanIb(st.g.ib) } : null;
  if (!sub) return { ok: true, s: null, next: [], group: group };
  const ek = effKinds(sub, false);
  let next = [];
  try { const d = tripData(req.t), z = zones(d); next = nextList(remindersFor(d, Object.assign({}, sub, { k: ek }), z), Date.now(), 4); z.flush(); } catch (err) { /* настройки отдаём и без списка */ }
  return { ok: true, s: { on: 1, n: sub.n, k: ek, l: sub.l, ib: cleanIb(sub.ib), blocked: sub.b ? 1 : 0 }, next: next, group: group };
}
function groupSet(req) {
  const w = whoIs(req); if (w.error) return { ok: false, error: w.error };
  const st = subsLoad(req.t);
  if (!st.g) return { ok: true, group: null };
  if (req.off) {
    props().deleteProperty('g:' + st.g.id);
    delete st.g;
    subsSave(req.t, st);
    return { ok: true, group: null };
  }
  st.g.k = KINDS.filter(function (v) { return (req.k || []).indexOf(v) >= 0; });
  st.g.l = cleanLeads(req.l || st.g.l || ['eve', 'morn', 'h3']);
  st.g.ib = cleanIb(req.ib || st.g.ib);
  st.g.v = 3;
  st.nx = 0;
  subsSave(req.t, st);
  return { ok: true, group: { title: st.g.title || 'Чат поездки', k: st.g.k, l: st.g.l, ib: st.g.ib } };
}
function notifySet(req) {
  const w = whoIs(req); if (w.error) return { ok: false, error: w.error };
  const st = subsLoad(req.t), had = st.u[w.id];
  if (!req.s || !req.s.on) {                       // выключить
    if (had) { delete st.u[w.id]; subsSave(req.t, st); }
    return { ok: true, s: null, next: [] };
  }
  const sub = cleanSub(req.s);
  let d; try { d = tripData(req.t); } catch (err) { return { ok: false, error: 'db' }; }
  if (!d.meta) return { ok: false, error: 'not_found' };
  if (!had) {
    if (Object.keys(st.u).length >= MAX_SUBS) return { ok: false, error: 'full' };
    if (!Object.keys(st.u).length && Object.keys(props().getProperties()).filter(function (key) { return key.slice(0, 2) === 'n:'; }).length >= MAX_TRIPS) return { ok: false, error: 'full' };
  }
  const z = zones(d), next = nextList(remindersFor(d, sub, z), Date.now(), 4); z.flush();
  let msg = 0;
  if (!had || had.b) {                             // первое включение: сообщение заодно проверяет, что бот может писать
    const first = next[0] ? '\n\nБлижайшее: ' + next[0].when + '\n' + next[0].text : '\n\nПока напоминать не о чем: появятся билеты и жильё, и я напишу.';
    const j = pushMsg(w.id, req.t, '🔔 Напоминания включены: «' + (d.meta.title || 'Поездка') + '».' + first);
    if (!j.ok) return { ok: false, error: j.error_code === 403 ? 'write' : 'telegram' };
    msg = 1;
  }
  st.u[w.id] = sub;
  if (st.lg == null) st.lg = Date.now();           // изменения считаем с этого момента, а не за всю историю
  st.nx = 0;                                       // пересчитать при ближайшей проверке
  subsSave(req.t, st);
  return { ok: true, s: { on: 1, n: sub.n, k: sub.k, l: sub.l, ib: sub.ib, blocked: 0 }, next: next, msg: msg };
}

/* --- проверка по расписанию --- */
function tick() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;
  try {
    const all = props().getProperties(), now = Date.now();
    props().setProperty('tick', String(now));
    Object.keys(all).forEach(function (key) {
      if (key.slice(0, 2) !== 'n:') return;
      let st; try { st = JSON.parse(all[key]); } catch (err) { return; }
      if (!st || (!st.u && !st.g) || (st.nx && now < st.nx)) return;
      try { tickTrip(key.slice(2), st, now); } catch (err) { /* одна поездка не должна мешать остальным */ }
    });
  } finally { lock.releaseLock(); }
}
const EDIT_FL = {
  city: 'город', country: 'страна', from: 'приезд', to: 'отъезд', who: 'кто', checkin: 'заезд', checkout: 'выезд', status: 'статус',
  name: 'название', link: 'ссылка', address: 'адрес', confirmation: 'бронь', price: 'цена', paid: 'оплата', phone: 'телефон',
  notes: 'заметки', type: 'тип', depart: 'вылет/выезд', arrive: 'прибытие', number: 'рейс', carrier: 'перевозчик', seats: 'места',
  pnrs: 'коды брони', files: 'файлы', lat: 'координаты', mapUrl: 'карта', text: 'текст', url: 'ссылка', day: 'день', time: 'время',
  cat: 'категория', done: 'сделано', title: 'название', start: 'начало', end: 'конец', people: 'участники', note: 'комментарий',
  payer: 'кто платил', recv: 'кому', ppl: 'за кого', amount: 'сумма', cur: 'валюта', rate: 'курс', split: 'деление', parts: 'доли',
  date: 'дата', docDate: 'дата документа', kind: 'вид', money: 'настройки расходов'
};
const EDIT_CAT = { food: 'еда', home: 'жильё', move: 'транспорт', fun: 'развлечения', shop: 'покупки', other: 'другое' };
const EDIT_KIND = { exp: 'трата', tr: 'перевод', inc: 'доход' };
const EDIT_SPLIT = { eq: 'поровну', sh: 'по долям', ex: 'по суммам', pc: 'по %' };
const EDIT_PAID = { yes: 'оплачено', part: 'частично', later: 'на месте', no: 'не оплачено' };
const EDIT_TYPE = { plane: 'самолёт', train: 'поезд', ferry: 'паром', bus: 'автобус', transfer: 'трансфер', other: 'другое' };
function fmtEditNum(v, maxDec) {
  const n = Number(v); if (!isFinite(n)) return String(v);
  const s = n.toFixed(maxDec != null ? maxDec : 2).replace(/\.?0+$/, '');
  const p = s.split('.');
  p[0] = p[0].replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return p.length > 1 ? p[0] + ',' + p[1] : p[0];
}
function fmtEditVal(k, v, sec) {
  if (sec === 'expenses') {
    if (k === 'split') return EDIT_SPLIT[v] || 'поровну';
    if (k === 'cat' && v != null) return EDIT_CAT[v] || String(v);
    if (k === 'kind' && v != null) return EDIT_KIND[v] || String(v);
    if (k === 'parts' && v != null) return Array.isArray(v) ? v.join(' : ') : Object.keys(v).map(function (x) { return v[x]; }).join(' : ');
    if (k === 'amount' && v != null) return fmtEditNum(v, 2);
    if (k === 'rate' && v != null) return fmtEditNum(v, 4);
  }
  if (k === 'paid') return EDIT_PAID[v] || (v ? String(v) : '—');
  if (v == null || v === '' || (Array.isArray(v) && !v.length)) return k === 'who' ? 'все' : '—';
  if (k === 'status') return v === 'todo' ? (sec === 'transport' ? 'не куплен' : 'ищем') : (sec === 'transport' ? 'куплен' : 'забронировано');
  if (k === 'done') return v ? 'да' : 'нет';
  if (k === 'type') return EDIT_TYPE[v] || String(v);
  if (k === 'files') return (v && typeof v === 'object' ? Object.keys(v).length : 0) + ' шт.';
  if (k === 'pnrs' && v && typeof v === 'object') return Object.keys(v).map(function (p) { return p + ': ' + v[p]; }).join(', ');
  if (Array.isArray(v)) return v.join(', ');
  if (typeof v === 'string' && /^\d{4}-\d\d-\d\d/.test(v)) return dayTxt(v) + (v.length > 10 ? ' ' + v.slice(11, 16) : '');
  if (typeof v === 'string' && /^https?:/.test(v)) return v.replace(/^https?:\/\/(?:www\.)?/i, '').split('/')[0];
  const s = String(v); return s.length > 36 ? s.slice(0, 36) + '…' : s;
}
function fmtEditChange(sec, k, a, b) {
  const lbl = EDIT_FL[k] || k;
  if (k === 'who' || k === 'people' || k === 'ppl') {
    const A = Array.isArray(a) ? a : [], B = Array.isArray(b) ? b : [];
    if (k === 'who' && (!A.length || !B.length)) return lbl + ': ' + fmtEditVal(k, a, sec) + ' → ' + fmtEditVal(k, b, sec);
    const plus = B.filter(function (x) { return A.indexOf(x) < 0; });
    const minus = A.filter(function (x) { return B.indexOf(x) < 0; });
    if (plus.length || minus.length) return lbl + ': ' + plus.map(function (x) { return '+' + x; }).concat(minus.map(function (x) { return '−' + x; })).join(', ');
    return '';
  }
  if (k === 'files') {
    const na = a && typeof a === 'object' ? Object.keys(a).length : 0;
    const nb = b && typeof b === 'object' ? Object.keys(b).length : 0;
    if (nb > na) return 'файлы: +' + (nb - na);
    if (nb < na) return 'файлы: −' + (na - nb);
    return 'файлы обновлены';
  }
  if (k === 'lat') return 'координаты';
  if (k === 'money') {
    const A = (a && typeof a === 'object') ? a : {}, B = (b && typeof b === 'object') ? b : {}, parts = [];
    if ((A.base || '') !== (B.base || '')) parts.push('валюта: ' + (A.base || 'RUB') + ' → ' + (B.base || 'RUB'));
    if (JSON.stringify(A.rates || {}) !== JSON.stringify(B.rates || {})) parts.push('курсы валют');
    if (JSON.stringify(A.families || []) !== JSON.stringify(B.families || [])) parts.push('семья');
    if (JSON.stringify(A.famInvites || []) !== JSON.stringify(B.famInvites || [])) parts.push('приглашение в семью');
    if (JSON.stringify(A.w || {}) !== JSON.stringify(B.w || {})) parts.push('доли по умолчанию');
    return parts.length ? parts.join(', ') : 'настройки расходов';
  }
  if (k === 'text' || k === 'notes' || k === 'note') {
    const sa = String(a || '').trim(), sb = String(b || '').trim();
    if (!sa && sb) return lbl + ': «' + (sb.length > 32 ? sb.slice(0, 32) + '…' : sb) + '»';
    if (sa && !sb) return 'убрали ' + lbl;
    return lbl + (k === 'notes' ? ' обновлены' : ' обновлён');
  }
  return lbl + ': ' + fmtEditVal(k, a, sec) + ' → ' + fmtEditVal(k, b, sec);
}
function editDateTxt(sec, rec, explicitD) {
  if (explicitD) return String(explicitD);
  if (!rec) return '';
  if (sec === 'expenses') return rec.date ? dayTxt(rec.date) : '';
  if (sec === 'stays') return rec.checkin ? dayTxt(rec.checkin) + (rec.checkout && rec.checkout !== rec.checkin ? ' – ' + dayTxt(rec.checkout) : '') : '';
  if (sec === 'stops') return rec.from ? dayTxt(rec.from) + (rec.to && rec.to !== rec.from ? ' – ' + dayTxt(rec.to) : '') : '';
  if (sec === 'transport') return rec.depart ? dayTxt(rec.depart) : '';
  if (sec === 'places') return rec.day ? dayTxt(rec.day) : '';
  if (sec === 'plans') return rec.day ? dayTxt(rec.day) + (rec.time ? ' ' + rec.time : '') : '';
  if (sec === 'notes') return rec.docDate ? dayTxt(rec.docDate) : '';
  return '';
}
function buildEditDigest(d, entries, skipAuthor) {
  const seen = {}, items = [], allPpl = (d.meta && Array.isArray(d.meta.people)) ? d.meta.people : [];
  entries.forEach(function (e) {
    if (skipAuthor && e.by === skipAuthor) return;
    (e.items || []).forEach(function (it) {
      if (!it || !it.sec) return;
      const by = e.by || 'Кто-то', key = by + '|' + it.sec + '|' + (it.id || '');
      let cur = seen[key];
      if (!cur) {
        cur = { by: by, op: it.op, sec: it.sec, id: it.id, t: it.t || '', d: it.d || '', prev: it.prev || null, chMap: {}, chOrder: [], dropped: false };
        seen[key] = cur; items.push(cur);
      } else {
        if (it.t) cur.t = it.t;
        if (it.d) cur.d = it.d;
        if (cur.op === 'add' && it.op === 'del') { cur.dropped = true; return; }
        if (cur.op === 'add' && it.op === 'edit') { /* остаёмся add с актуальным названием и живой записью */ }
        else if (it.op === 'del') cur.op = 'del';
        else if (it.op === 'add') { cur.op = 'add'; cur.dropped = false; cur.chMap = {}; cur.chOrder = []; }
      }
      if (cur.op === 'edit' && Array.isArray(it.ch)) {
        it.ch.forEach(function (c) {
          if (!Array.isArray(c) || c.length < 3 || c[0] === 'lng') return;
          const fk = c[0];
          if (!cur.chMap[fk]) { cur.chMap[fk] = [fk, c[1], c[2]]; cur.chOrder.push(fk); }
          else cur.chMap[fk][2] = c[2];
        });
      }
    });
  });
  const blocks = [];
  items.forEach(function (x) {
    if (x.dropped) return;
    const rec = (d[x.sec] && x.id && d[x.sec][x.id]) || x.prev || null;
    const diffList = [];
    if (x.op === 'edit') {
      x.chOrder.forEach(function (fk) {
        const c = x.chMap[fk];
        if (!c || JSON.stringify(c[1]) === JSON.stringify(c[2])) return;
        const txt = fmtEditChange(x.sec, c[0], c[1], c[2]);
        if (txt) diffList.push(txt);
      });
      if (x.chOrder.length && !diffList.length) return; // всё откатили обратно
    }
    const opIc = x.op === 'add' ? '➕' : x.op === 'del' ? '🗑' : '✏️';
    let title = x.t || '';
    let secName = SEC_TXT[x.sec] || 'запись';
    if (x.sec === 'expenses') {
      if ((rec && rec.kind === 'tr') || /^перевод\b/i.test(title)) {
        secName = 'перевод';
        title = title.replace(/^перевод\s+/i, '');
      } else if (rec && rec.kind === 'inc') {
        secName = 'доход';
      }
    }
    let dt = editDateTxt(x.sec, rec, x.d);
    if (dt && title && title.indexOf(dt) >= 0) dt = '';
    let head = '• <b>' + escH(x.by) + '</b> · ' + opIc + ' ' + escH(secName) + (title ? ' «' + escH(title) + '»' : '') + (dt ? ' <i>(' + escH(dt) + ')</i>' : '');
    let sub = '';
    if (x.op === 'edit' && diffList.length) {
      const shown = diffList.slice(0, 4).join(' · ') + (diffList.length > 4 ? ' · +' + (diffList.length - 4) : '');
      sub = '   ↳ <i>' + escH(shown) + '</i>';
    } else if (x.op === 'add' && rec) {
      if (x.sec === 'expenses' && rec.kind !== 'tr') {
        const ppl = Array.isArray(rec.ppl) ? rec.ppl : [];
        const allIn = allPpl.length > 0 && allPpl.every(function (p) { return ppl.indexOf(p) >= 0; });
        const forTxt = ppl.length ? (allIn ? (rec.kind === 'inc' ? 'на всех' : 'за всех') : (rec.kind === 'inc' ? 'на: ' : 'за: ') + ppl.join(', ')) : '';
        const parts = [rec.payer ? (rec.kind === 'inc' ? 'у ' : 'платил ') + rec.payer : '', forTxt].filter(Boolean);
        if (parts.length) sub = '   ↳ <i>' + escH(parts.join(' · ')) + '</i>';
      } else if (x.sec === 'stays') {
        const parts = [rec.status === 'todo' ? 'ищем' : 'забронировано', rec.price ? String(rec.price) : ''].filter(Boolean);
        if (parts.length) sub = '   ↳ <i>' + escH(parts.join(' · ')) + '</i>';
      } else if (x.sec === 'transport') {
        const parts = [rec.status === 'todo' ? 'не куплен' : 'куплен', rec.number ? 'рейс ' + rec.number : ''].filter(Boolean);
        if (parts.length) sub = '   ↳ <i>' + escH(parts.join(' · ')) + '</i>';
      }
    } else if (x.op === 'del' && rec && x.sec === 'expenses' && rec.payer && rec.kind !== 'tr') {
      sub = '   ↳ <i>было: платил ' + escH(rec.payer) + '</i>';
    }
    blocks.push(sub ? head + '\n' + sub : head);
  });
  if (!blocks.length) return null;
  const header = '✏️ <b>Изменения в «' + escH((d.meta && d.meta.title) || 'Поездка') + '»</b>\n\n';
  const out = [];
  let len = header.length, shownCount = 0;
  for (let i = 0; i < blocks.length && shownCount < 15; i++) {
    if (len + blocks[i].length + 2 > 3450) break;
    out.push(blocks[i]); len += blocks[i].length + 1; shownCount++;
  }
  const rest = blocks.length - shownCount;
  const tail = rest > 0 ? '\n… и ещё ' + rest + ' <i>(подробнее в «🕘 Истории» в приложении)</i>' : '';
  return { text: header + out.join('\n') + tail, count: blocks.length };
}
function tickTrip(trip, st, now) {
  const d = tripData(trip);
  if (!d.meta) { st.miss = (st.miss || 0) + 1; if (st.miss > 20) st.u = {}; st.nx = now + 6 * 3600000; subsSave(trip, st); return; } // поездку удалили
  st.miss = 0;
  const z = zones(d), from = Math.max(st.last || now - 600000, now - 3 * 3600000);   // после простоя старое не досылаем
  let nextDue = Infinity, wantEdits = false, wantInbox = false;
  const ids = Object.keys(st.u || {}).filter(function (id) { return st.u[id] && !st.u[id].b; });
  const say = function (id, text, what, day, isHtml) {
    const j = pushMsg(id, trip, text, day, isHtml);
    console.log(what + ' → Telegram: ' + (j.ok ? 'принято' : 'отказ ' + (j.error_code || '') + ' ' + (j.description || '')));
    if (!j.ok && j.error_code === 403) st.u[id].b = 1;   // бота остановили: больше не пишем
  };
  ids.forEach(function (id) {
    const sub = st.u[id], ek = effKinds(sub, false), list = remindersFor(d, Object.assign({}, sub, { k: ek }), z);
    const due = list.filter(function (r) { return r.at > from && r.at <= now; });
    const fut = list.filter(function (r) { return r.at > now; });
    if (fut.length) nextDue = Math.min(nextDue, fut[0].at);
    if (ek.indexOf('edit') >= 0) wantEdits = true;
    if (ek.indexOf('inbox') >= 0) wantInbox = true;
    if (due.length) say(id, due.map(function (r) { return r.text; }).join('\n\n'), 'напоминание (событий: ' + due.length + ')', due[0].day);
  });
  if (st.g && st.g.id && !st.g.b) {
    const gk = effKinds(st.g, true);
    const glist = remindersFor(d, { n: '', k: gk, l: st.g.l || ['eve', 'morn', 'h3'], v: st.g.v }, z);
    const gdue = glist.filter(function (r) { return r.at > from && r.at <= now; });
    const gfut = glist.filter(function (r) { return r.at > now; });
    if (gfut.length) nextDue = Math.min(nextDue, gfut[0].at);
    if (gk.indexOf('edit') >= 0) wantEdits = true;
    if (gk.indexOf('inbox') >= 0) wantInbox = true;
    if (gdue.length) {
      const gj = pushGroupMsg(st.g.id, trip, gdue.map(function (r) { return r.text; }).join('\n\n'));
      console.log('групповое напоминание → Telegram: ' + (gj.ok ? 'принято' : 'отказ ' + (gj.error_code || '')));
      if (!gj.ok && (gj.error_code === 403 || gj.error_code === 400)) st.g.b = 1;
    }
  }
  const fNext = checkFlights(trip, d, st, z, now, false);
  if (fNext && fNext < nextDue) nextDue = fNext;
  if (wantInbox) {
    const ibNext = checkInboxReminders(trip, d, st, z, now);
    if (ibNext && ibNext < nextDue) nextDue = ibNext;
  }
  z.flush();
  if (wantEdits) {
    if (st.lg == null) st.lg = now;
    const since = st.lg, startKey = 'L' + ('00000000000000' + (since + 1)).slice(-14);
    const log = getJson(DB + '/trips/' + trip + '/log.json?orderBy=%22%24key%22&startAt=%22' + startKey + '%22') || {};
    const entries = Object.keys(log).sort().map(function (key) { return log[key]; }).filter(function (e) { return e && e.at > since && e.items; });
    if (entries.length) {
      // подтягиваем разделы, которых нет в tripData (expenses, notes, todo, options), только если они затронуты в логе
      const extraSecs = {};
      entries.forEach(function (e) { (e.items || []).forEach(function (it) { if (it && it.sec && !d[it.sec] && ['expenses', 'notes', 'todo', 'options'].indexOf(it.sec) >= 0) extraSecs[it.sec] = 1; }); });
      const needSecs = Object.keys(extraSecs);
      if (needSecs.length) {
        const rs = UrlFetchApp.fetchAll(needSecs.map(function (s) { return { url: DB + '/trips/' + trip + '/' + s + '.json', muteHttpExceptions: true }; }));
        needSecs.forEach(function (s, i) { d[s] = rs[i].getResponseCode() === 200 ? (JSON.parse(rs[i].getContentText()) || {}) : {}; });
      }
      ids.forEach(function (id) {
        const sub = st.u[id]; if ((sub.k || []).indexOf('edit') < 0 || sub.b) return;
        const dig = buildEditDigest(d, entries, sub.n || '');
        if (dig) say(id, dig.text, 'сводка изменений (строк: ' + dig.count + ')', '', true);
      });
      if (st.g && st.g.id && !st.g.b && (st.g.k || []).indexOf('edit') >= 0) {
        const gdig = buildEditDigest(d, entries, '');
        if (gdig) pushGroupMsg(st.g.id, trip, gdig.text, true);
      }
      st.lg = entries[entries.length - 1].at;
    }
  }
  st.last = now;
  // когда заглянуть снова: к ближайшему напоминанию, но не реже раза в полчаса во время подготовки и поездки (данные могли поменять)
  const start = d.meta.start ? localToUtc(d.meta.start + 'T00:00', 'UTC') : now, end = d.meta.end ? localToUtc(d.meta.end + 'T00:00', 'UTC') : now;
  const busy = wantEdits || wantInbox || (now > start - 30 * 86400000 && now < end + 2 * 86400000);
  st.nx = Math.min(nextDue, now + (busy ? 30 * 60000 : 6 * 3600000));
  subsSave(trip, st);
}
function checkInboxReminders(trip, d, st, z, now) {
  const inboxObj = getJson(DB + '/trips/' + trip + '/inbox.json') || {};
  const hasItems = Object.keys(inboxObj).some(function (id) { return inboxObj[id] && inboxObj[id].title; });
  if (!hasItems) return 0;
  const loc = tripLocalNow(d, z, now);
  const daysBetweenIso = function (a, b) {
    if (!/^\d{4}-\d\d-\d\d$/.test(String(a || '')) || !/^\d{4}-\d\d-\d\d$/.test(String(b || ''))) return 999;
    return Math.round((localToUtc(b + 'T00:00', 'UTC') - localToUtc(a + 'T00:00', 'UTC')) / 86400000);
  };
  st.ibd = st.ibd || {};   // последняя локальная дата отправки на получателя (для «раз в 1/2/3 дня»)
  st.ibs = Array.isArray(st.ibs) ? st.ibs : [];   // уже отправленные слоты "key|YYYY-MM-DD|HH:MM"
  let nextSlotAt = Infinity;
  const processTarget = function (whoKey, chatId, ibCfg, isGroup) {
    const ib = cleanIb(ibCfg);
    const lastDay = st.ibd[whoKey] || '';
    const dayOk = !lastDay || lastDay === loc.day || daysBetweenIso(lastDay, loc.day) >= ib.d;
    ib.t.forEach(function (hhmm) {
      const p = hhmm.split(':'), slotMin = Number(p[0]) * 60 + Number(p[1]);
      const slotKey = whoKey + '|' + loc.day + '|' + hhmm;
      if (dayOk && st.ibs.indexOf(slotKey) < 0 && loc.min >= slotMin && loc.min < slotMin + 45) {
        const msg = inboxDigestMsg(trip, d, inboxObj, isGroup, true);
        if (msg) {
          const j = tg('sendMessage', { chat_id: String(chatId), text: msg.text, parse_mode: 'HTML', reply_markup: msg.reply_markup });
          console.log('напоминание о чеках (' + whoKey + ') → Telegram: ' + (j.ok ? 'принято' : 'отказ ' + (j.error_code || '')));
          if (j.ok) { st.ibs.push(slotKey); st.ibd[whoKey] = loc.day; }
          else if (!isGroup && j.error_code === 403 && st.u && st.u[chatId]) st.u[chatId].b = 1;
        }
      } else if (slotMin > loc.min) {
        const at = localToUtc(loc.day + 'T' + hhmm, loc.tz);
        if (!isNaN(at) && at > now) nextSlotAt = Math.min(nextSlotAt, at);
      }
    });
  };
  Object.keys(st.u || {}).forEach(function (id) {
    const sub = st.u[id];
    if (!sub || sub.b || effKinds(sub, false).indexOf('inbox') < 0) return;
    processTarget('u:' + id, id, sub.ib, false);
  });
  if (st.g && st.g.id && !st.g.b && effKinds(st.g, true).indexOf('inbox') >= 0) {
    processTarget('g', st.g.id, st.g.ib, true);
  }
  if (st.ibs.length > 40) st.ibs = st.ibs.slice(-40);
  return isFinite(nextSlotAt) ? nextSlotAt : 0;
}

/* --- отслеживание статусов и задержек рейсов (AirLabs v9) ---
 * Включается автоматически, когда в Свойствах скрипта задан AIRLABS_KEY.
 * Проверяет только купленные авиарейсы с IATA-номером (например DV-833, FD 3445) в окне от -3ч до +18ч от вылета.
 */
function normFlightIata(s) {
  const c = String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return /^[A-Z0-9]{2}\d{1,4}$/.test(c) ? c : '';
}
function fmtAlTime(s) {
  const m = /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d)/.exec(String(s || ''));
  return m ? m[1] + 'T' + m[2] : '';
}
function agoRu(ms, now) {
  const m = Math.max(0, Math.round(((now || Date.now()) - ms) / 60000));
  if (m < 2) return 'только что';
  if (m < 60) return m + ' мин назад';
  const h = Math.round(m / 60);
  if (h < 24) return h + ' ч назад';
  return Math.round(h / 24) + ' дн назад';
}
function liveShortTxt(lv, tz, now) {
  if (!lv || !lv.at) return '';
  const st = lv.status || '', dl = Number(lv.delay) || 0, sh = Number(lv.shift) || 0;
  const depT = lv.depEst ? String(lv.depEst).slice(11, 16) : '';
  const arrT = lv.arrEst ? String(lv.arrEst).slice(11, 16) : '';
  const loc = [lv.depIata || '', lv.depTerm ? 'Терминал ' + lv.depTerm : '', lv.depGate ? 'гейт ' + lv.depGate : ''].filter(Boolean).join(', ');
  let t = '';
  if (st === 'cancelled') t = '❌ отменён';
  else if (st === 'diverted') t = '⚠️ перенаправлен';
  else if (st === 'landed') t = '🛬 приземлился' + (arrT ? ' в ' + arrT : '') + (lv.arrIata ? ' (' + lv.arrIata + (lv.arrTerm ? ', Терминал ' + lv.arrTerm : '') + ')' : '');
  else if (st === 'en-route' || st === 'active') t = '🛫 в полёте' + (dl >= 15 ? ' (+' + dl + ' мин)' : '');
  else if (dl >= 10) t = '⚠️ задержка +' + dl + ' мин' + (depT ? ' (вылет ' + depT + ')' : '');
  else if (sh <= -10) t = '⚠️ перенесён раньше (' + sh + ' мин, вылет ' + depT + ')';
  else t = '✅ по расписанию';
  if (loc && st !== 'landed' && st !== 'cancelled') t += (t ? ' · ' : '') + loc;
  if (tz) {
    const updT = Utilities.formatDate(new Date(lv.at), tz, 'HH:mm');
    t += ' · обн. ' + updT + ' (' + agoRu(lv.at, now) + ')';
  }
  return t;
}
function airlabsMonthKey() { return Utilities.formatDate(new Date(), 'UTC', 'yyyy-MM'); }
function airlabsQuotaGet() {
  const ym = airlabsMonthKey(), raw = props().getProperty('al_quota') || '';
  const p = raw.split(':');
  return p[0] === ym ? { ym: ym, n: Number(p[1]) || 0 } : { ym: ym, n: 0 };
}
function airlabsQuotaBump() {
  const q = airlabsQuotaGet();
  q.n += 1;
  props().setProperty('al_quota', q.ym + ':' + q.n);
  return q.n;
}
function fetchAirlabsFlight(iata, key, cacheSec) {
  const cache = CacheService.getScriptCache(), cKey = 'alres:' + iata;
  const hit = cache.get(cKey);
  if (hit) { try { return JSON.parse(hit); } catch (err) {} }
  const q = airlabsQuotaGet();
  if (q.n >= 980) return null; // жёсткий предохранитель, чтобы не словить бан по лимиту
  try {
    airlabsQuotaBump();
    const r = UrlFetchApp.fetch('https://airlabs.co/api/v9/flight?flight_iata=' + encodeURIComponent(iata) + '&api_key=' + encodeURIComponent(key), { muteHttpExceptions: true });
    if (r.getResponseCode() !== 200) return null;
    const j = JSON.parse(r.getContentText());
    const data = j && j.response && j.response.flight_iata ? j.response : null;
    if (data) cache.put(cKey, JSON.stringify(data), cacheSec || 900);
    return data;
  } catch (err) { return null; }
}
// Адаптивный интервал проверки (мс) в зависимости от времени до вылета и остатка месячной квоты:
// ~17-18 запросов на 1 рейс (с учётом проверок раз в сутки за 1..5 дней) → до 10 компаний укладываются в 1000/мес.
function flightPollInterval(diffMs, eco, forceCmd) {
  if (forceCmd) return 10 * 60000;                      // /flights: кэш 10 мин от повторных кликов в чате
  if (eco) return diffMs <= 6 * 3600000 ? 45 * 60000 : 0; // авто-эконом после 850/1000: только ≤ 6 ч раз в 45 мин
  if (diffMs > 24 * 3600000) return 24 * 3600000;       // > 24 ч (за 1..5 дней): раз в сутки
  if (diffMs > 12 * 3600000) return 4 * 3600000;        // 12..24 ч до вылета: раз в 4 часа
  if (diffMs > 4 * 3600000) return 3 * 3600000;         // 4..12 ч (день вылета): раз в 3 часа
  if (diffMs > 1 * 3600000) return 30 * 60000;          // 1..4 ч (дорога и регистрация): раз в 30 мин
  return 20 * 60000;                                    // < 1 ч / задержка у гейта: раз в 20 мин
}
function checkFlights(trip, d, st, z, now, forceCmd) {
  const key = getAirlabsKey();
  if (!key) return null;
  const q = airlabsQuotaGet(), eco = q.n >= 850;
  const winAfter = (forceCmd ? 48 : (eco ? 6 : 120)) * 3600000; // до 5 суток заранее (в эконом-режиме 6 ч)
  const fc = (st && st.fc) ? st.fc : {};
  if (st) {
    Object.keys(fc).forEach(function (k) { if (now - (fc[k] || 0) > 10 * 86400000) delete fc[k]; });
    st.fc = fc;
  }
  const fetched = {}, alerted = {};
  let nextCheck = null;
  const trKeys = Object.keys(d.transport || {});
  for (let i = 0; i < trKeys.length; i++) {
    const id = trKeys[i], t = d.transport[id];
    if (!t || t.type !== 'plane' || t.status === 'todo' || !t.depart) continue;
    const iata = normFlightIata(t.number); if (!iata) continue;
    const date = String(t.depart).slice(0, 10), time = String(t.depart).length > 10 ? String(t.depart).slice(11, 16) : '';
    if (!/^\d{4}-\d\d-\d\d$/.test(date)) continue;
    const tz = z.of(t.from, date);
    const depMs = localToUtc(date + 'T' + (time || '12:00'), tz);
    if (isNaN(depMs)) continue;
    const prev = t.live || {};
    const estMs = prev.depEst ? localToUtc(prev.depEst, tz) : depMs;
    const refDep = !isNaN(estMs) && estMs > depMs ? estMs : depMs; // если задержан — следим до нового времени вылета
    const diff = refDep - now;
    if (diff < -2 * 3600000 || diff > winAfter) continue;
    // уже вылетел / приземлился / отменён — больше квоту не тратим
    if (!forceCmd && (prev.status === 'landed' || prev.status === 'cancelled' || prev.status === 'en-route' || prev.status === 'active')) continue;
    const minInt = flightPollInterval(diff, eco, forceCmd);
    if (!minInt) continue;
    const fKey = iata + '|' + date;
    const lastTry = Math.max(Number(prev.at) || 0, Number(fc[fKey]) || 0);
    if (lastTry && now - lastTry < minInt && !(forceCmd && !prev.depIata)) {
      const due = lastTry + minInt;
      if (!nextCheck || due < nextCheck) nextCheck = due;
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(fetched, iata)) fetched[iata] = fetchAirlabsFlight(iata, key, forceCmd ? 600 : 900);
    if (st) fc[fKey] = now;
    const res = fetched[iata];
    if (!res) continue;
    const resDay = String(res.dep_time || '').slice(0, 10);
    if (!resDay || resDay !== date) {
      const due = now + minInt;
      if (!nextCheck || due < nextCheck) nextCheck = due;
      continue;
    }
    const alEst = fmtAlTime(res.dep_estimated || res.dep_actual || res.dep_time);
    const alArr = fmtAlTime(res.arr_estimated || res.arr_actual || res.arr_time);
    const apiDelay = Math.max(0, Number(res.dep_delayed != null ? res.dep_delayed : res.delayed) || 0);
    let ticketDiff = 0;
    if (time && alEst) {
      const estUtc = localToUtc(alEst, tz);
      if (!isNaN(estUtc)) ticketDiff = Math.round((estUtc - depMs) / 60000);
    }
    const nextLive = {
      status: String(res.status || 'scheduled'),
      delay: Math.max(apiDelay, ticketDiff > 0 ? ticketDiff : 0),
      shift: ticketDiff <= -10 ? ticketDiff : 0,
      depEst: alEst,
      arrEst: alArr,
      depIata: res.dep_iata ? String(res.dep_iata).toUpperCase() : '',
      arrIata: res.arr_iata ? String(res.arr_iata).toUpperCase() : '',
      depTerm: res.dep_terminal ? String(res.dep_terminal) : '',
      depGate: res.dep_gate ? String(res.dep_gate) : '',
      arrTerm: res.arr_terminal ? String(res.arr_terminal) : '',
      arrGate: res.arr_gate ? String(res.arr_gate) : '',
      at: now
    };
    try {
      UrlFetchApp.fetch(DB + '/trips/' + trip + '/transport/' + id + '/live.json', {
        method: 'put', contentType: 'application/json', payload: JSON.stringify(nextLive), muteHttpExceptions: true
      });
    } catch (err) {}
    t.live = nextLive;
    if (nextLive.status === 'scheduled') {
      const due = now + minInt;
      if (!nextCheck || due < nextCheck) nextCheck = due;
    }

    if (!st || forceCmd) continue;
    const aKey = iata + '|' + date;
    if (alerted[aKey]) continue;
    const msgs = [];
    const route = cityOf(t.from) + ' → ' + cityOf(t.to);
    const oldDelay = Number(prev.delay) || 0, newDelay = nextLive.delay;
    const newDepT = nextLive.depEst ? nextLive.depEst.slice(11, 16) : '';
    if (nextLive.status === 'cancelled' && prev.status !== 'cancelled') {
      msgs.push('❌ <b>Рейс ' + escH(t.number) + ' отменён!</b>\n' + escH(route) + ' (' + dayTxt(date) + (time ? ', ' + time : '') + ')');
    } else if (nextLive.status === 'diverted' && prev.status !== 'diverted') {
      msgs.push('⚠️ <b>Рейс ' + escH(t.number) + ' перенаправлен</b>\n' + escH(route));
    } else if (newDelay >= 10 && (oldDelay < 10 || Math.abs(newDelay - oldDelay) >= 15)) {
      msgs.push('⚠️ <b>Задержка рейса ' + escH(t.number) + ' (+' + newDelay + ' мин)</b>\n' + escH(route) + (newDepT ? '\nНовое время вылета: <b>' + newDepT + '</b>' + (time ? ' (вместо ' + time + ')' : '') : ''));
    } else if (nextLive.shift <= -10 && (Number(prev.shift) || 0) > -10) {
      msgs.push('⚠️ <b>Рейс ' + escH(t.number) + ' перенесён раньше (' + nextLive.shift + ' мин)</b>\n' + escH(route) + (newDepT ? '\nНовое время вылета: <b>' + newDepT + '</b>' + (time ? ' (вместо ' + time + ')' : '') : ''));
    } else if (prev.at && oldDelay >= 15 && newDelay < 10 && nextLive.status === 'scheduled') {
      msgs.push('✅ <b>Рейс ' + escH(t.number) + ' снова по расписанию</b>\n' + escH(route) + (time ? ' · вылет в ' + time : ''));
    }
    const prevGate = (prev.depTerm || '') + '|' + (prev.depGate || ''), curGate = (nextLive.depTerm || '') + '|' + (nextLive.depGate || '');
    if (nextLive.depGate && curGate !== prevGate && nextLive.status !== 'cancelled' && nextLive.status !== 'landed') {
      const gParts = [nextLive.depTerm ? 'Терминал <b>' + escH(nextLive.depTerm) + '</b>' : '', 'выход (гейт) <b>' + escH(nextLive.depGate) + '</b>'].filter(Boolean).join(', ');
      msgs.push('🚪 <b>Рейс ' + escH(t.number) + '</b> (' + escH(route) + ')\n' + gParts);
    }
    if (!msgs.length) continue;
    alerted[aKey] = 1;
    const text = msgs.join('\n\n');
    const who = t.who && t.who.length ? t.who : null;
    Object.keys(st.u || {}).forEach(function (uid) {
      const sub = st.u[uid];
      if (!sub || sub.b || (sub.k || []).indexOf('go') < 0) return;
      if (who && sub.n && who.indexOf(sub.n) < 0) return;
      const j = pushMsg(uid, trip, text, date, true);
      if (!j.ok && j.error_code === 403) sub.b = 1;
    });
    if (st.g && st.g.id && !st.g.b && (st.g.k || []).indexOf('go') >= 0) {
      const gj = pushGroupMsg(st.g.id, trip, text, true);
      if (!gj.ok && (gj.error_code === 403 || gj.error_code === 400)) st.g.b = 1;
    }
  }
  return nextCheck;
}
function flightsStatusText(trip, d, z) {
  const title = escH((d.meta && d.meta.title) || 'Поездка');
  const hasKey = !!getAirlabsKey();
  if (hasKey) checkFlights(trip, d, null, z, Date.now(), true);
  const now = Date.now(), seen = {}, items = [];
  Object.keys(d.transport || {}).forEach(function (id) {
    const t = d.transport[id]; if (!t || t.type !== 'plane' || !t.depart) return;
    const date = String(t.depart).slice(0, 10), time = String(t.depart).length > 10 ? String(t.depart).slice(11, 16) : '';
    if (!/^\d{4}-\d\d-\d\d$/.test(date)) return;
    const tzFrom = z.of(t.from, date);
    const depMs = localToUtc(date + 'T' + (time || '23:59'), tzFrom);
    const arrDate = t.arrive ? String(t.arrive).slice(0, 10) : '', arrTime = t.arrive && String(t.arrive).length > 10 ? String(t.arrive).slice(11, 16) : '';
    let endMs = arrDate && /^\d{4}-\d\d-\d\d$/.test(arrDate) ? localToUtc(arrDate + 'T' + (arrTime || '23:59'), z.of(t.to, arrDate)) : (depMs + 3 * 3600000);
    if (t.live && t.live.delay > 0) endMs += Number(t.live.delay) * 60000;
    // Уже приземлившиеся более часа назад рейсы скрываем
    if (!isNaN(endMs) && endMs < now - 60 * 60000) return;
    const k = date + '|' + time + '|' + norm(t.from) + '|' + norm(t.to);
    if (seen[k]) return; seen[k] = 1;
    items.push({ date: date, time: time, depMs: depMs, tz: tzFrom, t: t });
  });
  items.sort(function (a, b) { return a.date.localeCompare(b.date) || (a.time || '99:99').localeCompare(b.time || '99:99'); });
  if (!items.length) return '✈️ <b>Рейсы: ' + title + '</b>\n\nПредстоящих авиарейсов в маршруте нет.';
  const lines = ['✈️ <b>Статус рейсов: ' + title + '</b>'];
  let hasWaiting = false;
  items.slice(0, 5).forEach(function (x) {
    const t = x.t, lv = t.live, iata = normFlightIata(t.number);
    const fromLbl = cityOf(t.from) + (lv && lv.depIata && String(t.from || '').indexOf(lv.depIata) < 0 ? ' (' + lv.depIata + ')' : '');
    const toLbl = cityOf(t.to) + (lv && lv.arrIata && String(t.to || '').indexOf(lv.arrIata) < 0 ? ' (' + lv.arrIata + ')' : '');
    lines.push('');
    lines.push('• <code>' + dayTxt(x.date) + (x.time ? ' ' + x.time : '') + '</code> <b>' + escH(fromLbl) + ' → ' + escH(toLbl) + '</b>' + (t.number ? ' <i>(' + escH(t.number) + ')</i>' : ''));
    if (t.status === 'todo') lines.push('   ⏳ Билет ещё не куплен');
    else if (lv && lv.at) {
      const stTxt = liveShortTxt(lv, x.tz, now) || '✅ по расписанию';
      lines.push('   ' + escH(stTxt));
    } else if (!hasKey) {
      lines.push('   <i>Автопроверка задержек не подключена (нет AIRLABS_KEY)</i>');
    } else if (!iata) {
      lines.push('   <i>Укажи номер рейса (например DV-833), чтобы отслеживать задержки</i>');
    } else {
      hasWaiting = true;
      const hrs = !isNaN(x.depMs) ? Math.round((x.depMs - now) / 3600000) : 0;
      const soon = hrs > 24 ? ' · через ' + Math.round(hrs / 24) + ' ' + plur(Math.round(hrs / 24), 'день', 'дня', 'дней') : '';
      lines.push('   🕒 Пока нет на табло' + soon);
    }
  });
  if (hasWaiting) lines.push('', '<i>Проверяем автоматически: за 1–5 дн — раз в сутки, в день вылета — каждые 3 ч, за 4 ч — каждые 20–30 мин.</i>');
  return lines.join('\n');
}

// Сколько поездок и участников подписано и когда была последняя проверка. Запускается вручную в редакторе.
function notifyInfo() {
  const all = props().getProperties(); let trips = 0, subs = 0;
  Object.keys(all).forEach(function (key) { if (key.slice(0, 2) === 'n:') { trips++; try { subs += Object.keys(JSON.parse(all[key]).u).length; } catch (err) {} } });
  console.log('пояса сейчас: Москва ' + Utilities.formatDate(new Date(), 'Europe/Moscow', 'Z') + ', Алматы ' + Utilities.formatDate(new Date(), 'Asia/Almaty', 'Z') + ', Бангкок ' + Utilities.formatDate(new Date(), 'Asia/Bangkok', 'Z') + ', Бали ' + Utilities.formatDate(new Date(), 'Asia/Makassar', 'Z'));
  console.log('поездок с напоминаниями: ' + trips + ', участников: ' + subs + ', последняя проверка: ' + (all.tick ? new Date(Number(all.tick)).toISOString() : 'ещё не было'));
}

/* --- самопроверка напоминаний ---
 * Проверяет всю цепочку на настоящем таймере, не трогая ничьих поездок и никому не отправляя сообщений:
 * selfCheckStart создаёт в базе временную поездку с рейсом через 3 часа 4 минуты и подписывает на неё несуществующий чат.
 * Через несколько минут в «Выполнениях» у запусков tick должно появиться «напоминание → Telegram: отказ 400 … chat not found»:
 * значит, таймер вовремя собрал напоминание и передал его в Telegram. selfCheckEnd всё удаляет.
 */
function selfCheckStart() {
  selfCheckEnd();
  const id = 'TESTntf' + Utilities.getUuid().replace(/-/g, '').slice(0, 15), tz = 'Asia/Bangkok', now = Date.now();
  const local = function (ms) { return Utilities.formatDate(new Date(ms), tz, "yyyy-MM-dd'T'HH:mm"); };
  const dep = now + 3 * 3600000 + 4 * 60000, day = local(now).slice(0, 10);
  const log = {}; log['L' + ('00000000000000' + (now + 1000)).slice(-14) + 'test'] = { at: now + 1000, by: 'Другой', items: [{ sec: 'places', id: 'p1', op: 'add', t: 'Тестовое место' }] };
  const trip = {
    meta: { title: 'Проверка напоминаний', start: day, end: dayAdd(day, 2), people: ['Тест', 'Другой'] },
    stops: { s1: { city: 'Бангкок', country: 'Таиланд', lat: 13.7563, lng: 100.5018, from: day, to: dayAdd(day, 2) } },
    transport: { t1: { type: 'plane', number: 'TEST 123', from: 'Бангкок, тест', to: 'Чиангмай', depart: local(dep), arrive: local(dep + 3600000), status: 'booked', who: ['Тест'], confirmation: 'ABC123' } },
    log: log,
  };
  const r = UrlFetchApp.fetch(DB + '/trips/' + id + '.json', { method: 'put', contentType: 'application/json', payload: JSON.stringify(trip), muteHttpExceptions: true });
  if (r.getResponseCode() !== 200) { console.log('не удалось создать временную поездку: ' + r.getResponseCode()); return; }
  props().setProperty('n:' + id, JSON.stringify({ u: { '1': { on: 1, n: 'Тест', k: ['go', 'edit'], l: ['h3'] } }, lg: now, nx: 0 }));
  props().setProperty('selfcheck', id);
  console.log('временная поездка ' + id + ' создана. Рейс в ' + local(dep).slice(11) + ' по Бангкоку, «за 3 часа» наступит в ' + local(dep - 3 * 3600000).slice(11) + ' (' + new Date(dep - 3 * 3600000).toISOString().slice(11, 16) + ' UTC)');
}
function selfCheckEnd() {
  const id = props().getProperty('selfcheck'); if (!id) return;
  const r = UrlFetchApp.fetch(DB + '/trips/' + id + '.json', { method: 'delete', muteHttpExceptions: true });
  props().deleteProperty('n:' + id); props().deleteProperty('selfcheck');
  console.log('временная поездка ' + id + ' удалена: ' + (r.getResponseCode() === 200 ? 'да' : 'ответ ' + r.getResponseCode()));
}

