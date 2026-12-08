'use strict';
// Kiểm thử lõi ShardX (không cần Internet, không cần lõi thật):
//   - tải gói: đúng mã băm đã ghim mới cài; gói bị tráo / quá cỡ bị từ chối, không để lại gì
//   - giải nén chặn đường dẫn thoát ra ngoài (zip-slip)
//   - dựng fingerprint từ mẫu, áp múi giờ / ngôn ngữ / vị trí / nhiễu
//   - đổi cookie CDP <-> Playwright
//   - toàn luồng qua API với "lõi giả" (chỉ Linux/macOS): cài, tạo profile ShardX, mở, cookie, đóng
//   node test/shardx.js
const os = require('os');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const assert = require('assert');
const { ShardX, PIN, extractZip } = require('../src/core/shardx');
const { cdpToPw, pwToCdp } = require('../src/core/shardx-session');

const results = [];
const step = async (name, fn) => {
  try { await fn(); results.push(true); console.log('OK   ', name); }
  catch (e) { results.push(false); console.log('FAIL ', name, '\n     ', e.stack.split('\n').slice(0, 3).join('\n      ')); }
};

// Zip tối giản (không nén). entries: [{ name, data, mode }]
function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let off = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name);
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data || '');
    const crc = zlib.crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(0, 8);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(name.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE((3 << 8) | 20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(name.length, 28);
    const mode = e.mode ?? (e.name.endsWith('/') ? 0o40755 : 0o100644);
    ch.writeUInt32LE((mode << 16) >>> 0, 38);
    ch.writeUInt32LE(off, 42);
    locals.push(lh, name, data);
    centrals.push(ch, name);
    off += lh.length + name.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, end]);
}
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

// Mẫu thiết bị giả (rút gọn từ cấu trúc mẫu thật).
const template = (name, platform, ua, extra = {}) => ({
  name,
  navigator: { platform, user_agent: ua, hardware_concurrency: 8, device_memory: 8, language: 'en-US', languages: ['en-US', 'en'] },
  client_hints: { platform: platform === 'Win32' ? 'Windows' : platform, platform_version: '15.0.0', mobile: false, architecture: 'x86', bitness: '64', brand_version: '150', brand_full_version: '150.0.1.2' },
  screen: { width: 1920, height: 1080, avail_width: 1920, avail_height: 1040, device_pixel_ratio: 1 },
  window: { outer_width: 1920, outer_height: 1040, inner_width: 1920, inner_height: 950 },
  webgl: { vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4060)' },
  timezone: 'Europe/Warsaw', icu_locale: 'pl-PL',
  noise: { canvas: { enabled: false, seed: 0 }, audio: { enabled: false, seed: 0 } },
  ...extra,
});
const WIN_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36';
const MAC_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36';

// "Lõi giả": một script Node trả lời /json/version và vài lệnh CDP cấp trình duyệt, ghi lại tham số dòng lệnh.
const FAKE_ENGINE = `#!/usr/bin/env node
const http = require('http');
const fs = require('fs');
const { WebSocketServer } = require(${JSON.stringify(require.resolve('ws'))});
const args = process.argv.slice(2);
const get = (k) => (args.find((a) => a.startsWith(k + '=')) || '').slice(k.length + 1);
const port = Number(get('--remote-debugging-port'));
const udd = get('--user-data-dir');
fs.writeFileSync(udd + '/fake-args.json', JSON.stringify(args));
const cookies = [{ name: 'seed', value: '1', domain: '.example.com', path: '/', expires: -1, session: true, httpOnly: false, secure: true, sameSite: 'None' }];
const srv = http.createServer((req, res) => {
  if (req.url === '/json/version') return res.end(JSON.stringify({ Browser: 'Chrome/158.0.8127.88', webSocketDebuggerUrl: 'ws://127.0.0.1:' + port + '/devtools/browser/fake' }));
  res.statusCode = 404; res.end();
});
const wss = new WebSocketServer({ server: srv });
wss.on('connection', (ws) => ws.on('message', (d) => {
  const m = JSON.parse(d);
  const reply = (r) => ws.send(JSON.stringify({ id: m.id, result: r || {} }));
  const event = (method, params) => ws.send(JSON.stringify({ method, params }));
  switch (m.method) {
    case 'Target.setDiscoverTargets': reply(); event('Target.targetCreated', { targetInfo: { targetId: 'T1', type: 'page', url: 'about:blank' } }); break;
    case 'Storage.getCookies': reply({ cookies }); break;
    case 'Storage.setCookies': cookies.push(...m.params.cookies); reply(); break;
    case 'Target.createTarget': fs.writeFileSync(udd + '/fake-start.txt', m.params.url); reply({ targetId: 'T2' }); event('Target.targetCreated', { targetInfo: { targetId: 'T2', type: 'page', url: m.params.url } }); break;
    case 'Target.closeTarget': reply({ success: true }); event('Target.targetDestroyed', { targetId: m.params.targetId }); break;
    case 'Browser.close': reply(); fs.writeFileSync(udd + '/fake-closed.txt', '1'); setTimeout(() => process.exit(0), 50); break;
    default: reply();
  }
}));
srv.listen(port, '127.0.0.1');
`;

