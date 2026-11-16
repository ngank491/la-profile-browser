'use strict';
// Kiểm thử toàn luồng qua API (chạy headless):  npm test
// Cần Chrome/Chromium trên máy và Internet (kiểm tra IP qua ip-api.com).
const os = require('os');
const fs = require('fs');
const path = require('path');
const http = require('http');
const assert = require('assert');
const ProxyChain = require('proxy-chain');
const { chromium } = require('playwright-core');
const { createApp, listen } = require('../src/server');

const results = [];
const step = async (name, fn) => {
  try { await fn(); results.push(['OK  ', name]); console.log('OK   ', name); }
  catch (e) { results.push(['FAIL', name]); console.log('FAIL ', name, '\n     ', e.message); process.exitCode = 1; }
};

(async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lapb-test-'));

  // Proxy "thật" giả lập: HTTP có mật khẩu, đếm các host đi qua.
  const seenHosts = [];
  const upstream = new ProxyChain.Server({
    port: 0, host: '127.0.0.1',
    prepareRequestFunction: ({ username, password, hostname }) => {
      if (username !== 'u1' || password !== 'p@ss:1') return { requestAuthentication: true };
      seenHosts.push(hostname);
      return {};
    },
  });
  await upstream.listen();
  const upPort = upstream.server.address().port;

  // Website thử nghiệm cục bộ.
  const site = http.createServer((req, res) => { res.setHeader('content-type', 'text/html'); res.end('<html><body>test</body></html>'); });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  const siteUrl = `http://127.0.0.1:${site.address().port}/`;

  const { app, launcher, token } = await createApp({ dataDir, headless: true });
  const srv = await listen(app, { port: 0 });
  const base = `http://127.0.0.1:${srv.address().port}/api`;
  const call = async (method, p, body, tok = token) => {
    const r = await fetch(base + p, { method, headers: { Authorization: `Bearer ${tok}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json();
    if (!r.ok) { const e = new Error(`${r.status} ${j.error}`); e.status = r.status; throw e; }
    return j;
  };

  let proxy, A, B;
  await step('API từ chối khi sai token', async () => {
    await assert.rejects(call('GET', '/profiles', null, 'sai'), (e) => e.status === 401);
  });
  await step('Nhập proxy hàng loạt (mật khẩu có ký tự đặc biệt) + mã hoá', async () => {
    const r = await call('POST', '/proxies/import', { text: `127.0.0.1:${upPort}:u1:p@ss:1\nrác-không-hợp-lệ` });
    assert.strictEqual(r.created, 1);
    assert.strictEqual(r.errors.length, 1);
    proxy = (await call('GET', '/proxies'))[0];
    assert.strictEqual(proxy.password, undefined, 'API không được trả mật khẩu');
    const raw = fs.readFileSync(path.join(dataDir, 'lapb.sqlite'));
    assert.ok(!raw.includes(Buffer.from('p@ss:1')), 'mật khẩu không được lưu dạng rõ');
  });
  await step('Kiểm tra proxy (tra IP qua proxy có mật khẩu)', async () => {
    const r = await call('POST', `/proxies/${proxy.id}/check`);
    assert.ok(r.ok, r.error);
    assert.ok(r.ip && r.timezone, 'thiếu IP/múi giờ');
    assert.ok(seenHosts.includes('ip-api.com'), 'yêu cầu không đi qua proxy');
  });
  await step('Tạo profile A (có proxy) và B (không proxy, múi giờ/ngôn ngữ tự đặt)', async () => {
    A = await call('POST', '/profiles', { name: 'A', group: 'Shopee', tags: 'x, y', proxyId: proxy.id });
    B = await call('POST', '/profiles', { name: 'B', fingerprint: { timezone: 'Asia/Tokyo', locale: 'ja-JP', hardwareConcurrency: 4, screen: { width: 1366, height: 768 } } });
    assert.deepStrictEqual(A.tags, ['x', 'y']);
    assert.notStrictEqual(A.fingerprint.seed, B.fingerprint.seed);
  });
  await step('Dữ liệu không hợp lệ bị từ chối', async () => {
    await assert.rejects(call('POST', '/profiles', { name: 'x', fingerprint: { timezone: 'abc def' } }), (e) => e.status === 400);
    await assert.rejects(call('POST', '/profiles', { name: '' }), (e) => e.status === 400);
    await assert.rejects(call('POST', '/proxies', { host: 'h', port: 99999 }), (e) => e.status === 400);
  });

  let infoA, infoB;
  await step('Mở song song A và B, trả về wsEndpoint', async () => {
    [infoA, infoB] = await Promise.all([call('POST', `/profiles/${A.id}/start`), call('POST', `/profiles/${B.id}/start`)]);
    assert.ok(infoA.wsEndpoint && infoB.wsEndpoint);
    assert.ok(infoA.ip, 'A phải có IP từ proxy');
    assert.strictEqual(infoB.timezone, 'Asia/Tokyo');
    const running = await call('GET', '/running');
    assert.strictEqual(running.length, 2);
  });
  await step('Mở lại profile đang mở không tạo trình duyệt thứ hai', async () => {
    const again = await call('POST', `/profiles/${A.id}/start`);
    assert.strictEqual(again.cdpPort, infoA.cdpPort);
  });

  const evalIn = async (info, url, fn) => {
    const b = await chromium.connectOverCDP(info.wsEndpoint);
    try {
      const ctx = b.contexts()[0];
      const page = await ctx.newPage();
      await page.goto(url);
      const out = await page.evaluate(fn);
      await page.close();
      return out;
    } finally { await b.close(); }
  };

  await step('Cách ly: cookie + localStorage của A không thấy ở B', async () => {
    await evalIn(infoA, siteUrl, () => { document.cookie = 'who=A; max-age=86400'; localStorage.setItem('who', 'A'); });
    const inB = await evalIn(infoB, siteUrl, () => ({ c: document.cookie, l: localStorage.getItem('who') }));
    assert.strictEqual(inB.c, '');
    assert.strictEqual(inB.l, null);
  });
  await step('Lưu lượng web của A đi qua proxy', async () => {
    seenHosts.length = 0;
    // https: Chrome thật tự nâng http->https, nên dùng trang https (đi qua proxy bằng CONNECT)
    const j = await evalIn(infoA, 'https://api.ipify.org/?format=json', () => document.body.innerText);
    assert.ok(seenHosts.includes('api.ipify.org'), 'trang không đi qua proxy');
    assert.ok(j.includes(infoA.ip), 'IP trang thấy: ' + j.slice(0, 200) + ' / mong đợi ' + infoA.ip);
  });
  await step('Fingerprint B: múi giờ, ngôn ngữ, CPU, màn hình, webdriver', async () => {
    const fp = await evalIn(infoB, siteUrl, () => ({
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone, lang: navigator.language, langs: navigator.languages,
      hc: navigator.hardwareConcurrency, sw: screen.width, sh: screen.height, wd: navigator.webdriver,
      native: Function.prototype.toString.call(Object.getOwnPropertyDescriptor(Navigator.prototype, 'hardwareConcurrency').get),
    }));
    assert.strictEqual(fp.tz, 'Asia/Tokyo');
    assert.strictEqual(fp.lang, 'ja-JP');
    assert.deepStrictEqual(fp.langs, ['ja-JP', 'ja', 'en-US', 'en']);
    assert.strictEqual(fp.hc, 4);
    assert.strictEqual(fp.sw, 1366);
    assert.strictEqual(fp.sh, 768);
    assert.strictEqual(fp.wd, false);
    assert.ok(fp.native.includes('[native code]'));
  });
  await step('Canvas: ổn định trong 1 profile, khác giữa 2 profile', async () => {
    const draw = () => {
      const c = document.createElement('canvas'); c.width = 220; c.height = 40;
      const x = c.getContext('2d'); x.font = '18px Arial'; x.fillStyle = '#f60'; x.fillRect(0, 0, 220, 40);
      x.fillStyle = '#069'; x.fillText('LA fingerprint ✓', 4, 26);
      return [c.toDataURL(), c.toDataURL()];
    };
    const [a1, a2] = await evalIn(infoA, siteUrl, draw);
    const [b1] = await evalIn(infoB, siteUrl, draw);
    assert.strictEqual(a1, a2, 'canvas trong cùng profile phải ổn định');
    assert.notStrictEqual(a1, b1, 'canvas giữa 2 profile phải khác nhau');
  });
  await step('Không xoá được profile đang mở', async () => {
    await assert.rejects(call('DELETE', `/profiles/${A.id}`), (e) => e.status === 409);
  });
  await step('Đóng rồi mở lại A: cookie/phiên vẫn còn', async () => {
    await call('POST', `/profiles/${A.id}/stop`);
    assert.strictEqual((await call('GET', '/running')).length, 1);
    infoA = await call('POST', `/profiles/${A.id}/start`);
    const r = await evalIn(infoA, siteUrl, () => ({ c: document.cookie, l: localStorage.getItem('who') }));
    assert.ok(r.c.includes('who=A'), 'mất cookie');
    assert.strictEqual(r.l, 'A');
  });
  await step('Proxy hỏng => báo lỗi, không mở (không lộ IP thật)', async () => {
    const bad = await call('POST', '/proxies', { host: '127.0.0.1', port: 9, type: 'http' });
    const C = await call('POST', '/profiles', { name: 'C', proxyId: bad.id });
    await assert.rejects(call('POST', `/profiles/${C.id}/start`), (e) => e.status === 502);
    assert.strictEqual((await call('GET', '/profiles')).find((p) => p.id === C.id).running, null);
  });
  await step('Đóng tất cả, xoá profile => xoá cả thư mục dữ liệu', async () => {
    await call('POST', '/stop-all');
    assert.strictEqual((await call('GET', '/running')).length, 0);
    const dir = path.join(dataDir, 'profiles', A.id);
    assert.ok(fs.existsSync(dir));
    await call('DELETE', `/profiles/${A.id}`);
    assert.ok(!fs.existsSync(dir));
  });
  await step('Tạo hàng loạt 120 profile, gán proxy xoay vòng', async () => {
    const t = Date.now();
    const r = await call('POST', '/profiles/bulk', { prefix: 'Bulk', count: 120, group: 'Test', proxyIds: [proxy.id] });
    assert.strictEqual(r.created, 120);
    const all = await call('GET', '/profiles');
    assert.ok(all.filter((p) => p.group === 'Test' && p.proxyId === proxy.id).length === 120);
    console.log(`      (${Date.now() - t} ms)`);
  });

  await launcher.stopAll();
  srv.close();
  site.close();
  await upstream.close(true);
  fs.rmSync(dataDir, { recursive: true, force: true });
  const failed = results.filter((r) => r[0] === 'FAIL').length;
  console.log(`\n${results.length - failed}/${results.length} bước đạt`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
