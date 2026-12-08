'use strict';
// Kiểm thử đồng bộ: 1 hub + 2 "máy" (2 thư mục dữ liệu riêng) + 1 máy sai khoá.  node test/sync.js
const os = require('os');
const fs = require('fs');
const path = require('path');
const http = require('http');
const assert = require('assert');
const { chromium } = require('playwright-core');
const { createApp, listen } = require('../src/server');
const { createHubApp } = require('../src/hub/server');

const results = [];
const step = async (name, fn) => {
  try { await fn(); results.push(true); console.log('OK   ', name); }
  catch (e) { results.push(false); console.log('FAIL ', name, '\n     ', e.stack.split('\n').slice(0, 3).join('\n      ')); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function device(root, name) {
  const dataDir = fs.mkdtempSync(path.join(root, `${name}-`));
  const core = await createApp({ dataDir, headless: true });
  const srv = await listen(core.app, { port: 0 });
  const base = `http://127.0.0.1:${srv.address().port}/api`;
  const call = async (method, p, body) => {
    const r = await fetch(base + p, { method, headers: { Authorization: `Bearer ${core.token}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json();
    if (!r.ok) { const e = new Error(`${r.status} ${j.error}`); e.status = r.status; e.body = j; throw e; }
    return j;
  };
  const waitIdle = async (id) => { for (let i = 0; i < 300 && core.launcher.isBusy(id); i++) await sleep(100); };
  return { name, dataDir, core, srv, call, waitIdle };
}

async function inPage(info, url, fn) {
  const b = await chromium.connectOverCDP(info.wsEndpoint);
  try {
    const page = await b.contexts()[0].newPage();
    await page.goto(url);
    const out = await page.evaluate(fn);
    await page.close();
    return out;
  } finally { await b.close(); }
}

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lapb-sync-'));
  const hubDir = path.join(root, 'hub');
  const hubToken = 'test-hub-token-123';
  const { app: hubApp } = createHubApp({ dataDir: hubDir, token: hubToken });
  const hubSrv = await new Promise((r) => { const s = hubApp.listen(0, '127.0.0.1', () => r(s)); });
  const hubUrl = `http://127.0.0.1:${hubSrv.address().port}`;

  const site = http.createServer((req, res) => { res.setHeader('content-type', 'text/html'); res.end('<html><body>x</body></html>'); });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  // dùng "localhost" để cookie có domain rõ ràng
  const siteUrl = `http://localhost:${site.address().port}/`;

  const A = await device(root, 'A');
  const B = await device(root, 'B');
  let P, proxy, code;

  await step('Địa chỉ hub: ô trống báo rõ, thiếu http:// tự thêm, địa chỉ sai bị từ chối', async () => {
    await assert.rejects(A.call('POST', '/sync/test'), (e) => e.status === 400 && /Chưa lưu địa chỉ hub/.test(e.message));
    const bare = hubUrl.replace(/^http:\/\//, '');
    const c1 = await A.call('PUT', '/sync', { url: ` ${bare}/hub/v1/ ` });
    assert.strictEqual(c1.url, hubUrl);
    await assert.rejects(A.call('POST', '/sync/test'), (e) => e.status === 400 && /token/.test(e.message));
    for (const bad of ['http://a b:1', 'ftp://x:1', 'http://x:1/duong-dan']) {
      await assert.rejects(A.call('PUT', '/sync', { url: bad }), (e) => e.status === 400, bad);
    }
    await A.call('PUT', '/sync', { url: '' });
  });
  await step('Máy A: cấu hình hub, sinh khoá, bật đồng bộ', async () => {
    await assert.rejects(A.call('PUT', '/sync', { url: hubUrl, token: hubToken, enabled: true }), (e) => e.status === 400); // thiếu khoá
    await A.call('PUT', '/sync', { url: hubUrl, token: hubToken, deviceName: 'May-A' });
    await A.call('POST', '/sync/generate-key');
    await assert.rejects(A.call('POST', '/sync/generate-key'), (e) => e.status === 400); // không cho đè khoá khi chưa xác nhận
    const cfg = await A.call('PUT', '/sync', { enabled: true });
    assert.ok(cfg.enabled && cfg.hasKey);
    assert.strictEqual((await A.call('POST', '/sync/test')).ok, true);
  });
  await step('Máy A: tạo proxy + profile, đẩy lên hub', async () => {
    proxy = await A.call('POST', '/proxies', { host: '10.9.9.9', port: 3128, username: 'u', password: 'mat-khau-bi-mat' });
    P = await A.call('POST', '/profiles', { name: 'Shop chính', group: 'Shopee', proxyId: null, fingerprint: { timezone: 'Asia/Ho_Chi_Minh', locale: 'vi-VN' } });
    const r = await A.call('POST', '/sync/now');
    assert.ok(r.pushed >= 2, `pushed=${r.pushed}`);
  });
  await step('Hub không chứa dữ liệu dạng rõ', async () => {
    const raw = fs.readFileSync(path.join(hubDir, 'state.json'), 'utf8');
    assert.ok(!raw.includes('mat-khau-bi-mat') && !raw.includes('Shop chính') && !raw.includes('10.9.9.9'));
  });
  await step('Máy B: dán mã kết nối => nhận profile + proxy (kèm mật khẩu)', async () => {
    code = (await A.call('GET', '/sync/connect-code')).code;
    assert.ok(code.startsWith('lapb1.'));
    await B.call('PUT', '/sync', { deviceName: 'May-B' });
    await B.call('POST', '/sync/connect-code', { code });
    const profiles = await B.call('GET', '/profiles');
    const p = profiles.find((x) => x.id === P.id);
    assert.ok(p, 'B chưa có profile');
    assert.deepStrictEqual(p.fingerprint, P.fingerprint, 'fingerprint phải giống hệt');
    assert.strictEqual(B.core.store.getProxy(proxy.id, true).password, 'mat-khau-bi-mat');
  });
  await step('Máy C sai khoá bị từ chối', async () => {
    const C = await device(root, 'C');
    await C.call('PUT', '/sync', { url: hubUrl, token: hubToken });
    await C.call('POST', '/sync/generate-key');
    await C.call('PUT', '/sync', { enabled: true });
    await assert.rejects(C.call('POST', '/sync/now'), (e) => /không khớp/.test(e.message));
    C.core.sync.stop(); C.srv.close();
  });

  let infoA;
  await step('A mở profile, đăng nhập (cookie + localStorage + IndexedDB)', async () => {
    infoA = await A.call('POST', `/profiles/${P.id}/start`);
    await inPage(infoA, siteUrl, async () => {
      document.cookie = 'session=abc123; max-age=86400; path=/';
      localStorage.setItem('cart', '3 món');
      await new Promise((res, rej) => {
        const r = indexedDB.open('shop', 1);
        r.onupgradeneeded = () => r.result.createObjectStore('kv');
        r.onsuccess = () => { const tx = r.result.transaction('kv', 'readwrite'); tx.objectStore('kv').put('đã lưu', 'k'); tx.oncomplete = res; tx.onerror = rej; };
        r.onerror = rej;
      });
    });
  });
  await step('B không mở được khi A đang giữ (423, báo tên máy A)', async () => {
    await assert.rejects(B.call('POST', `/profiles/${P.id}/start`), (e) => e.status === 423 && /May-A/.test(e.message) && e.body.lock?.deviceName === 'May-A');
    await B.call('POST', '/sync/now');
    const p = (await B.call('GET', '/profiles')).find((x) => x.id === P.id);
    assert.strictEqual(p.sync.lockedBy, 'May-A');
  });
  await step('A đóng => tải lên hub phiên bản 1, trả khoá', async () => {
    await A.call('POST', `/profiles/${P.id}/stop`);
    await A.waitIdle(P.id);
    const st = A.core.store.getSyncState(P.id);
    assert.strictEqual(st.version, 1, 'lastError: ' + A.core.sync.status.lastError);
    assert.strictEqual(st.dirty, false);
    const files = fs.readdirSync(path.join(hubDir, 'bundles', P.id));
    assert.deepStrictEqual(files, ['1.bin']);
    const bin = fs.readFileSync(path.join(hubDir, 'bundles', P.id, '1.bin'));
    assert.ok(!bin.includes(Buffer.from('abc123')) && !bin.includes(Buffer.from('Default')), 'gói phải được mã hoá');
  });
  let infoB;
  await step('B mở => tải về, còn đăng nhập (cookie nhập lại, localStorage, IndexedDB)', async () => {
    infoB = await B.call('POST', `/profiles/${P.id}/start`);
    assert.strictEqual(infoB.sync.restored, true);
    assert.ok(infoB.sync.importedCookies >= 1, 'không nhập cookie');
    const r = await inPage(infoB, siteUrl, async () => ({
      c: document.cookie, l: localStorage.getItem('cart'),
      idb: await new Promise((res) => { const q = indexedDB.open('shop', 1); q.onsuccess = () => { const g = q.result.transaction('kv').objectStore('kv').get('k'); g.onsuccess = () => res(g.result); }; q.onerror = () => res(null); }),
    }));
    assert.ok(r.c.includes('session=abc123'), `cookie: ${r.c}`);
    assert.strictEqual(r.l, '3 món');
    assert.strictEqual(r.idb, 'đã lưu');
    assert.strictEqual(infoB.timezone, 'Asia/Ho_Chi_Minh');
  });
  await step('Cache không bị đóng gói, file cookie khoá theo máy bị loại', async () => {
    const { includePath } = require('../src/core/sync');
    assert.strictEqual(includePath('Default/Cache/Cache_Data/f_000001'), false);
    assert.strictEqual(includePath('Default/Network/Cookies'), false);
    assert.strictEqual(includePath('Default/Login Data'), false);
    assert.strictEqual(includePath('Local State'), false);
    assert.strictEqual(includePath('Default/Local Storage/leveldb/000003.log'), true);
    assert.strictEqual(includePath('Default/IndexedDB/http_localhost_1.indexeddb.leveldb/CURRENT'), true);
  });
  await step('B đổi dữ liệu, tự tắt Chrome (không qua nút Đóng) => vẫn tải lên v2', async () => {
    await inPage(infoB, siteUrl, () => { localStorage.setItem('cart', '5 món'); document.cookie = 'session=xyz789; max-age=86400; path=/'; });
    await sleep(300);
    // giả lập người dùng tắt cửa sổ: đóng browser từ phía CDP
    const b = await chromium.connectOverCDP(infoB.wsEndpoint);
    const ctx = b.contexts()[0];
    await B.core.sync.snapshotCookies(P.id, await ctx.cookies()); // = lần chụp định kỳ 30 giây
    await b.close();
    await B.core.launcher.running.get(P.id).context.close(); // tương đương bấm X
    await sleep(200);
    await B.waitIdle(P.id);
    assert.strictEqual(B.core.store.getSyncState(P.id).version, 2);
  });
  await step('A mở lại => nhận bản v2 của B', async () => {
    const info = await A.call('POST', `/profiles/${P.id}/start`);
    assert.strictEqual(info.sync.restored, true);
    const r = await inPage(info, siteUrl, () => ({ c: document.cookie, l: localStorage.getItem('cart') }));
    assert.strictEqual(r.l, '5 món');
    assert.ok(r.c.includes('session=xyz789'), r.c);
    await A.call('POST', `/profiles/${P.id}/stop`);
    await A.waitIdle(P.id);
    assert.strictEqual(A.core.store.getSyncState(P.id).version, 3);
    const files = fs.readdirSync(path.join(hubDir, 'bundles', P.id)).sort();
    assert.deepStrictEqual(files, ['2.bin', '3.bin'], 'hub chỉ giữ 2 phiên bản gần nhất');
  });
  await step('Hub mất kết nối: báo 503, mở offline được, sau đó báo xung đột nếu máy khác đã dùng', async () => {
    await B.call('POST', '/sync/now');
    // B "mất mạng": trỏ sai hub tạm thời (giữ khoá)
    const good = B.core.sync.cfg.url;
    B.core.sync.setCfg({ url: 'http://127.0.0.1:9' });
    await assert.rejects(B.call('POST', `/profiles/${P.id}/start`), (e) => e.status === 503 && e.body.hubOffline);
    const off = await B.call('POST', `/profiles/${P.id}/start?offline=1`);
    assert.strictEqual(off.sync.offline, true);
    await B.call('POST', `/profiles/${P.id}/stop`);
    await B.waitIdle(P.id);
    assert.strictEqual(B.core.store.getSyncState(P.id).dirty, true);
    // trong lúc đó A dùng tiếp => hub lên v4
    await A.call('POST', `/profiles/${P.id}/start`);
    await A.call('POST', `/profiles/${P.id}/stop`);
    await A.waitIdle(P.id);
    // B có mạng lại => mở bị báo xung đột
    B.core.sync.setCfg({ url: good });
    await assert.rejects(B.call('POST', `/profiles/${P.id}/start`), (e) => e.status === 409);
    const p = (await B.call('GET', '/profiles')).find((x) => x.id === P.id);
    assert.ok(p.sync.conflict, 'phải đánh dấu xung đột');
    // chọn lấy bản trên hub
    const st = await B.call('POST', `/profiles/${P.id}/sync/resolve`, { use: 'remote' });
    assert.strictEqual(st.conflict, null);
    assert.strictEqual(st.version, 4);
  });
  await step('Mở cưỡng bức khi máy kia treo (force=1)', async () => {
    await A.call('POST', `/profiles/${P.id}/start`);
    const info = await B.call('POST', `/profiles/${P.id}/start?force=1`);
    assert.strictEqual(info.sync.tookOverFrom, 'May-A');
    await B.call('POST', `/profiles/${P.id}/stop`);
    await B.waitIdle(P.id);
    // A đóng sau: không còn khoá => không được đè bản của B, đánh dấu xung đột thay vì mất dữ liệu
    await A.call('POST', `/profiles/${P.id}/stop`);
    await A.waitIdle(P.id);
    const stA = A.core.store.getSyncState(P.id);
    assert.ok(stA.conflict, 'A phải bị đánh dấu xung đột');
    assert.strictEqual(B.core.store.getSyncState(P.id).version, 5);
  });
  await step('Khôi phục bản từ máy khác vẫn giữ mật khẩu đã lưu (Login Data + Local State) của máy này', async () => {
    const dirA = path.join(A.dataDir, 'profiles', P.id);
    fs.mkdirSync(path.join(dirA, 'Default'), { recursive: true });
    fs.writeFileSync(path.join(dirA, 'Default', 'Login Data'), 'mat-khau-may-A');
    fs.writeFileSync(path.join(dirA, 'Local State'), '{"os_crypt":"khoa-may-A"}');
    await A.call('POST', `/profiles/${P.id}/sync/resolve`, { use: 'remote' }); // tải bản v5 của B về
    assert.strictEqual(fs.readFileSync(path.join(dirA, 'Default', 'Login Data'), 'utf8'), 'mat-khau-may-A');
    assert.strictEqual(fs.readFileSync(path.join(dirA, 'Local State'), 'utf8'), '{"os_crypt":"khoa-may-A"}');
    assert.strictEqual(A.core.store.getSyncState(P.id).version, 5);
  });
  await step('Đang mở đã đánh dấu "chưa đồng bộ" (máy tắt đột ngột không bị ghi đè mất phiên)', async () => {
    await B.call('POST', `/profiles/${P.id}/start`);
    assert.strictEqual(B.core.store.getSyncState(P.id).dirty, true);
    await B.call('POST', `/profiles/${P.id}/stop`);
    await B.waitIdle(P.id);
    const st = B.core.store.getSyncState(P.id);
    assert.strictEqual(st.dirty, false);
    assert.strictEqual(st.version, 6);
  });
  await step('Mất phản hồi khi tải lên: nhận ra gói đã lên hub, không báo xung đột giả', async () => {
    const hubState = await (await fetch(`${hubUrl}/hub/v1/profiles/${P.id}/state`, { headers: { Authorization: `Bearer ${hubToken}` } })).json();
    B.core.store.setSyncState(P.id, { version: hubState.version - 1, pendingSha: hubState.sha256, dirty: true });
    const info = await B.call('POST', `/profiles/${P.id}/start`);
    assert.strictEqual(info.sync.restored, false);
    assert.strictEqual(B.core.store.getSyncState(P.id).version, hubState.version);
    await B.call('POST', `/profiles/${P.id}/stop`);
    await B.waitIdle(P.id);
    assert.strictEqual(B.core.store.getSyncState(P.id).conflict, null);
  });
  await step('Hub thiếu file gói: trả lỗi 404, hub không sập', async () => {
    const dir = path.join(hubDir, 'bundles', P.id);
    const f = fs.readdirSync(dir).sort((a, b) => parseInt(b, 10) - parseInt(a, 10))[0];
    fs.renameSync(path.join(dir, f), path.join(dir, f + '.hidden'));
    const r = await fetch(`${hubUrl}/hub/v1/profiles/${P.id}/bundle`, { headers: { Authorization: `Bearer ${hubToken}` } });
    assert.strictEqual(r.status, 404);
    const ping = await fetch(`${hubUrl}/hub/v1/ping`, { headers: { Authorization: `Bearer ${hubToken}` } });
    assert.strictEqual(ping.status, 200);
    fs.renameSync(path.join(dir, f + '.hidden'), path.join(dir, f));
  });
  await step('Lệnh xoá giả mạo (chỉ có token hub, không có khoá đồng bộ) bị bỏ qua', async () => {
    const Q = await B.call('POST', '/profiles', { name: 'Profile Q' });
    await B.call('POST', '/sync/now');
    await A.call('POST', '/sync/now');
    assert.ok((await A.call('GET', '/profiles')).some((x) => x.id === Q.id));
    fs.mkdirSync(path.join(A.dataDir, 'profiles', Q.id), { recursive: true });
    const forged = [{ kind: 'profile', id: Q.id, updatedAt: '2999-01-01T00:00:00.000Z', deleted: true, blob: 'v1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' }];
    const r = await fetch(`${hubUrl}/hub/v1/catalog`, { method: 'POST', headers: { Authorization: `Bearer ${hubToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ records: forged }) });
    assert.strictEqual((await r.json()).applied, 0, 'hub phải từ chối mốc thời gian ở tương lai xa');
    forged[0].updatedAt = new Date().toISOString(); // lệnh xoá giả với mốc hợp lệ: hub nhận, máy khách phải bỏ qua
    const r2 = await fetch(`${hubUrl}/hub/v1/catalog`, { method: 'POST', headers: { Authorization: `Bearer ${hubToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ records: forged }) });
    assert.strictEqual((await r2.json()).applied, 1);
    await A.call('POST', '/sync/now');
    assert.ok((await A.call('GET', '/profiles')).some((x) => x.id === Q.id), 'profile bị xoá bởi lệnh giả');
    assert.ok(fs.existsSync(path.join(A.dataDir, 'profiles', Q.id)), 'thư mục bị xoá bởi lệnh giả');
    assert.ok(/không hợp lệ/.test((await A.call('GET', '/sync')).lastError || ''));
  });
  await step('Sửa tên ở B => A nhận; xoá ở A => B mất profile + thư mục', async () => {
    await B.call('PUT', `/profiles/${P.id}`, { name: 'Shop chính (đổi tên)' });
    await B.call('POST', '/sync/now');
    await A.call('POST', '/sync/now');
    assert.strictEqual((await A.call('GET', `/profiles/${P.id}`)).name, 'Shop chính (đổi tên)');
    await A.call('DELETE', `/profiles/${P.id}`);
    await A.call('POST', '/sync/now');
    await B.call('POST', '/sync/now');
    assert.ok(!(await B.call('GET', '/profiles')).some((x) => x.id === P.id));
    assert.ok(!fs.existsSync(path.join(B.dataDir, 'profiles', P.id)));
    assert.ok(fs.readdirSync(path.join(B.dataDir, 'trash')).some((n) => n.startsWith(P.id)), 'thư mục phải nằm trong thùng rác (xoá mềm)');
    assert.ok(fs.existsSync(path.join(hubDir, 'bundles', P.id)), 'hub giữ gói thêm 30 ngày phòng khôi phục');
  });

  for (const d of [A, B]) { await d.core.launcher.stopAll(); await d.core.sync.drain(); d.core.sync.stop(); d.srv.close(); }
  hubSrv.close();
  site.close();
  fs.rmSync(root, { recursive: true, force: true });
  const ok = results.filter(Boolean).length;
  console.log(`\n${ok}/${results.length} bước đạt`);
  process.exit(ok === results.length ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