function fakePackages() {
  const engineZip = makeZip([
    { name: 'ShardX-Linux/' },
    { name: 'ShardX-Linux/chrome', data: FAKE_ENGINE, mode: 0o100755 },
    { name: 'ShardX-Linux/locales/en-US.pak', data: 'x' },
  ]);
  const fpZip = makeZip([
    { name: 'shardx-fingerprints/' },
    { name: 'shardx-fingerprints/win-a.json', data: JSON.stringify(template('win-a', 'Win32', WIN_UA)) },
    { name: 'shardx-fingerprints/win-b.json', data: JSON.stringify(template('win-b', 'Win32', WIN_UA)) },
    { name: 'shardx-fingerprints/mac-a.json', data: JSON.stringify(template('mac-a', 'MacIntel', MAC_UA)) },
  ]);
  const pin = {
    ...PIN,
    base: 'https://example.invalid',
    engine: { linux: { file: 'ShardX-Linux.zip', size: engineZip.length, sha256: sha(engineZip), dir: 'ShardX-Linux', exe: 'chrome' } },
    fingerprints: { file: 'ShardX-Fingerprints.zip', size: fpZip.length, sha256: sha(fpZip), dir: 'shardx-fingerprints' },
  };
  return { engineZip, fpZip, pin };
}

