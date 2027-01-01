/**
 * Cloudflare Worker: ultra-fast receipt OCR edge proxy for Ana7 Travel Mini-App.
 * Secrets (set via Cloudflare API / Wrangler, NEVER in source):
 *   - GEMINI_KEY           (primary Gemini API key — best & fastest Thai/Asian OCR)
 *   - GEMINI_KEY_FALLBACK  (secondary Gemini API key if primary hits 402/429)
 *   - OPENAI_API_KEY       (paid OpenAI fallback if all Gemini keys/models fail)
 */

const DB = 'https://trip-guide-ffb87-default-rtdb.europe-west1.firebasedatabase.app';
const TRIP_RE = /^[A-Za-z0-9_-]{12,64}$/;
const FILE_RE = /^[A-Za-z0-9_-]{4,40}$/;

const MODELS = [
  ['gemini-3-flash-preview', { mediaResolution: 'MEDIA_RESOLUTION_HIGH', thinkingConfig: { thinkingLevel: 'MINIMAL' } }],
  ['gemini-3.5-flash-lite', { thinkingConfig: { thinkingLevel: 'MINIMAL' } }],
  ['gemini-2.5-flash', { mediaResolution: 'MEDIA_RESOLUTION_HIGH', thinkingConfig: { thinkingBudget: 512 } }],
  ['gemini-3.1-flash-lite', { thinkingConfig: { thinkingBudget: 0 } }]
];

const validTrips = new Set();

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400'
};

function jsonRes(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS }
  });
}

function cleanObj(o) {
  const out = {};
  for (const [k, v] of Object.entries(o)) {
    if (v !== undefined && v !== null && v !== '') out[k] = v;
  }
  return out;
}

async function isTripValid(trip) {
  if (validTrips.has(trip)) return true;
  try {
    const r = await fetch(`${DB}/trips/${trip}/meta/title.json`);
    if (!r.ok) return false;
    const v = await r.json();
    if (v !== null && v !== undefined) {
      if (validTrips.size > 500) validTrips.clear();
      validTrips.add(trip);
      return true;
    }
  } catch {}
  return false;
}

function sanitizeParsedReceipt(raw, todayIso, curHint) {
  raw = raw && typeof raw === 'object' ? raw : {};
  const curRaw = String(raw.cur || curHint || 'RUB').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 3);
  const cur = curRaw.length === 3 ? curRaw : (curHint || 'RUB');
  const rawDt = String(raw.date || '');
  const dt = /^202[5-8]-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/.test(rawDt) ? rawDt : todayIso;
  const validCats = ['food', 'home', 'move', 'fun', 'shop', 'other'];
  const cat = validCats.includes(String(raw.cat || '')) ? String(raw.cat) : 'food';
  const title = String(raw.title || '').trim().slice(0, 64) || 'Чек';
  let total = Math.round((Number(raw.total) || 0) * 100) / 100;
  const tax = Math.max(0, Math.round((Number(raw.tax) || 0) * 100) / 100);
  const discount = Math.max(0, Math.round((Number(raw.discount) || 0) * 100) / 100);
  const items = [];
  if (Array.isArray(raw.items)) {
    raw.items.slice(0, 35).forEach((x, i) => {
      if (!x || typeof x !== 'object') return;
      const price = Math.round((Number(x.price) || 0) * 100) / 100;
      const name = String(x.name || x.orig || '').trim().slice(0, 70);
      if (!name || !(price > 0)) return;
      const orig = String(x.orig || '').trim().slice(0, 70);
      const qty = Math.max(1, Math.min(99, Math.round(Number(x.qty) || 1)));
      items.push({
        id: 'i' + (i + 1),
        name,
        orig: orig && orig.toLowerCase() !== name.toLowerCase() ? orig : '',
        qty,
        price,
        who: []
      });
    });
  }
  const sumItems = Math.round(items.reduce((a, x) => a + x.price, 0) * 100) / 100;
  if (!(total > 0) && sumItems > 0) total = Math.max(0, Math.round((sumItems + tax - discount) * 100) / 100);
  if (!items.length && total > 0) items.push({ id: 'i1', name: title, orig: '', qty: 1, price: total, who: [] });
  return { title, date: dt, cur, total, tax, discount, cat, items };
}

