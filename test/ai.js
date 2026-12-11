'use strict';
// Kiểm thử Trợ lý AI với máy chủ Claude GIẢ (trả lời theo kịch bản) + Chrome thật headless + trang web mẫu:
// cài đặt khoá, vòng lặp công cụ trình duyệt, hỏi duyệt / từ chối / cho phép, dừng, nhắn tiếp, giới hạn bước, refusal.
const os = require('os');
const fs = require('fs');
const path = require('path');
const http = require('http');
const assert = require('assert');
const { createApp, listen } = require('../src/server');
const secret = require('../src/core/secret');

const results = [];
const step = async (name, fn) => {
  try { await fn(); results.push(['OK  ', name]); console.log('OK   ', name); }
  catch (e) { results.push(['FAIL', name]); console.log('FAIL ', name, '\n     ', e.stack || e.message); process.exitCode = 1; }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const KEY = 'sk-ant-api03-' + 'x'.repeat(40);
const GKEY_A = 'AIzaSyA' + 'a'.repeat(32);
const GKEY_B = 'AIzaSyB' + 'b'.repeat(32);
const GKEY_BAD = 'AIzaSyZ' + 'z'.repeat(32);

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Shop thử</title></head><body>
<h1>Cửa hàng thử</h1>
<p>Đơn chờ xác nhận: 3</p>
<input id="q" placeholder="Tìm sản phẩm"><button id="tim" onclick="document.getElementById('kq').textContent='Kết quả cho: '+document.getElementById('q').value">Tìm</button>
<div id="kq"></div>
<textarea id="msg" aria-label="Soạn tin"></textarea>
<button id="gui" onclick="document.title='SENT';document.getElementById('kq').textContent='Đã gửi'">Gửi tin nhắn</button>
<a href="/trang2">Trang 2</a>
</body></html>`;

// ----- máy chủ Claude giả -----
const seen = [];
let scenario = {};
function textOfLastUser(body) {
  const last = body.messages[body.messages.length - 1];
  const out = [];
  const walk = (c) => {
    if (typeof c === 'string') out.push(c);
    else if (Array.isArray(c)) c.forEach(walk);
    else if (c && c.type === 'text') out.push(c.text);
    else if (c && c.type === 'tool_result') walk(c.content);
  };
  walk(last.content);
  return out.join('\n');
}
function msg(content, stop = 'tool_use', model = 'claude-opus-5-5') {
  return { id: 'msg_' + Math.random().toString(36).slice(2), type: 'message', role: 'assistant', model, content, stop_reason: stop, stop_sequence: null, usage: { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } };
}
let tuSeq = 0;
const tu = (name, input) => ({ type: 'tool_use', id: `toolu_${++tuSeq}`, name, input, toolset_name: 'browser' });
const custom = (name, input) => ({ type: 'tool_use', id: `toolu_${++tuSeq}`, name, input });

const fake = http.createServer((req, res) => {
  let data = '';
  req.on('data', (c) => { data += c; });
  req.on('end', async () => {
    const body = JSON.parse(data || '{}');
    seen.push({ headers: req.headers, body, url: req.url });
    if (req.url.startsWith('/v1beta/')) return gemini(req, res, body);
    const first = typeof body.messages[0].content === 'string' ? body.messages[0].content : '';
    const key = Object.keys(scenario).find((k) => first.includes(k));
    const turn = body.messages.filter((m) => m.role === 'assistant').length;
    let out;
    try { out = key ? await scenario[key](body, turn) : msg([{ type: 'text', text: 'OK' }], 'end_turn', body.model); }
    catch (e) { out = msg([{ type: 'text', text: 'LỖI KỊCH BẢN: ' + e.message }], 'end_turn'); }
    res.setHeader('content-type', 'application/json');
    if (out && out.__status) { res.statusCode = out.__status; res.end(JSON.stringify(out.body)); return; }
    res.end(JSON.stringify(out));
  });
});

// ----- Gemini giả -----
const gScenario = {};
const gSeen = [];
const gmsg = (parts, finishReason = 'STOP') => ({ candidates: [{ content: { role: 'model', parts }, finishReason }], usageMetadata: { promptTokenCount: 2000, candidatesTokenCount: 100, thoughtsTokenCount: 50 } });
const fcall = (name, args, sig) => ({ functionCall: { name, args }, ...(sig ? { thoughtSignature: sig } : {}) });
async function gemini(req, res, body) {
  const key = req.headers['x-goog-api-key'];
  gSeen.push({ key, url: req.url, body });
  res.setHeader('content-type', 'application/json');
  const fail = (status, message, reason) => { res.statusCode = status; res.end(JSON.stringify({ error: { code: status, message, status: reason || 'ERR', details: reason ? [{ reason }] : [] } })); };
  if (key === GKEY_BAD) return fail(400, 'API key not valid. Please pass a valid API key.', 'API_KEY_INVALID');
  if (req.method === 'GET') return res.end(JSON.stringify({ models: [{ name: 'models/gemini-3.5-flash', supportedGenerationMethods: ['generateContent'] }, { name: 'models/text-embedding-9', supportedGenerationMethods: ['embedContent'] }, { name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent', 'countTokens'] }] }));
  const first = body.contents[0].parts.map((p) => p.text || '').join('');
  const k = Object.keys(gScenario).find((x) => first.includes(x));
  const turn = body.contents.filter((c) => c.role === 'model').length;
  try {
    const out = k ? await gScenario[k](body, turn, key) : gmsg([{ text: 'OK' }]);
    if (out.__status) return fail(out.__status, out.message, out.reason);
    res.end(JSON.stringify(out));
  } catch (e) { res.end(JSON.stringify(gmsg([{ text: 'LỖI KỊCH BẢN: ' + e.message }]))); }
}
const lastParts = (b) => b.contents[b.contents.length - 1].parts;
const respOf = (b, i = 0) => lastParts(b).filter((p) => p.functionResponse)[i].functionResponse.response;

(async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lapb-ai-'));
  const site = http.createServer((req, res) => { res.setHeader('content-type', 'text/html; charset=utf-8'); res.end(req.url === '/trang2' ? '<h1>Trang 2</h1>' : PAGE); });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  const siteUrl = `http://127.0.0.1:${site.address().port}/`;
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));

  const fakeURL = `http://127.0.0.1:${fake.address().port}`;
  const { app, launcher, token, store } = await createApp({ dataDir, headless: true, anthropicBaseURL: fakeURL, geminiBaseURL: fakeURL });
  const srv = await listen(app, { port: 0 });
  const base = `http://127.0.0.1:${srv.address().port}/api`;
  const call = async (method, p, b) => {
    const r = await fetch(base + p, { method, headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: b ? JSON.stringify(b) : undefined });
    const j = await r.json();
    if (!r.ok) { const e = new Error(`${r.status} ${j.error}`); e.status = r.status; throw e; }
    return j;
  };
  const waitFor = async (id, cond, ms = 30000) => {
    const end = Date.now() + ms;
    for (;;) {
      const t = await call('GET', `/ai/tasks/${id}`);
      if (cond(t)) return t;
      if (Date.now() > end) throw new Error(`Hết giờ chờ, trạng thái ${t.status}: ${JSON.stringify(t.events.slice(-3))}`);
      await sleep(150);
    }
  };

  let profile;
  let claudeId;
  await step('Cài đặt: chuyển khoá cũ (0.6.0) sang danh sách, khoá mã hoá, không trả khoá ra API', async () => {
    store.setSetting('ai', { keyEnc: secret.encrypt(store.key, KEY), model: 'claude-opus-5-5', maxSteps: 30 });
    const c = await call('GET', '/ai/config');
    assert.strictEqual(c.providers.length, 1);
    assert.strictEqual(c.providers[0].provider, 'anthropic');
    assert.strictEqual(c.providers[0].model, 'claude-opus-5-5');
    assert.strictEqual(c.maxSteps, 30);
    assert.strictEqual(c.hasKey, true);
    assert.ok(!JSON.stringify(c).includes(KEY), 'không lộ khoá');
    assert.ok(c.providers[0].keyHint.startsWith('sk-ant'));
    assert.ok(c.providerTypes.gemini.keyPage.includes('aistudio.google.com'));
    claudeId = c.providers[0].id;
    await assert.rejects(call('POST', '/ai/providers', { provider: 'anthropic', key: 'abc' }), (e) => e.status === 400);
    await assert.rejects(call('POST', '/ai/providers', { provider: 'openai', key: 'sk-' + 'x'.repeat(40) }), (e) => e.status === 400);
    await assert.rejects(call('PUT', `/ai/providers/${claudeId}`, { model: 'có dấu cách' }), (e) => e.status === 400);
    await assert.rejects(call('POST', '/ai/tasks', { profileId: 'aaaaaaaaaaaa', prompt: 'x' }), (e) => e.status === 400 || e.status === 404);
    const raw = fs.readFileSync(path.join(dataDir, 'lapb.sqlite'));
    assert.ok(!raw.includes(Buffer.from(KEY)), 'khoá phải được mã hoá trong DB');
    await call('PUT', '/ai/config', { maxSteps: 40, maxCostUsd: 2 });
    profile = await call('POST', '/profiles', { name: 'AI thử' });
  });

  await step('Nút Thử khoá Claude gọi đúng model + khoá', async () => {
    const r = await call('POST', `/ai/providers/${claudeId}/test`);
    assert.strictEqual(r.ok, true);
    const last = seen[seen.length - 1];
    assert.strictEqual(last.body.model, 'claude-opus-5-5');
    assert.ok(last.headers['x-api-key'] === KEY || last.headers.authorization === `Bearer ${KEY}`, 'gửi đúng khoá');
  });

  let refs = {};
  scenario['[S1]'] = (b, turn) => {
    const prev = textOfLastUser(b);
    switch (turn) {
      case 0: return msg([{ type: 'text', text: 'Mở trang shop.' }, tu('navigate', { url: siteUrl })]);
      case 1:
        assert.ok(/Shop thử|127\.0\.0\.1/.test(JSON.stringify(b.messages[b.messages.length - 1])), 'kết quả navigate');
        return msg([tu('read_page', { filter: 'interactive' })]);
      case 2: {
        for (const [k, re] of Object.entries({ q: /textbox "Tìm sản phẩm".*\[(ref_\d+)\]/, tim: /button "Tìm" \[(ref_\d+)\]/, msg: /textbox "Soạn tin".*\[(ref_\d+)\]/, gui: /button "Gửi tin nhắn" \[(ref_\d+)\]/ })) {
          const m = prev.match(re);
          if (!m) throw new Error(`read_page thiếu ${k}: ${prev}`);
          refs[k] = m[1];
        }
        return msg([tu('form_input', { target: { type: 'ref', ref: refs.q }, value: 'áo thun' }), tu('left_click', { target: { type: 'ref', ref: refs.tim } })]);
      }
      case 3: return msg([tu('get_page_text', {})]);
      case 4:
        if (!prev.includes('Kết quả cho: áo thun') || !prev.includes('Đơn chờ xác nhận: 3')) throw new Error('get_page_text sai: ' + prev.slice(0, 300));
        return msg([tu('left_click', { target: { type: 'ref', ref: refs.msg } }), tu('type', { text: 'Xin chào' }), tu('left_click', { target: { type: 'ref', ref: refs.gui } })]);
      case 5: {
        const last = b.messages[b.messages.length - 1].content;
        const r3 = last[2];
        if (!r3 || !r3.is_error) throw new Error('lần bấm Gửi đầu phải bị từ chối: ' + JSON.stringify(last).slice(0, 400));
        return msg([custom('request_approval', { action: 'Gửi tin nhắn "Xin chào"', content: 'Xin chào' })]);
      }
      case 6:
        if (!prev.includes('ĐÃ ĐỒNG Ý')) throw new Error('phải được đồng ý');
        return msg([tu('left_click', { target: { type: 'ref', ref: refs.gui } })]);
      case 7: return msg([tu('screenshot', {})]);
      case 8: {
        const last = b.messages[b.messages.length - 1].content[0];
        const img = JSON.stringify(last).includes('"type":"image"');
        if (!img) throw new Error('screenshot không có ảnh');
        return msg([{ type: 'text', text: 'Có 3 đơn chờ xác nhận. Đã gửi tin nhắn.' }], 'end_turn');
      }
      default: return msg([{ type: 'text', text: 'Bạn hỏi: ' + prev }], 'end_turn');
    }
  };

  let t1;
  await step('Giao việc: AI mở trang, đọc, điền ô tìm, bấm nút thường không cần hỏi', async () => {
    t1 = await call('POST', '/ai/tasks', { profileId: profile.id, prompt: '[S1] Kiểm tra đơn hàng và gửi lời chào' });
    const r = await waitFor(t1.id, (t) => t.status === 'waiting');
    const first = seen.find((s) => JSON.stringify(s.body.messages[0]).includes('[S1]'));
    assert.ok(first.body.tools.some((x) => x.type === 'browser_toolset_20260801'), 'có bộ công cụ trình duyệt');
    assert.ok(first.body.tools.some((x) => x.name === 'request_approval'));
    const cfgs = first.body.tools.find((x) => x.type === 'browser_toolset_20260801').configs;
    assert.strictEqual(cfgs.javascript_exec.enabled, false, 'không cho chạy JS tuỳ ý');
    assert.strictEqual(cfgs.file_upload.enabled, false);
    assert.strictEqual(first.body.fallbacks, 'default');
    assert.ok(String(first.headers['anthropic-beta']).includes('server-side-fallback-2026-07-01'));
    assert.deepStrictEqual(first.body.cache_control, { type: 'ephemeral' });
    assert.strictEqual(r.pending.title, 'Bấm "Gửi tin nhắn"');
    assert.ok(r.events.some((e) => e.type === 'action' && e.text.startsWith('Mở http')));
    assert.ok(r.events.some((e) => e.type === 'action' && e.text.startsWith('Bấm ref_')));
    assert.ok(r.live && r.live.img, 'có ảnh xem trực tiếp');
  });

  await step('Bấm "Gửi" bị hỏi duyệt → người dùng từ chối → không gửi', async () => {
    let t = await call('GET', `/ai/tasks/${t1.id}`);
    await call('POST', `/ai/tasks/${t1.id}/approve`, { approvalId: t.pending.id, ok: false });
    await assert.rejects(call('POST', `/ai/tasks/${t1.id}/approve`, { approvalId: t.pending.id, ok: true }), (e) => e.status === 409);
    t = await waitFor(t1.id, (x) => x.status === 'waiting' && x.pending && x.pending.title.startsWith('Gửi tin nhắn'));
    const page = launcher.running.get(profile.id).context.pages()[0];
    assert.notStrictEqual(await page.title(), 'SENT', 'chưa được gửi');
    assert.strictEqual(t.pending.detail, 'Xin chào');
  });

  await step('AI xin phép (request_approval) → đồng ý → bấm Gửi không hỏi lại → xong việc', async () => {
    let t = await call('GET', `/ai/tasks/${t1.id}`);
    await call('POST', `/ai/tasks/${t1.id}/approve`, { approvalId: t.pending.id, ok: true });
    t = await waitFor(t1.id, (x) => x.status === 'idle');
    const page = launcher.running.get(profile.id).context.pages()[0];
    assert.strictEqual(await page.title(), 'SENT');
    assert.ok(t.events.some((e) => e.type === 'screenshot' && e.img));
    assert.strictEqual(t.events[t.events.length - 1].text, 'Có 3 đơn chờ xác nhận. Đã gửi tin nhắn.');
    assert.strictEqual(t.steps, 10);
    assert.ok(t.costUsd > 0.05 && t.costUsd < 0.2, `chi phí ước tính ${t.costUsd}`);
  });

  await step('Nhắn tiếp trong cùng việc', async () => {
    await call('POST', `/ai/tasks/${t1.id}/message`, { text: 'Cảm ơn' });
    const t = await waitFor(t1.id, (x) => x.status === 'idle' && x.events[x.events.length - 1].type === 'assistant' && x.events[x.events.length - 1].text.includes('Cảm ơn'));
    assert.ok(t.events.some((e) => e.type === 'user' && e.text === 'Cảm ơn'));
  });

  scenario['[S2]'] = (b, turn) => {
    if (turn === 0) return msg([tu('wait', { duration: 20 })]);
    const last = b.messages[b.messages.length - 1].content;
    const ok = Array.isArray(last) && last[0].type === 'tool_result' && last[0].toolset_name === 'browser' && last[1] && last[1].text === 'Làm tiếp đi';
    return msg([{ type: 'text', text: ok ? 'LỊCH SỬ HỢP LỆ' : 'LỊCH SỬ SAI ' + JSON.stringify(last).slice(0, 300) }], 'end_turn');
  };
  await step('Nút Dừng cắt ngang thao tác dài; nhắn tiếp sau khi dừng vẫn hợp lệ', async () => {
    const t = await call('POST', '/ai/tasks', { profileId: profile.id, prompt: '[S2] chờ' });
    await waitFor(t.id, (x) => x.events.some((e) => e.type === 'action' && e.text.startsWith('Chờ')));
    await assert.rejects(call('POST', '/ai/tasks', { profileId: profile.id, prompt: 'việc khác' }), (e) => e.status === 409);
    const t0 = Date.now();
    await call('POST', `/ai/tasks/${t.id}/stop`);
    const s = await call('GET', `/ai/tasks/${t.id}`);
    assert.strictEqual(s.status, 'stopped');
    assert.ok(Date.now() - t0 < 2000);
    await sleep(300);
    await call('POST', `/ai/tasks/${t.id}/message`, { text: 'Làm tiếp đi' });
    const d = await waitFor(t.id, (x) => x.status === 'idle', 30000);
    assert.strictEqual(d.events[d.events.length - 1].text, 'LỊCH SỬ HỢP LỆ');
  });

  scenario['[S3]'] = () => msg([tu('wait', { duration: 0 })]);
  await step('Giới hạn số bước: dừng khi đạt maxSteps', async () => {
    await call('PUT', '/ai/config', { maxSteps: 5 });
    const t = await call('POST', '/ai/tasks', { profileId: profile.id, prompt: '[S3] lặp' });
    const d = await waitFor(t.id, (x) => x.status === 'stopped');
    assert.strictEqual(d.steps, 5);
    assert.ok(d.events.some((e) => /giới hạn 5 bước/.test(e.text)));
  });

  scenario['[S4]'] = () => ({ ...msg([], 'refusal'), stop_details: { type: 'refusal', category: null, explanation: 'x' } });
  await step('AI từ chối (refusal) → báo lỗi rõ ràng', async () => {
    await call('PUT', '/ai/config', { maxSteps: 40 });
    const t = await call('POST', '/ai/tasks', { profileId: profile.id, prompt: '[S4] việc xấu' });
    const d = await waitFor(t.id, (x) => x.status === 'error');
    assert.ok(/từ chối/.test(d.events[d.events.length - 1].text));
  });

  scenario['[S5]'] = (b, turn) => (turn === 0 ? msg([tu('navigate', { url: 'file:///etc/passwd' })]) : msg([{ type: 'text', text: textOfLastUser(b) }], 'end_turn'));
  await step('Chặn địa chỉ không phải http/https', async () => {
    const t = await call('POST', '/ai/tasks', { profileId: profile.id, prompt: '[S5] mở file' });
    const d = await waitFor(t.id, (x) => x.status === 'idle');
    assert.ok(/http/.test(d.events[d.events.length - 1].text));
    const page = launcher.running.get(profile.id).context.pages()[0];
    assert.ok(!page.url().startsWith('file:'));
  });

  scenario['[S7]'] = (b) => (b.fallbacks
    ? { __status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: 'fallbacks: Extra inputs are not permitted' } } }
    : msg([{ type: 'text', text: 'KHÔNG FALLBACK' }], 'end_turn'));
  await step('Máy chủ không nhận fallbacks → tự gửi lại không có fallbacks', async () => {
    const t = await call('POST', '/ai/tasks', { profileId: profile.id, prompt: '[S7] thử' });
    const d = await waitFor(t.id, (x) => x.status === 'idle' || x.status === 'error');
    assert.strictEqual(d.status, 'idle', JSON.stringify(d.events.slice(-2)));
    assert.strictEqual(d.events[d.events.length - 1].text, 'KHÔNG FALLBACK');
  });

  // ===================== Google Gemini =====================
  let gA, gB, gBad;
  await step('Gemini: thêm khoá, lấy danh sách model, nút Thử (khoá đúng / khoá sai)', async () => {
    gA = await call('POST', '/ai/providers', { provider: 'gemini', key: GKEY_A, label: 'Gemini A' });
    assert.strictEqual(gA.model, 'gemini-3.5-flash');
    assert.strictEqual(gA.name, 'Gemini A');
    gB = await call('POST', '/ai/providers', { provider: 'gemini', key: GKEY_B });
    gBad = await call('POST', '/ai/providers', { provider: 'gemini', key: GKEY_BAD });
    const m = await call('GET', `/ai/providers/${gA.id}/models`);
    assert.deepStrictEqual(m.models, ['gemini-3.5-flash', 'gemini-3.8-flash']);
    const ok = await call('POST', `/ai/providers/${gA.id}/test`);
    assert.strictEqual(ok.reply, 'OK');
    assert.strictEqual(gSeen[gSeen.length - 1].key, GKEY_A);
    assert.ok(gSeen[gSeen.length - 1].url.includes('/v1beta/models/gemini-3.5-flash:generateContent'));
    await assert.rejects(call('POST', `/ai/providers/${gBad.id}/test`), (e) => e.status === 400 && /Khoá Gemini sai/.test(e.message));
    const raw = fs.readFileSync(path.join(dataDir, 'lapb.sqlite'));
    assert.ok(!raw.includes(Buffer.from(GKEY_A)), 'khoá Gemini phải được mã hoá');
  });

  const grefs = {};
  gScenario['[G1]'] = (b, turn) => {
    switch (turn) {
      case 0:
        if (!b.systemInstruction || !/LA Profile Browser/.test(b.systemInstruction.parts[0].text)) throw new Error('thiếu systemInstruction');
        if (!b.tools[0].functionDeclarations.some((d) => d.name === 'request_approval')) throw new Error('thiếu request_approval');
        return gmsg([{ text: 'Mở trang shop.' }, fcall('navigate', { url: siteUrl }, 'sigA')]);
      case 1: {
        const echoed = b.contents[1].parts.find((x) => x.functionCall);
        if (echoed.thoughtSignature !== 'sigA') throw new Error('không gửi lại thoughtSignature');
        const r = respOf(b);
        if (!String(r.output.url).includes('127.0.0.1') || !Array.isArray(r.tabs)) throw new Error('kết quả navigate sai ' + JSON.stringify(r));
        return gmsg([fcall('read_page', { filter: 'interactive' })]);
      }
      case 2: {
        const tree = respOf(b).output;
        for (const [k, re] of Object.entries({ msg: /textbox "Soạn tin".*\[(ref_\d+)\]/, gui: /button "Gửi tin nhắn" \[(ref_\d+)\]/ })) {
          const m = tree.match(re);
          if (!m) throw new Error(`read_page thiếu ${k}`);
          grefs[k] = m[1];
        }
        return gmsg([fcall('left_click', { ref: grefs.msg }), fcall('type', { text: 'Chào' }), fcall('left_click', { ref: grefs.gui })]);
      }
      case 3: {
        const r3 = respOf(b, 2);
        if (!/từ chối/.test(r3.error || '')) throw new Error('lần bấm Gửi phải bị từ chối: ' + JSON.stringify(r3));
        return gmsg([fcall('request_approval', { action: 'Gửi tin nhắn "Chào"', content: 'Chào' })]);
      }
      case 4:
        if (!/ĐÃ ĐỒNG Ý/.test(respOf(b).result)) throw new Error('phải được đồng ý');
        return gmsg([fcall('left_click', { ref: grefs.gui })]);
      case 5: return gmsg([fcall('screenshot', {})]);
      case 6:
        if (!lastParts(b).some((x) => x.inlineData && x.inlineData.mimeType === 'image/jpeg' && x.inlineData.data.length > 1000)) throw new Error('thiếu ảnh chụp');
        return gmsg([{ text: 'Gemini: đã gửi lời chào.' }]);
      default: {
        const txt = lastParts(b).map((x) => x.text || '').join(' ');
        return gmsg([{ text: 'Gemini nghe: ' + txt }]);
      }
    }
  };
  await step('Gemini làm việc: đọc trang, bấm, hỏi duyệt / từ chối / đồng ý, ảnh chụp, giữ thoughtSignature', async () => {
    await launcher.start(profile.id);
    const t = await call('POST', '/ai/tasks', { profileId: profile.id, prompt: '[G1] gửi lời chào', providerId: gA.id });
    assert.strictEqual(t.provider, 'gemini');
    let d = await waitFor(t.id, (x) => x.status === 'waiting');
    assert.strictEqual(d.pending.title, 'Bấm "Gửi tin nhắn"');
    await call('POST', `/ai/tasks/${t.id}/approve`, { approvalId: d.pending.id, ok: false });
    d = await waitFor(t.id, (x) => x.status === 'waiting' && x.pending.title.startsWith('Gửi tin nhắn'));
    const page = launcher.running.get(profile.id).context.pages()[0];
    assert.notStrictEqual(await page.title(), 'SENT');
    await call('POST', `/ai/tasks/${t.id}/approve`, { approvalId: d.pending.id, ok: true });
    d = await waitFor(t.id, (x) => x.status === 'idle');
    assert.strictEqual(await page.title(), 'SENT');
    assert.strictEqual(d.events[d.events.length - 1].text, 'Gemini: đã gửi lời chào.');
    assert.ok(d.events.some((e) => e.type === 'screenshot' && e.img));
    assert.strictEqual(d.steps, 7);
    assert.ok(d.costUsd > 0.01 && d.costUsd < 0.03, `chi phí ${d.costUsd}`);
    await call('POST', `/ai/tasks/${t.id}/message`, { text: 'Cảm ơn' });
    d = await waitFor(t.id, (x) => x.status === 'idle' && /Gemini nghe: Cảm ơn/.test(x.events[x.events.length - 1].text));
  });

  scenario['[G2]'] = () => msg([{ type: 'text', text: 'CLAUDE TIẾP QUẢN' }], 'end_turn');
  await step('Khoá đầu danh sách hỏng → tự chuyển sang khoá kế tiếp (khác hãng)', async () => {
    const c = await call('POST', '/ai/providers/order', { ids: [gBad.id, claudeId, gA.id, gB.id] });
    assert.deepStrictEqual(c.providers.map((x) => x.id), [gBad.id, claudeId, gA.id, gB.id]);
    const t = await call('POST', '/ai/tasks', { profileId: profile.id, prompt: '[G2] thử' });
    const d = await waitFor(t.id, (x) => x.status === 'idle' || x.status === 'error');
    assert.strictEqual(d.events[d.events.length - 1].text, 'CLAUDE TIẾP QUẢN', JSON.stringify(d.events));
    assert.ok(d.events.some((e) => e.type === 'info' && /chuyển sang/.test(e.text)));
    assert.strictEqual(d.provider, 'anthropic');
  });

  gScenario['[G3]'] = (b, turn, key) => {
    if (turn === 0) return gmsg([fcall('wait', { seconds: 0 })]);
    if (key === GKEY_A) return { __status: 429, message: 'Quota exceeded for metric generate_content_free_tier_requests', reason: 'RESOURCE_EXHAUSTED' };
    return gmsg([{ text: `KHOÁ B TIẾP TỤC (${b.contents.length} lượt)` }]);
  };
  await step('Gemini hết lượt giữa chừng → đổi sang khoá Gemini khác cùng model, giữ nguyên lịch sử; tắt khoá', async () => {
    await call('PUT', `/ai/providers/${gBad.id}`, { enabled: false });
    await assert.rejects(call('POST', '/ai/tasks', { profileId: profile.id, prompt: 'x', providerId: gBad.id }), (e) => e.status === 400);
    const t = await call('POST', '/ai/tasks', { profileId: profile.id, prompt: '[G3] chờ', providerId: gA.id });
    const d = await waitFor(t.id, (x) => x.status === 'idle' || x.status === 'error');
    assert.strictEqual(d.events[d.events.length - 1].text, 'KHOÁ B TIẾP TỤC (3 lượt)', JSON.stringify(d.events.slice(-3)));
    assert.ok(d.events.some((e) => e.type === 'info' && /hết lượt/.test(e.text)));
    await call('DELETE', `/ai/providers/${gBad.id}`);
    assert.strictEqual((await call('GET', '/ai/config')).providers.length, 3);
  });

  await step('Đóng profile giữa chừng → việc dừng; xoá việc', async () => {
    scenario['[S6]'] = () => msg([tu('wait', { duration: 20 })]);
    const t = await call('POST', '/ai/tasks', { profileId: profile.id, prompt: '[S6] chờ' });
    await waitFor(t.id, (x) => x.events.some((e) => e.type === 'action'));
    await call('POST', `/profiles/${profile.id}/stop`);
    const d = await waitFor(t.id, (x) => x.status === 'stopped');
    assert.ok(d.events.some((e) => /Profile đã bị đóng/.test(e.text)));
    await call('DELETE', `/ai/tasks/${t.id}`);
    await assert.rejects(call('GET', `/ai/tasks/${t.id}`), (e) => e.status === 404);
  });

  await launcher.stopAll();
  srv.close(); site.close(); fake.close();
  const ok = results.filter((r) => r[0] === 'OK  ').length;
  console.log(`\n${ok}/${results.length} bước đạt`);
  process.exit(process.exitCode || 0);
})().catch((e) => { console.error(e); process.exit(1); });
