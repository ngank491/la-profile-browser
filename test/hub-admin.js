'use strict';
// Kiểm thử trang quản trị hub: thiết lập mật khẩu, đăng nhập, token riêng từng máy, thu hồi, danh sách máy,
// gỡ khoá profile, đổi mật khẩu, khởi động lại / quên mật khẩu, và LA gửi thông tin máy lên hub.
//   node test/hub-admin.js
const os = require('os');
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { createHubApp } = require('../src/hub/server');

const results = [];
const step = async (name, fn) => {
  try { await fn(); results.push(true); console.log('OK   ', name); }
  catch (e) { results.push(false); console.log('FAIL ', name, '\n     ', e.stack.split('\n').slice(0, 3).join('\n      ')); }
};

async function startHub(dataDir, token) {
  const hub = createHubApp({ dataDir, token });
  const srv = await new Promise((r) => { const s = hub.app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${srv.address().port}`;
  let cookie = null;
  const admin = async (method, p, body, { header = true, keepCookie = true } = {}) => {
    const r = await fetch(`${base}/admin/api${p}`, {
      method,
      headers: { ...(header ? { 'x-lapb-admin': '1' } : {}), ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const sc = r.headers.get('set-cookie');
    if (sc && keepCookie) cookie = sc.split(';')[0].endsWith('=') ? null : sc.split(';')[0];
    const j = await r.json().catch(() => ({}));
    return { status: r.status, body: j, setCookie: sc };
  };
  const hubCall = (method, p, tok, { headers = {}, json } = {}) => fetch(`${base}/hub/v1${p}`, {
    method, headers: { Authorization: `Bearer ${tok}`, ...(json ? { 'content-type': 'application/json' } : {}), ...headers }, body: json ? JSON.stringify(json) : undefined,
  });
  return {
    hub, srv, base, admin, hubCall,
    get cookie() { return cookie; }, set cookie(v) { cookie = v; },
    close: () => new Promise((r) => srv.close(r)),
  };
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lapb-hubadm-'));
  const dir = path.join(tmp, 'hub');
  const legacy = 'goc'.repeat(16);
  let H = await startHub(dir, legacy);
  const setupFile = path.join(dir, 'admin-setup-code');
  let code;
  let tokA;

  await step('Trang /admin mở được, / chuyển sang /admin, có chống nhúng iframe', async () => {
    const r = await fetch(`${H.base}/admin`);
    assert.strictEqual(r.status, 200);
    assert.match(await r.text(), /Quản trị Sync Hub/);
    assert.strictEqual(r.headers.get('x-frame-options'), 'DENY');
    const r2 = await fetch(`${H.base}/`, { redirect: 'manual' });
    assert.strictEqual(r2.status, 302);
    assert.strictEqual(r2.headers.get('location'), '/admin');
  });

  await step('Lần đầu: cần mã thiết lập trong file trên máy chủ; mã sai / thiếu header bị từ chối', async () => {
    const me = (await H.admin('GET', '/me')).body;
    assert.strictEqual(me.setup, true);
    assert.strictEqual(me.setupFile, setupFile);
    code = fs.readFileSync(setupFile, 'utf8').trim();
    assert.match(code, /^[A-Z0-9]{4}(-[A-Z0-9]{4}){3}$/);
    assert.strictEqual((fs.statSync(setupFile).mode & 0o777), 0o600);
    assert.strictEqual((await H.admin('POST', '/setup', { code, password: 'mat-khau-1' }, { header: false })).status, 403);
    assert.strictEqual((await H.admin('POST', '/setup', { code: 'AAAA-AAAA-AAAA-AAAA', password: 'mat-khau-1' })).status, 403);
    assert.strictEqual((await H.admin('POST', '/setup', { code, password: 'ngan' })).status, 400);
    assert.strictEqual((await H.admin('GET', '/overview')).status, 401);
  });

  await step('Đặt mật khẩu: vào luôn, cookie HttpOnly + SameSite=Strict, xoá file mã, không đặt lại được', async () => {
    const r = await H.admin('POST', '/setup', { code: code.toLowerCase(), password: 'mat-khau-1' });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.match(r.setCookie, /HttpOnly/);
    assert.match(r.setCookie, /SameSite=Strict/);
    assert.match(r.setCookie, /Path=\/admin/);
    assert.ok(!fs.existsSync(setupFile));
    assert.strictEqual((await H.admin('GET', '/me')).body.loggedIn, true);
    assert.strictEqual((await H.admin('POST', '/setup', { code, password: 'khac-khac-1' })).status, 409);
    const st = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    assert.ok(st.admin.hash && st.admin.salt && !JSON.stringify(st).includes('mat-khau-1'), 'chỉ lưu mã băm mật khẩu');
  });

  await step('Tổng quan: có token gốc; lệnh thay đổi thiếu header x-lapb-admin bị chặn (chống CSRF)', async () => {
    const o = (await H.admin('GET', '/overview')).body;
    assert.deepStrictEqual(o.tokens.map((t) => t.id), ['legacy']);
    assert.strictEqual(o.hub.profiles, 0);
    assert.strictEqual((await H.admin('POST', '/tokens', { label: 'x' }, { header: false })).status, 403);
  });

  await step('Tạo token riêng: chỉ hiện một lần, hub lưu mã băm, dùng được ngay', async () => {
    const r = await H.admin('POST', '/tokens', { label: 'Laptop Hoà' });
    assert.strictEqual(r.status, 200);
    tokA = r.body.token;
    assert.match(tokA, /^[a-f0-9]{48}$/);
    assert.strictEqual(r.body.hash, undefined);
    assert.ok(!fs.readFileSync(path.join(dir, 'state.json'), 'utf8').includes(tokA), 'không lưu token dạng rõ');
    assert.strictEqual((await H.hubCall('GET', '/ping', tokA)).status, 200);
    assert.strictEqual((await H.hubCall('GET', '/ping', legacy)).status, 200);
    assert.strictEqual((await H.hubCall('GET', '/ping', 'sai')).status, 401);
    const o = (await H.admin('GET', '/overview')).body;
    assert.strictEqual(o.tokens.find((t) => t.id === r.body.id).label, 'Laptop Hoà');
    assert.ok(o.tokens.find((t) => t.id === r.body.id).lastUsedAt);
  });

  await step('Danh sách máy: tên có dấu, phiên bản, token đang dùng; máy LA cũ nhận ra qua lệnh khoá', async () => {
    await H.hubCall('GET', '/catalog', tokA, { headers: { 'x-lapb-device-id': 'devA', 'x-lapb-device-name': encodeURIComponent('Máy Hoà'), 'x-lapb-version': '0.5.2', 'x-lapb-platform': 'win32' } });
    await H.hubCall('POST', '/profiles/p1/lock', legacy, { json: { deviceId: 'devOld', deviceName: 'PC cũ' } });
    const o = (await H.admin('GET', '/overview')).body;
    const a = o.devices.find((d) => d.id === 'devA');
    assert.strictEqual(a.name, 'Máy Hoà');
    assert.strictEqual(a.version, '0.5.2');
    assert.strictEqual(a.platform, 'win32');
    assert.strictEqual(a.tokenLabel, 'Laptop Hoà');
    assert.strictEqual(a.online, true);
    const old = o.devices.find((d) => d.id === 'devOld');
    assert.strictEqual(old.name, 'PC cũ');
    assert.strictEqual(old.tokenId, 'legacy');
    assert.strictEqual(old.openProfiles, 1);
    assert.deepStrictEqual(o.tokens.find((t) => t.id === 'legacy').devices, ['PC cũ']);
    assert.strictEqual(o.profiles.length, 0, 'khoá không tạo profile');
  });

  await step('Gỡ khoá profile của máy hỏng: máy khác mở được, máy cũ bị báo mất khoá', async () => {
    assert.strictEqual((await H.hubCall('POST', '/profiles/p1/lock', tokA, { json: { deviceId: 'devA', deviceName: 'Máy Hoà' } })).status, 423);
    assert.strictEqual((await H.admin('POST', '/profiles/p1/unlock')).status, 200);
    assert.strictEqual((await H.admin('POST', '/profiles/p1/unlock')).status, 404);
    assert.strictEqual((await H.hubCall('POST', '/profiles/p1/heartbeat', legacy, { json: { deviceId: 'devOld' } })).status, 409);
    assert.strictEqual((await H.hubCall('POST', '/profiles/p1/lock', tokA, { json: { deviceId: 'devA', deviceName: 'Máy Hoà' } })).status, 200);
  });

  await step('Thu hồi token: máy dùng token đó bị từ chối ngay; token gốc cũng thu hồi được', async () => {
    const id = (await H.admin('GET', '/overview')).body.tokens.find((t) => t.label === 'Laptop Hoà').id;
    assert.strictEqual((await H.admin('POST', `/tokens/${id}/delete`)).status, 400, 'chưa thu hồi thì không xoá');
    assert.strictEqual((await H.admin('POST', `/tokens/${id}/revoke`)).status, 200);
    const r = await H.hubCall('GET', '/ping', tokA);
    assert.strictEqual(r.status, 401);
    assert.match((await r.json()).error, /thu hồi/);
    const dev = (await H.admin('GET', '/overview')).body.devices.find((d) => d.id === 'devA');
    assert.strictEqual(dev.tokenRevoked, true);
    assert.strictEqual((await H.admin('POST', '/tokens/legacy/revoke')).status, 200);
    assert.strictEqual((await H.hubCall('GET', '/ping', legacy)).status, 401);
    assert.strictEqual((await H.admin('POST', `/tokens/${id}/delete`)).status, 200);
    assert.strictEqual((await H.admin('POST', '/tokens/zzz/revoke')).status, 404);
    assert.strictEqual((await H.admin('POST', '/devices/devA/forget')).status, 200);
    assert.ok(!(await H.admin('GET', '/overview')).body.devices.some((d) => d.id === 'devA'));
  });

  let tokB;
  await step('Đổi mật khẩu: phiên cũ bị đăng xuất, mật khẩu cũ hết dùng được', async () => {
    tokB = (await H.admin('POST', '/tokens', { label: 'PC văn phòng' })).body.token;
    const oldCookie = H.cookie;
    assert.strictEqual((await H.admin('POST', '/password', { current: 'sai-sai-sai', password: 'mat-khau-2' })).status, 403);
    assert.strictEqual((await H.admin('POST', '/password', { current: 'mat-khau-1', password: 'mat-khau-2' })).status, 200);
    const newCookie = H.cookie;
    H.cookie = oldCookie;
    assert.strictEqual((await H.admin('GET', '/overview')).status, 401);
    H.cookie = null;
    assert.strictEqual((await H.admin('POST', '/login', { password: 'mat-khau-1' })).status, 403);
    assert.strictEqual((await H.admin('POST', '/login', { password: 'mat-khau-2' })).status, 200);
    assert.notStrictEqual(H.cookie, newCookie);
    assert.strictEqual((await H.admin('POST', '/logout')).status, 200);
    assert.strictEqual((await H.admin('GET', '/overview')).status, 401);
  });

  await step('Khởi động lại hub: giữ mật khẩu, token, danh sách máy, token đã thu hồi vẫn bị chặn', async () => {
    H.hub.access.flush();
    await H.close();
    H = await startHub(dir, legacy);
    assert.strictEqual((await H.admin('GET', '/me')).body.setup, false);
    assert.ok(!fs.existsSync(setupFile));
    assert.strictEqual((await H.admin('POST', '/login', { password: 'mat-khau-2' })).status, 200);
    assert.strictEqual((await H.hubCall('GET', '/ping', tokB)).status, 200);
    assert.strictEqual((await H.hubCall('GET', '/ping', legacy)).status, 401);
    assert.ok((await H.admin('GET', '/overview')).body.devices.some((d) => d.id === 'devOld'));
  });

  await step('Sai mật khẩu 5 lần => tạm khoá 15 phút', async () => {
    H.cookie = null;
    for (let i = 0; i < 5; i++) assert.strictEqual((await H.admin('POST', '/login', { password: `sai-${i}-xxxx` })).status, 403);
    assert.strictEqual((await H.admin('POST', '/login', { password: 'mat-khau-2' })).status, 429);
  });

  await step('Quên mật khẩu: file reset-admin + khởi động lại => có mã thiết lập mới, token vẫn giữ', async () => {
    await H.close();
    fs.writeFileSync(path.join(dir, 'reset-admin'), '');
    H = await startHub(dir, legacy);
    assert.strictEqual((await H.admin('GET', '/me')).body.setup, true);
    assert.ok(!fs.existsSync(path.join(dir, 'reset-admin')));
    const c2 = fs.readFileSync(setupFile, 'utf8').trim();
    assert.notStrictEqual(c2, code);
    assert.strictEqual((await H.admin('POST', '/setup', { code: c2, password: 'mat-khau-3' })).status, 200);
    assert.strictEqual((await H.hubCall('GET', '/ping', tokB)).status, 200);
  });

  await step('LA gửi tên máy/phiên bản; máy mới kết nối bằng mã + token riêng', async () => {
    const { createApp, listen } = require('../src/server');
    const PKG = require('../package.json').version;
    const mk = async (name) => {
      const core = await createApp({ dataDir: path.join(tmp, name), headless: true });
      const srv = await listen(core.app, { port: 0 });
      const base = `http://127.0.0.1:${srv.address().port}/api`;
      const call = async (method, p, body) => {
        const r = await fetch(base + p, { method, headers: { Authorization: `Bearer ${core.token}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
        const j = await r.json();
        if (!r.ok) { const e = new Error(`${r.status} ${j.error}`); e.status = r.status; throw e; }
        return j;
      };
      return { core, srv, call };
    };
    const A = await mk('laA');
    const B = await mk('laB');
    try {
      await A.call('PUT', '/sync', { url: H.base, token: tokB, deviceName: 'Văn phòng tầng 2' });
      await A.call('POST', '/sync/generate-key');
      await A.call('PUT', '/sync', { enabled: true });
      await A.call('POST', '/sync/test');
      const codeA = (await A.call('GET', '/sync/connect-code')).code;
      const tokC = (await H.admin('POST', '/tokens', { label: 'Máy B' })).body.token;
      await B.call('POST', '/sync/connect-code', { code: codeA, token: tokC });
      await B.call('PUT', '/sync', { deviceName: 'Máy B' });
      await B.call('POST', '/sync/test');
      const o = (await H.admin('GET', '/overview')).body;
      const a = o.devices.find((d) => d.name === 'Văn phòng tầng 2');
      assert.ok(a, JSON.stringify(o.devices.map((d) => d.name)));
      assert.strictEqual(a.version, PKG);
      assert.strictEqual(a.tokenLabel, 'PC văn phòng');
      const b = o.devices.find((d) => d.name === 'Máy B');
      assert.ok(b);
      assert.strictEqual(b.tokenLabel, 'Máy B', 'máy B dùng token riêng, không dùng token trong mã');
      // thu hồi token của B: B báo rõ, A không ảnh hưởng
      await H.admin('POST', `/tokens/${o.tokens.find((t) => t.label === 'Máy B').id}/revoke`);
      await assert.rejects(B.call('POST', '/sync/test'), /thu hồi/);
      await A.call('POST', '/sync/test');
    } finally {
      for (const x of [A, B]) { x.core.sync.stop?.(); await x.core.launcher.stopAll(); x.srv.close(); }
    }
  });

  await H.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  const ok = results.filter(Boolean).length;
  console.log(`\n${ok}/${results.length} bước đạt`);
  process.exit(ok === results.length ? 0 : 1);
})();