function buildPrompt(todayIso, curHint, caption) {
  return [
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
}

async function callGeminiOnce(key, mdl, extra, b64, mime, prompt) {
  const body = {
    contents: [{ parts: [{ inline_data: { mime_type: mime, data: b64 } }, { text: prompt }] }],
    generationConfig: { responseMimeType: 'application/json', temperature: 0.1, maxOutputTokens: 2800, ...extra }
  };
  const r = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${mdl}:generateContent?key=${encodeURIComponent(key)}`,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
  );
  if (!r.ok) return { code: r.status };
  const j = await r.json();
  const parts = j?.candidates?.[0]?.content?.parts;
  const outPart = Array.isArray(parts) ? (parts.find(p => p && !p.thought && p.text) || parts[parts.length - 1]) : null;
  let txt = outPart?.text;
  if (!txt) return { code: 502 };
  txt = String(txt).replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  let parsed = JSON.parse(txt);
  if (Array.isArray(parsed)) parsed = parsed[0];
  if (!parsed || typeof parsed !== 'object') return { code: 502 };
  return { code: 200, parsed };
}

async function callOpenAiOnce(key, mdl, b64, mime, prompt) {
  const body = {
    model: mdl,
    response_format: { type: 'json_object' },
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: prompt },
        { type: 'image_url', image_url: { url: `data:${mime};base64,${b64}`, detail: 'high' } }
      ]
    }]
  };
  if (mdl.startsWith('gpt-5')) body.reasoning_effort = 'none';
  else body.temperature = 0.1;
  const r = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'Authorization': 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  if (!r.ok) return { code: r.status };
  const j = await r.json();
  let txt = j?.choices?.[0]?.message?.content;
  if (!txt) return { code: 502 };
  txt = String(txt).replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  let parsed = JSON.parse(txt);
  if (Array.isArray(parsed)) parsed = parsed[0];
  if (!parsed || typeof parsed !== 'object') return { code: 502 };
  return { code: 200, parsed };
}

async function parseReceipt(b64, mime, caption, todayIso, curHint, env) {
  const keys = [env.GEMINI_KEY, env.GEMINI_KEY_FALLBACK].map(x => String(x || '').trim()).filter(Boolean);
  const prompt = buildPrompt(todayIso, curHint, caption);
  for (let ki = 0; ki < keys.length; ki++) {
    const key = keys[ki];
    let billingDead = false;
    for (let i = 0; i < MODELS.length; i++) {
      const [mdl, extra] = MODELS[i];
      try {
        const res = await callGeminiOnce(key, mdl, extra, b64, mime, prompt);
        if (res.code === 200) return { parsed: sanitizeParsedReceipt(res.parsed, todayIso, curHint), model: mdl };
        if (res.code === 402 || res.code === 401 || res.code === 403) { billingDead = true; break; }
        if (res.code === 429 || res.code === 503 || res.code === 500 || res.code === 404 || res.code === 502) continue;
        break;
      } catch {}
    }
    if (!billingDead && ki === 0 && keys.length > 1) continue;
  }
  const oaiKey = String(env.OPENAI_API_KEY || '').trim();
  if (oaiKey) {
    for (const mdl of ['gpt-5.4-mini', 'gpt-4.1-mini']) {
      try {
        const res = await callOpenAiOnce(oaiKey, mdl, b64, mime, prompt);
        if (res.code === 200) return { parsed: sanitizeParsedReceipt(res.parsed, todayIso, curHint), model: 'openai:' + mdl };
      } catch {}
    }
  }
  return null;
}

async function fbPatch(trip, path, obj) {
  try {
    await fetch(`${DB}/trips/${trip}/${path}.json`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(obj)
    });
  } catch {}
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

    if (request.method === 'GET') {
      return jsonRes({
        ok: true,
        worker: 'trip-receipt-ocr',
        version: 2,
        gemini: !!String(env.GEMINI_KEY || '').trim(),
        fallbackKey: !!String(env.GEMINI_KEY_FALLBACK || '').trim(),
        openaiFallback: !!String(env.OPENAI_API_KEY || '').trim(),
        models: MODELS.map(m => m[0])
      });
    }

    if (request.method !== 'POST') return jsonRes({ ok: false, error: 'method_not_allowed' }, 405);

    const t0 = Date.now();
    let req;
    try { req = JSON.parse(await request.text()); } catch { return jsonRes({ ok: false, error: 'bad_json' }, 400); }
    if (!req || req.a !== 'parse_receipt' || !TRIP_RE.test(req.t || '')) {
      return jsonRes({ ok: false, error: 'bad_request' }, 400);
    }

    const tripOk = await isTripValid(req.t);
    if (!tripOk) return jsonRes({ ok: false, error: 'not_found' }, 404);

    let b64 = '', mime = 'image/jpeg';
    if (req.b64 && typeof req.b64 === 'string' && req.b64.length > 100 && req.b64.length < 3000000) {
      b64 = req.b64;
      mime = /^image\/(jpe?g|png|webp)$/.test(String(req.mime || '')) ? String(req.mime) : 'image/jpeg';
    } else if (FILE_RE.test(req.f || '')) {
      const fRes = await fetch(`${DB}/trips/${req.t}/files/${req.f}.json`);
      if (!fRes.ok) return jsonRes({ ok: false, error: 'not_found' }, 404);
      const fObj = await fRes.json();
      const m = fObj && /^data:([^;]+);base64,(.+)$/.exec(String(fObj.data || ''));
      if (!m) return jsonRes({ ok: false, error: 'bad_file' }, 400);
      mime = m[1]; b64 = m[2];
    } else {
      return jsonRes({ ok: false, error: 'missing_image' }, 400);
    }

    const todayIso = /^\d{4}-\d\d-\d\d$/.test(String(req.day || ''))
      ? String(req.day)
      : new Date().toISOString().slice(0, 10);
    const curHint = /^[A-Z]{3}$/.test(String(req.cur || '').toUpperCase())
      ? String(req.cur).toUpperCase()
      : 'THB';

    const out = await parseReceipt(b64, mime, String(req.cap || ''), todayIso, curHint, env);
    if (!out) {
      if (req.rid && FILE_RE.test(req.rid)) {
        ctx.waitUntil(fbPatch(req.t, 'inbox/' + req.rid, { status: 'failed', updatedAt: Date.now() }));
      }
      return jsonRes({ ok: false, error: 'parse_failed', ms: Date.now() - t0 });
    }

    const p = out.parsed;
    if (req.rid && FILE_RE.test(req.rid)) {
      const patch = cleanObj({
        title: p.title, date: p.date, cur: p.cur, total: p.total,
        tax: p.tax || undefined, discount: p.discount || undefined,
        cat: p.cat, items: p.items, status: 'ready', updatedAt: Date.now()
      });
      ctx.waitUntil(fbPatch(req.t, 'inbox/' + req.rid, patch));
    }

    return jsonRes({ ok: true, parsed: p, model: out.model, ms: Date.now() - t0 });
  }
};
