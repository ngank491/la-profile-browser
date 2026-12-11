'use strict';
// Kiểm thử cập nhật phần mềm: chữ ký, so phiên bản, tải + kiểm tra sha512, chống file giả.  node test/update.js
const os = require('os');
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const assert = require('assert');
const { Store } = require('../src/core/store');
const { Updater, cmpVersion } = require('../src/core/updater');
const { spawn } = require('child_process');
const { applyUpdate } = require('../electron/apply-update');

const results = [];
const step = async (name, fn) => {
  try { await fn(); results.push(true); console.log('OK   ', name); }
  catch (e) { results.push(false); console.log('FAIL ', name, '\n     ', e.message); }
};

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lapb-upd-'));
  const pub = path.join(root, 'pub');
  fs.mkdirSync(pub);
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' });
  const other = crypto.generateKeyPairSync('ed25519').privateKey;

  const publish = ({ version, body = Buffer.from(`zip ${version}`), key = privateKey, file = `LA-Profile-Browser-${version}-win-x64.zip`, sha = null }) => {
    fs.writeFileSync(path.join(pub, file.replace(/[\\/]/g, '_')), body);
    const raw = JSON.stringify({ version, file, size: body.length, sha512: sha || crypto.createHash('sha512').update(body).digest('base64'), notes: `ghi chú ${version}` });
    fs.writeFileSync(path.join(pub, 'release.json'), raw);
    fs.writeFileSync(path.join(pub, 'release.json.sig'), crypto.sign(null, Buffer.from(raw), key).toString('base64'));
  };
  const srv = http.createServer((req, res) => {
    const f = path.join(pub, decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/+/, ''));
    if (!f.startsWith(pub) || !fs.existsSync(f)) { res.statusCode = 404; return res.end('nf'); }
    res.end(fs.readFileSync(f));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));

  const dataDir = path.join(root, 'data');
  const store = await Store.open(dataDir);
  store.setSetting('updateUrl', `http://127.0.0.1:${srv.address().port}`);
  let installed = null;
  const up = new Updater({ store, dataDir, currentVersion: '0.3.0', pubKey: pubPem, installer: async (file, m) => { installed = { file, m }; } });

  await step('So phiên bản', async () => {
    assert.strictEqual(cmpVersion('0.10.0', '0.9.9'), 1);
    assert.strictEqual(cmpVersion('1.0', '1.0.0'), 0);
    assert.strictEqual(cmpVersion('0.3.0', '0.3.1'), -1);
  });
  await step('Máy chủ cùng phiên bản => không có bản mới', async () => {
    publish({ version: '0.3.0' });
    const s = await up.check();
    assert.strictEqual(s.available, false);
    await assert.rejects(up.install(), /mới nhất/);
  });
  await step('Có bản mới có chữ ký đúng => báo có bản mới + ghi chú', async () => {
    publish({ version: '0.4.0' });
    const s = await up.check();
    assert.strictEqual(s.available, true);
    assert.strictEqual(s.latest, '0.4.0');
    assert.strictEqual(s.notes, 'ghi chú 0.4.0');
  });
  await step('Chữ ký bằng khoá khác => từ chối', async () => {
    publish({ version: '9.9.9', key: other });
    await assert.rejects(up.check(), /Chữ ký/);
    assert.strictEqual(up.status().status, 'error');
  });
  await step('Sửa release.json sau khi ký => từ chối', async () => {
    publish({ version: '0.4.0' });
    const raw = fs.readFileSync(path.join(pub, 'release.json'), 'utf8').replace('0.4.0', '5.0.0');
    fs.writeFileSync(path.join(pub, 'release.json'), raw);
    await assert.rejects(up.check(), /Chữ ký/);
  });
  await step('Zip bị tráo (sha512 không khớp) => không cài', async () => {
    publish({ version: '0.4.0' });
    fs.writeFileSync(path.join(pub, 'LA-Profile-Browser-0.4.0-win-x64.zip'), Buffer.from('zip 0.4.X')); // cùng kích thước, khác nội dung
    installed = null;
    await assert.rejects(up.install(), /hỏng|không khớp/);
    assert.strictEqual(installed, null);
    assert.ok(!fs.readdirSync(path.join(dataDir, 'update')).some((f) => f.endsWith('.zip')), 'không được giữ file hỏng');
  });
  await step('Tên file có đường dẫn (../) => từ chối', async () => {
    publish({ version: '0.4.1', file: '../evil.zip' });
    await assert.rejects(up.check(), /không hợp lệ/);
  });
  await step('Bản mới hợp lệ => tải, kiểm tra, gọi trình cài với đúng file', async () => {
    const body = crypto.randomBytes(300000);
    publish({ version: '0.4.0', body });
    installed = null;
    const s = await up.install();
    assert.strictEqual(s.status, 'installing');
    assert.ok(installed && fs.readFileSync(installed.file).equals(body));
    assert.strictEqual(installed.m.version, '0.4.0');
  });
  await step('Kiểu GitHub Releases: release.json qua chuyển hướng "latest", file tải theo url cố định đã ký', async () => {
    const gh = path.join(root, 'gh');
    fs.mkdirSync(path.join(gh, 'v0.5.0'), { recursive: true });
    const srv2 = http.createServer((req, res) => {
      const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      const m = p.match(/^\/latest\/download\/([^/]+)$/);
      if (m) { res.statusCode = 302; res.setHeader('location', `/download/v0.5.0/${m[1]}`); return res.end(); }
      const f = path.join(gh, p.replace(/^\/download\//, ''));
      if (!f.startsWith(gh) || !fs.existsSync(f)) { res.statusCode = 404; return res.end('nf'); }
      res.end(fs.readFileSync(f));
    });
    await new Promise((r) => srv2.listen(0, '127.0.0.1', r));
    const origin = `http://127.0.0.1:${srv2.address().port}`;
    const body = Buffer.from('tgz 0.5.0');
    const file = 'LA-Profile-Browser-0.5.0-win-x64.tar.gz';
    fs.writeFileSync(path.join(gh, 'v0.5.0', file), body);
    const sign = (m) => {
      const raw = JSON.stringify(m);
      fs.writeFileSync(path.join(gh, 'v0.5.0', 'release.json'), raw);
      fs.writeFileSync(path.join(gh, 'v0.5.0', 'release.json.sig'), crypto.sign(null, Buffer.from(raw), privateKey).toString('base64'));
    };
    const base = { version: '0.5.0', file, size: body.length, sha512: crypto.createHash('sha512').update(body).digest('base64'), notes: 'gh' };
    try {
      store.setSetting('updateUrl', `${origin}/latest/download/`);
      // url trỏ sang máy chủ khác => từ chối dù chữ ký đúng
      sign({ ...base, url: `http://127.0.0.2:1/download/v0.5.0/${file}` });
      const upX = new Updater({ store, dataDir, currentVersion: '0.4.4', pubKey: pubPem, installer: async () => {} });
      await assert.rejects(upX.check(), /không thuộc máy chủ cập nhật/);
      sign({ ...base, url: `${origin}/download/v0.5.0/${file}` });
      let got = null;
      const upG = new Updater({ store, dataDir, currentVersion: '0.4.4', pubKey: pubPem, installer: async (f, m) => { got = { f, m }; } });
      const st = await upG.check();
      assert.strictEqual(st.available, true);
      assert.strictEqual(st.latest, '0.5.0');
      await upG.install();
      assert.strictEqual(fs.readFileSync(got.f, 'utf8'), 'tgz 0.5.0');
    } finally {
      srv2.close();
      store.setSetting('updateUrl', `http://127.0.0.1:${srv.address().port}`);
    }
  });
  await step('Máy còn lưu địa chỉ trang tải LAN cũ => tự chuyển sang GitHub', async () => {
    const { DEFAULT_URL } = require('../src/core/updater');
    assert.match(DEFAULT_URL, /^https:\/\/github\.com\/ngank491\/la-profile-browser\/releases\/latest\/download\/$/);
    const keep = store.getSetting('updateUrl');
    for (const old of ['http://192.168.1.8:8096/', 'http://192.168.1.8:8096', '']) {
      store.setSetting('updateUrl', old);
      assert.strictEqual(new Updater({ store, dataDir, currentVersion: '0.5.3', pubKey: pubPem }).url(), DEFAULT_URL);
    }
    store.setSetting('updateUrl', 'http://10.0.0.5:9000');
    assert.strictEqual(new Updater({ store, dataDir, currentVersion: '0.5.3', pubKey: pubPem }).url(), 'http://10.0.0.5:9000/');
    store.setSetting('updateUrl', keep);
  });
  await step('Không có trình cài (chế độ server) => báo không hỗ trợ', async () => {
    const up2 = new Updater({ store, dataDir, currentVersion: '0.3.0', pubKey: pubPem });
    assert.strictEqual((await up2.check()).supported, false);
    await assert.rejects(up2.install(), /không tự cập nhật/);
  });
  await step('Máy chủ không truy cập được => lỗi rõ ràng, không treo', async () => {
    const up3 = new Updater({ store, dataDir, currentVersion: '0.3.0', pubKey: pubPem });
    store.setSetting('updateUrl', 'http://127.0.0.1:9');
    await assert.rejects(up3.check(), /Không kết nối được máy chủ cập nhật/);
  });
  const mkApp = (dir, ver, extra = {}) => {
    fs.mkdirSync(path.join(dir, 'resources'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'LA Profile Browser.exe'), `exe ${ver}`);
    fs.writeFileSync(path.join(dir, 'resources', 'app.asar'), `asar ${ver}`);
    for (const [k, v] of Object.entries(extra)) { fs.mkdirSync(path.dirname(path.join(dir, k)), { recursive: true }); fs.writeFileSync(path.join(dir, k), v); }
  };
  await step('Áp dụng: chờ bản cũ thoát rồi mới chép đè, giữ file khác trong thư mục app', async () => {
    const target = path.join(root, 'app'); const source = path.join(root, 'staging');
    mkApp(target, '0.4.0', { 'ghi-chu-cua-toi.txt': 'đừng xoá' });
    mkApp(source, '0.4.2', { 'locales/vi.pak': 'moi' });
    const old = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 1500)']);
    const t0 = Date.now();
    await applyUpdate({ source, target, waitPid: old.pid, log: path.join(root, 'apply.log') });
    assert.ok(Date.now() - t0 >= 1200, 'phải chờ tiến trình cũ thoát');
    assert.strictEqual(fs.readFileSync(path.join(target, 'resources', 'app.asar'), 'utf8'), 'asar 0.4.2');
    assert.strictEqual(fs.readFileSync(path.join(target, 'locales', 'vi.pak'), 'utf8'), 'moi');
    assert.strictEqual(fs.readFileSync(path.join(target, 'ghi-chu-cua-toi.txt'), 'utf8'), 'đừng xoá');
  });
  await step('Áp dụng: file còn bị giữ thì thử lại đến khi được', async () => {
    const target = path.join(root, 'app2'); const source = path.join(root, 'staging2');
    mkApp(target, '0.4.0'); mkApp(source, '0.4.2');
    const locked = path.join(target, 'resources', 'app.asar');
    fs.chmodSync(locked, 0o444); // giả lập file đang bị khoá (không mở để ghi được)
    setTimeout(() => fs.chmodSync(locked, 0o644), 1200);
    const log = path.join(root, 'apply2.log');
    await applyUpdate({ source, target, waitPid: 0, log, retryDelayMs: 300 });
    assert.strictEqual(fs.readFileSync(path.join(target, 'resources', 'app.asar'), 'utf8'), 'asar 0.4.2');
    assert.ok(/chưa chép được/.test(fs.readFileSync(log, 'utf8')), 'phải ghi log lần thử thất bại');
  });
  await step('Áp dụng: từ chối ghi vào thư mục không phải thư mục app', async () => {
    const target = path.join(root, 'khong-phai-app'); fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'tai-lieu.docx'), 'x');
    await assert.rejects(applyUpdate({ source: path.join(root, 'staging'), target, waitPid: 0, log: path.join(root, 'a3.log') }), /không phải thư mục app/);
    assert.deepStrictEqual(fs.readdirSync(target), ['tai-lieu.docx']);
  });
  await step('Mở lại sau cập nhật: nhận ra thành công / chưa thành công (kèm log)', async () => {
    store.setSetting('updateUrl', `http://127.0.0.1:${srv.address().port}`);
    fs.mkdirSync(path.join(dataDir, 'update'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'update', 'update.log'), 'dòng 1\nLỖI: Access is denied\n');
    store.setSetting('pendingUpdate', { version: '0.4.2' });
    const failed = new Updater({ store, dataDir, currentVersion: '0.4.0', pubKey: pubPem });
    assert.strictEqual(failed.status().result.ok, false);
    assert.ok(/Access is denied/.test(failed.status().result.log));
    assert.strictEqual(store.getSetting('pendingUpdate'), null);
    store.setSetting('pendingUpdate', { version: '0.4.2' });
    const okUp = new Updater({ store, dataDir, currentVersion: '0.4.2', pubKey: pubPem });
    assert.strictEqual(okUp.status().result.ok, true);
    store.setSetting('pendingUpdate', { version: '0.4.3', from: '0.4.2' });
    const okUp2 = new Updater({ store, dataDir, currentVersion: '0.4.3', pubKey: pubPem });
    assert.ok(/từ bản 0\.4\.2 lên bản 0\.4\.3/.test(okUp2.status().result.message));
    assert.deepStrictEqual([okUp2.status().lastUpdate.from, okUp2.status().lastUpdate.to], ['0.4.2', '0.4.3']);
  });
  await step('App chạy từ zip/Temp => không cho cập nhật, báo rõ lý do', async () => {
    const inst = async () => { throw new Error('không được gọi'); };
    inst.info = () => ({ ok: false, temp: true, reason: 'Ứng dụng đang chạy thẳng từ trong file zip', installDir: 'C:\\Temp\\x' });
    const up4 = new Updater({ store, dataDir, currentVersion: '0.3.0', pubKey: pubPem, installer: inst });
    const st = await up4.check();
    assert.strictEqual(st.supported, false);
    await assert.rejects(up4.install(), /trong file zip/);
    assert.strictEqual(store.getSetting('pendingUpdate'), null);
  });

  srv.close();
  fs.rmSync(root, { recursive: true, force: true });
  const ok = results.filter(Boolean).length;
  console.log(`\n${ok}/${results.length} bước đạt`);
  process.exit(ok === results.length ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