// fetch giả: map tên file -> Buffer
const fakeFetch = (files, log = []) => async (url) => {
  const name = url.split('/').pop();
  log.push(name);
  if (!files[name]) return new Response('no', { status: 404 });
  return new Response(files[name]);
};

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lapb-sx-'));
  const { engineZip, fpZip, pin } = fakePackages();

  await step('Gói lõi bị tráo (sai mã băm) bị từ chối, không cài, không để lại file', async () => {
    const dataDir = path.join(tmp, 'bad');
    const tampered = Buffer.from(engineZip); tampered[tampered.length - 30] ^= 1;
    const sx = new ShardX({ dataDir, pin, platform: 'linux', fetchImpl: fakeFetch({ 'ShardX-Linux.zip': tampered, 'ShardX-Fingerprints.zip': fpZip }) });
    await assert.rejects(sx.install(), /không khớp mã băm/);
    assert.strictEqual(sx.installed(), false);
    assert.strictEqual(sx.status().status, 'error');
    assert.deepStrictEqual(fs.readdirSync(path.join(dataDir, 'engines', '.download')), [], 'không còn file tải dở');
    assert.ok(!fs.existsSync(sx.engineDir()), 'không giải nén');
  });

  await step('Gói lớn hơn kích thước đã ghim bị dừng ngay khi tải', async () => {
    const dataDir = path.join(tmp, 'big');
    const sx = new ShardX({ dataDir, pin, platform: 'linux', fetchImpl: fakeFetch({ 'ShardX-Linux.zip': Buffer.concat([engineZip, Buffer.alloc(10)]) }) });
    await assert.rejects(sx.install(), /lớn hơn kích thước/);
    assert.strictEqual(sx.installed(), false);
  });

  await step('Máy không hỗ trợ (macOS) báo rõ, không tải', async () => {
    const log = [];
    const sx = new ShardX({ dataDir: path.join(tmp, 'mac'), pin, platform: 'darwin', fetchImpl: fakeFetch({}, log) });
    assert.strictEqual(sx.status().supported, false);
    assert.throws(() => sx.install(), /chỉ có cho Windows/);
    assert.strictEqual(log.length, 0);
  });

  await step('Chưa tải lõi: tạo fingerprint ShardX báo lỗi 400 dễ hiểu', async () => {
    const sx = new ShardX({ dataDir: path.join(tmp, 'none'), pin, platform: 'linux' });
    assert.throws(() => sx.buildProfileConfig('random:Windows'), (e) => e.status === 400 && /chưa tải lõi ShardX/.test(e.message));
  });

  await step('Giải nén chặn đường dẫn thoát ra ngoài (zip-slip)', async () => {
    const dest = path.join(tmp, 'slip', 'out');
    for (const evil of ['root/../../evil.txt', '/abs-evil.txt', 'root/..\\..\\evil2.txt']) {
      const z = path.join(tmp, 'slip.zip');
      fs.writeFileSync(z, makeZip([{ name: 'root/ok.txt', data: 'ok' }, { name: evil, data: 'pwn' }]));
      await assert.rejects(extractZip(z, dest, { strip: 'root' }), undefined, `phải từ chối ${evil}`);
    }
    assert.ok(!fs.existsSync(path.join(tmp, 'slip', 'evil.txt')));
    assert.ok(!fs.existsSync(path.join(tmp, 'evil.txt')));
    assert.ok(!fs.existsSync('/abs-evil.txt'));
  });

  const dataDir = path.join(tmp, 'good');
  const log = [];
  const sx = new ShardX({ dataDir, pin, platform: 'linux', fetchImpl: fakeFetch({ 'ShardX-Linux.zip': engineZip, 'ShardX-Fingerprints.zip': fpZip }, log) });

  await step('Gói đúng mã băm: cài được, giữ quyền chạy, liệt kê mẫu; gọi lại không tải nữa', async () => {
    const [a, b] = await Promise.all([sx.install(), sx.install()]); // bấm 2 lần cùng lúc => chỉ tải 1 lần
    assert.strictEqual(a.installed, true);
    assert.strictEqual(b.installed, true);
    assert.deepStrictEqual(log, ['ShardX-Linux.zip', 'ShardX-Fingerprints.zip']);
    assert.ok(fs.statSync(sx.binaryPath()).mode & 0o100, 'file chạy phải có quyền x');
    assert.ok(fs.existsSync(path.join(sx.engineDir(), 'locales', 'en-US.pak')));
    assert.strictEqual(sx.status().templates, 3);
    assert.deepStrictEqual(sx.templates().map((t) => `${t.id}:${t.os}`), ['mac-a:macOS', 'win-a:Windows', 'win-b:Windows']);
    await sx.install();
    assert.strictEqual(log.length, 2);
  });

  await step('Bản ghim mới: xoá lõi cũ sau khi cài bản mới', async () => {
    const old = path.join(sx.root(), 'shardx-157.0.0.0-deadbeef');
    fs.mkdirSync(old);
    sx._cleanupOld();
    assert.ok(!fs.existsSync(old));
    assert.ok(sx.installed());
  });

  let built;
  await step('Dựng fingerprint: mẫu theo hệ điều hành, seed riêng, mẫu lạ bị từ chối', async () => {
    built = sx.buildProfileConfig('random:Windows');
    assert.ok(['win-a', 'win-b'].includes(built.template));
    assert.match(built.seed, /^[0-9a-f]{32}$/);
    const mac = sx.buildProfileConfig('mac-a');
    assert.strictEqual(mac.template, 'mac-a');
    assert.notStrictEqual(mac.seed, built.seed);
    assert.throws(() => sx.buildProfileConfig('../../etc/passwd'), (e) => e.status === 400);
    assert.throws(() => sx.buildProfileConfig('random:Android'), (e) => e.status === 400);
  });

  await step('Cấu hình lần mở: phiên bản lõi 158, múi giờ/ngôn ngữ/vị trí theo IP, nhiễu cố định theo profile', async () => {
    const opts = { timezone: 'Asia/Ho_Chi_Minh', locale: 'vi-VN', geolocation: { latitude: 21.03, longitude: 105.85 }, noise: { canvas: true, audio: true } };
    const l = sx.launchConfig(built, opts);
    const c = l.config;
    assert.strictEqual(l.os, 'Windows');
    assert.match(c.navigator.user_agent, /Chrome\/158\.0\.0\.0/);
    assert.strictEqual(c.client_hints.brand_full_version, PIN.desktopVersions.Windows);
    assert.strictEqual(c.timezone, 'Asia/Ho_Chi_Minh');
    assert.strictEqual(c.icu_locale, 'vi-VN');
    assert.strictEqual(c.navigator.languages[0], 'vi-VN');
    assert.match(c.navigator.accept_language, /^vi-VN,vi;q=/);
    assert.deepStrictEqual(c.geolocation, { mode: 'manual', latitude: 21.03, longitude: 105.85, accuracy: 50 });
    for (const k of ['canvas', 'webgl', 'client_rects', 'audio']) assert.ok(c.noise[k]?.enabled && c.noise[k].seed > 0, `nhiễu ${k}`);
    // mở lần sau cho cùng profile => cùng seed nhiễu, cùng phần cứng
    const l2 = sx.launchConfig(built, opts);
    assert.strictEqual(l2.config.noise.canvas.seed, c.noise.canvas.seed);
    assert.strictEqual(l2.config.navigator.hardware_concurrency, c.navigator.hardware_concurrency);
    // không vị trí, không nhiễu
    const l3 = sx.launchConfig(built, { timezone: 'UTC' });
    assert.strictEqual(l3.config.geolocation, undefined);
    assert.ok(!l3.config.noise?.canvas?.enabled);
    // fingerprint gốc của profile không bị sửa
    assert.strictEqual(built.config.timezone, 'Europe/Warsaw');
  });

  await step('Đổi cookie CDP <-> Playwright giữ hạn, phiên, SameSite', async () => {
    const pw = cdpToPw({ name: 'a', value: '1', domain: '.x.com', path: '/', expires: 1900000000, session: false, httpOnly: true, secure: true, sameSite: 'Strict', size: 2 });
    assert.deepStrictEqual(pw, { name: 'a', value: '1', domain: '.x.com', path: '/', expires: 1900000000, httpOnly: true, secure: true, sameSite: 'Strict' });
    assert.strictEqual(cdpToPw({ name: 'b', value: '', domain: 'x.com', path: '/', expires: 1900000000, session: true }).expires, -1);
    assert.strictEqual(cdpToPw({ name: 'b', value: '', domain: 'x.com', path: '/', expires: -1 }).sameSite, 'Lax');
    assert.deepStrictEqual(pwToCdp({ name: 'c', value: '2', domain: 'x.com', path: '/p', expires: -1, sameSite: 'None', secure: true }),
      { name: 'c', value: '2', domain: 'x.com', path: '/p', secure: true, httpOnly: false, sameSite: 'None' });
    assert.strictEqual(pwToCdp({ name: 'd', value: '', domain: 'x.com', expires: 1900000000, sameSite: 'weird' }).sameSite, undefined);
  });

  if (process.platform === 'win32') {
    console.log('SKIP  toàn luồng với lõi giả (cần Linux/macOS)');
  } else {
    await step('Toàn luồng qua API với lõi giả: cài, tạo profile ShardX, mở, cookie, đóng', async () => {
      const { createApp, listen } = require('../src/server');
      const apiDir = path.join(tmp, 'api');
      const { app, launcher, shardx, token } = await createApp({ dataDir: apiDir, headless: true });
      shardx.pin = pin;
      shardx.platform = 'linux';
      shardx.fetch = fakeFetch({ 'ShardX-Linux.zip': engineZip, 'ShardX-Fingerprints.zip': fpZip });
      const srv = await listen(app, { port: 0 });
      const base = `http://127.0.0.1:${srv.address().port}/api`;
      const call = async (method, p, body) => {
        const r = await fetch(base + p, { method, headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
        const j = await r.json();
        if (!r.ok) { const e = new Error(`${r.status} ${j.error}`); e.status = r.status; throw e; }
        return j;
      };
      try {
        // chưa cài: tạo profile ShardX bị từ chối, profile Chrome vẫn bình thường
        await assert.rejects(call('POST', '/profiles', { name: 'X', fingerprint: { engine: 'shardx' } }), (e) => e.status === 400);
        await assert.rejects(call('POST', '/profiles', { name: 'X', fingerprint: { engine: 'firefox' } }), (e) => e.status === 400);
        const chromeP = await call('POST', '/profiles', { name: 'Thường' });
        assert.notStrictEqual(chromeP.fingerprint.engine, 'shardx');

        const st0 = await call('GET', '/shardx');
        assert.strictEqual(st0.installed, false);
        assert.match(st0.license, /đóng mã/);
        await call('POST', '/shardx/install');
        for (let i = 0; i < 100 && !(await call('GET', '/shardx')).installed; i++) await new Promise((r) => setTimeout(r, 50));
        assert.strictEqual((await call('GET', '/shardx')).installed, true);
        const tpls = await call('GET', '/shardx/templates');
        assert.strictEqual(tpls.length, 3);

        const p = await call('POST', '/profiles', { name: 'SX', startUrl: 'https://example.com/', fingerprint: { engine: 'shardx', shardxTemplate: 'mac-a' } });
        assert.strictEqual(p.fingerprint.engine, 'shardx');
        assert.strictEqual(p.fingerprint.shardx.template, 'mac-a');
        // đổi mẫu => dựng lại; sửa thứ khác => giữ nguyên seed
        const p2 = await call('PUT', `/profiles/${p.id}`, { fingerprint: { shardxTemplate: 'win-a' } });
        assert.strictEqual(p2.fingerprint.shardx.template, 'win-a');
        const p3 = await call('PUT', `/profiles/${p.id}`, { fingerprint: { noise: { canvas: true, audio: false } } });
        assert.strictEqual(p3.fingerprint.shardx.seed, p2.fingerprint.shardx.seed);
        const p4 = await call('POST', `/profiles/${p.id}/regenerate-fingerprint`);
        assert.strictEqual(p4.fingerprint.engine, 'shardx');
        assert.strictEqual(p4.fingerprint.shardx.template, 'win-a');
        assert.notStrictEqual(p4.fingerprint.shardx.seed, p2.fingerprint.shardx.seed);

        const bulk = await call('POST', '/profiles/bulk', { prefix: 'B', count: 2, fingerprint: { engine: 'shardx', shardxTemplate: 'random:macOS' } });
        assert.strictEqual(bulk.created, 2);
        const all = await call('GET', '/profiles');
        assert.strictEqual(all.filter((x) => x.fingerprint.shardx?.template === 'mac-a').length, 2);

        const info = await call('POST', `/profiles/${p.id}/start`);
        assert.strictEqual(info.engine, 'shardx');
        assert.strictEqual(info.template, 'win-a');
        assert.strictEqual(info.device, 'Windows');
        assert.match(info.wsEndpoint, /^ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\//);
        const udd = launcher.profileDir(p.id);
        const args = JSON.parse(fs.readFileSync(path.join(udd, 'fake-args.json'), 'utf8'));
        const fpArg = args.find((a) => a.startsWith('--fingerprint-profile='));
        assert.ok(fpArg, 'có --fingerprint-profile');
        assert.ok(args.includes('--remote-debugging-address=127.0.0.1'));
        assert.ok(args.includes('--headless=new'));
        assert.ok(!args.some((a) => /remote-debugging-pipe|enable-automation/.test(a)), 'không có cờ tự động hoá');
        assert.ok(args.includes('--shardx-webrtc-policy=tcp_only'));
        const launched = JSON.parse(fs.readFileSync(fpArg.split('=').slice(1).join('='), 'utf8'));
        assert.strictEqual(launched.timezone, Intl.DateTimeFormat().resolvedOptions().timeZone, 'không proxy => múi giờ máy, không phải của mẫu');
        assert.ok(launched.noise.canvas.enabled);
        assert.ok(!launched.noise.audio?.enabled);
        assert.strictEqual(fs.readFileSync(path.join(udd, 'fake-start.txt'), 'utf8'), 'https://example.com/');
        // mở lần nữa khi đang mở => trả về phiên đang chạy, không mở lõi thứ hai
        assert.strictEqual((await call('POST', `/profiles/${p.id}/start`)).cdpPort, info.cdpPort);

        const ck = await launcher.running.get(p.id).context.cookies();
        assert.deepStrictEqual(ck.map((c) => c.name), ['seed']);
        assert.strictEqual(ck[0].expires, -1);

        await call('POST', `/profiles/${p.id}/stop`);
        assert.ok(fs.existsSync(path.join(udd, 'fake-closed.txt')), 'đóng bằng Browser.close');
        assert.strictEqual(launcher.isOpen(p.id), false);
        const after = (await call('GET', '/profiles')).find((x) => x.id === p.id);
        assert.ok(!after.running);
      } finally {
        await launcher.stopAll();
        srv.close();
      }
    });
  }

  fs.rmSync(tmp, { recursive: true, force: true });
  const ok = results.filter(Boolean).length;
  console.log(`\n${ok}/${results.length} bước đạt`);
  process.exit(ok === results.length ? 0 : 1);
})();
