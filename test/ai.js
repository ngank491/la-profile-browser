'use strict';
// Kiểm thử Trợ lý AI với máy chủ Claude GIẢ (trả lời theo kịch bản) + Chrome thật headless + trang web mẫu:
// cài đặt khoá, vòng lặp công cụ trình duyệt, hỏi duyệt / từ chối / cho phép, dừng, nhắn tiếp, giới hạn bước, refusal.
const os = require('os');
const fs = require('fs');
const path = require('path');
const http = require('http');
const assert = require('assert');
const { createApp, listen } = require('../src/server');

const results = [];
const step = async (name, fn) => {
  try { await fn(); results.push(['OK  ', name]); console.log('OK   ', name); }
  catch (e) { results.push(['FAIL', name]); console.log('FAIL ', name, '\n     ', e.stack || e.message); process.exitCode = 1; }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const KEY = 'sk-ant-api03-' + 'x'.repeat(40);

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

(async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lapb-ai-'));
  const site = http.createServer((req, res) => { res.setHeader('content-type', 'text/html; charset=utf-8'); res.end(req.url === '/trang2' ? '<h1>Trang 2</h1>' : PAGE); });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  const siteUrl = `http://127.0.0.1:${site.address().port}/`;
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));

  const { app, launcher, token } = await createApp({ dataDir, headless: true, anthropicBaseURL: `http://127.0.0.1:${fake.address().port}` });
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
  await step('Cài đặt: từ chối khoá sai dạng, lưu khoá đã mã hoá, không trả khoá ra API', async () => {
    await assert.rejects(call('PUT', '/ai/config', { apiKey: 'abc' }), (e) => e.status === 400);
    await assert.rejects(call('POST', '/ai/tasks', { profileId: 'aaaaaaaaaaaa', prompt: 'x' }), (e) => e.status === 400 || e.status === 404);
    const c = await call('PUT', '/ai/config', { apiKey: KEY, model: 'claude-opus-5-5', maxSteps: 30, maxCostUsd: 2 });
    assert.strictEqual(c.hasKey, true);
    assert.ok(!JSON.stringify(c).includes(KEY), 'không lộ khoá');
    assert.ok(c.keyHint.startsWith('sk-ant-'));
    const raw = fs.readFileSync(path.join(dataDir, 'lapb.sqlite'));
    assert.ok(!raw.includes(Buffer.from(KEY)), 'khoá phải được mã hoá trong DB');
    await assert.rejects(call('PUT', '/ai/config', { model: 'gpt-5' }), (e) => e.status === 400);
    profile = await call('POST', '/profiles', { name: 'AI thử' });
  });

  await step('Kiểm tra khoá gọi máy chủ AI (Haiku 5.5)', async () => {
    const r = await call('POST', '/ai/test');
    assert.strictEqual(r.ok, true);
    const last = seen[seen.length - 1];
    assert.strictEqual(last.body.model, 'claude-haiku-5-5');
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
