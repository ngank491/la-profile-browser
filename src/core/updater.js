'use strict';
// Cập nhật phần mềm từ GitHub Releases (mặc định) hoặc một máy chủ khác đặt trong Cài đặt.
//
// Máy chủ có: release.json (phiên bản, tên file zip, sha512, kích thước, ghi chú)
//             release.json.sig (chữ ký Ed25519 của đúng nội dung release.json)
//             <file zip của bản mới>
// App chỉ tin release.json có chữ ký khớp khoá công khai nhúng sẵn (update-pubkey.js), rồi chỉ cài
// file zip có sha512 khớp release.json => kẻ xấu trong LAN (hoặc ai sửa được trang tải) không đẩy
// được bản cập nhật giả, kể cả khi trang tải chạy HTTP thường.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { httpError } = require('./store');
const PUBKEY = require('./update-pubkey');

// GitHub chuyển .../releases/latest/download/<file> sang file của Release mới nhất.
const DEFAULT_URL = 'https://github.com/ngank491/la-profile-browser/releases/latest/download/';
// Trang tải trong LAN dùng tới bản 0.5.2: máy nào còn lưu địa chỉ này thì chuyển sang GitHub.
const LEGACY_URLS = new Set(['http://192.168.1.8:8096/', 'http://192.168.1.8:8096']);
const CHECK_EVERY_MS = 6 * 3600 * 1000;

function cmpVersion(a, b) {
  const pa = String(a).split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b).split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

function verifyManifest(raw, sigB64, pubPem = PUBKEY) {
  let sig;
  try { sig = Buffer.from(String(sigB64).trim(), 'base64'); } catch { return false; }
  if (sig.length !== 64) return false;
  try { return crypto.verify(null, Buffer.from(raw), crypto.createPublicKey(pubPem), sig); } catch { return false; }
}

class Updater {
  // installer: hàm (zipPath, manifest) => Promise — do vỏ Electron cung cấp; không có => chỉ báo phiên bản
  constructor({ store, dataDir, currentVersion, installer = null, pubKey = PUBKEY }) {
    this.store = store;
    this.dataDir = dataDir;
    this.current = currentVersion;
    this.installer = installer;
    this.pubKey = pubKey;
    this.state = { status: 'idle', latest: null, notes: '', error: null, progress: 0, lastCheck: null };
    this.manifest = null;
    this.result = null; // kết quả lần cập nhật trước (thành công / chưa thành công)
    this._checkPending();
  }

  // Lần trước bấm cập nhật rồi app thoát: giờ mở lại => đã lên bản mới chưa?
  _checkPending() {
    const p = this.store.getSetting('pendingUpdate', null);
    if (!p) return;
    this.store.setSetting('pendingUpdate', null);
    if (cmpVersion(this.current, p.version) >= 0) {
      const from = p.from && cmpVersion(p.from, this.current) < 0 ? p.from : null;
      this.result = { ok: true, version: p.version, message: from ? `Đã cập nhật từ bản ${from} lên bản ${this.current}.` : `Đã cập nhật lên bản ${this.current}.` };
      this.store.setSetting('lastUpdate', { from, to: this.current, at: new Date().toISOString() });
    } else {
      let tail = '';
      try {
        tail = fs.readFileSync(path.join(this.dataDir, 'update', 'update.log'), 'utf8').trim().split('\n').slice(-6).join('\n');
      } catch { /* chưa có log */ }
      this.result = {
        ok: false, version: p.version,
        message: `Lần cập nhật lên ${p.version} chưa thành công — vẫn đang chạy bản ${this.current}.`,
        log: tail,
      };
      Object.assign(this.state, { status: 'error', error: this.result.message });
    }
  }

  url() {
    let u = this.store.getSetting('updateUrl', '') || DEFAULT_URL;
    if (LEGACY_URLS.has(u)) u = DEFAULT_URL;
    return u.endsWith('/') ? u : `${u}/`;
  }
  setUrl(u) {
    const s = String(u || '').trim();
    if (s && !/^https?:\/\/\S+$/i.test(s)) throw httpError(400, 'Địa chỉ máy chủ cập nhật không hợp lệ');
    this.store.setSetting('updateUrl', s);
    this.manifest = null;
    this.state = { ...this.state, status: 'idle', latest: null, notes: '', error: null };
  }

  status() {
    const install = this.installer && typeof this.installer.info === 'function' ? this.installer.info() : null;
    return {
      current: this.current, url: this.url(), supported: !!this.installer && (!install || install.ok),
      install, result: this.result, lastUpdate: this.store.getSetting('lastUpdate', null),
      available: !!(this.manifest && cmpVersion(this.manifest.version, this.current) > 0),
      ...this.state,
    };
  }

  start() {
    const run = () => this.check().catch(() => {});
    this.t1 = setTimeout(run, 15 * 1000);
    this.t2 = setInterval(run, CHECK_EVERY_MS);
    this.t1.unref?.(); this.t2.unref?.();
  }
  stop() { clearTimeout(this.t1); clearInterval(this.t2); }

  async _fetch(name, { timeoutMs = 15000 } = {}) {
    let res;
    try {
      res = await fetch(new URL(name, this.url()), { signal: AbortSignal.timeout(timeoutMs), cache: 'no-store' });
    } catch (e) {
      throw httpError(503, `Không kết nối được máy chủ cập nhật ${this.url()} (${e.cause?.code || e.name})`);
    }
    if (!res.ok) throw httpError(502, `Máy chủ cập nhật trả lỗi ${res.status} cho ${name}`);
    return res;
  }

  async check() {
    if (this.state.status === 'downloading' || this.state.status === 'installing') return this.status();
    this.state.status = 'checking';
    try {
      const raw = await (await this._fetch('release.json')).text();
      const sig = await (await this._fetch('release.json.sig')).text();
      if (!verifyManifest(raw, sig, this.pubKey)) throw httpError(502, 'Chữ ký bản cập nhật không hợp lệ — bỏ qua (có thể bị giả mạo)');
      const m = JSON.parse(raw);
      if (!m || typeof m.version !== 'string' || typeof m.file !== 'string' || typeof m.sha512 !== 'string' || !(m.size > 0)) {
        throw httpError(502, 'release.json thiếu thông tin');
      }
      if (/[\\/]|\.\./.test(m.file)) throw httpError(502, 'Tên file cập nhật không hợp lệ');
      // url: đường dẫn cố định tới file của đúng Release này (tránh "latest" đổi giữa chừng).
      // Phải cùng máy chủ với release.json; file vẫn được kiểm tra sha512 đã ký.
      if (m.url !== undefined) {
        let u;
        try { u = new URL(m.url); } catch { throw httpError(502, 'Địa chỉ file cập nhật không hợp lệ'); }
        if (u.origin !== new URL(this.url()).origin) throw httpError(502, 'Địa chỉ file cập nhật không thuộc máy chủ cập nhật');
      }
      this.manifest = m;
      Object.assign(this.state, { status: 'idle', latest: m.version, notes: String(m.notes || ''), error: null, lastCheck: new Date().toISOString() });
    } catch (e) {
      Object.assign(this.state, { status: 'error', error: e.message, lastCheck: new Date().toISOString() });
      throw e;
    }
    return this.status();
  }

  dismissResult() { this.result = null; }

  dir() { const d = path.join(this.dataDir, 'update'); fs.mkdirSync(d, { recursive: true }); return d; }

  // Tải file zip (nếu chưa có bản đúng sha512) => trả về đường dẫn file đã kiểm tra.
  async download() {
    const m = this.manifest;
    if (!m) throw httpError(400, 'Chưa kiểm tra cập nhật');
    const file = path.join(this.dir(), m.file);
    if (fs.existsSync(file) && fs.statSync(file).size === m.size && await this._sha512(file) === m.sha512) return file;
    // dọn bản tải cũ
    for (const f of fs.readdirSync(this.dir())) if (/\.(zip|part|tgz|gz)$/i.test(f)) fs.rmSync(path.join(this.dir(), f), { force: true });
    this.state.status = 'downloading';
    this.state.progress = 0;
    const part = `${file}.part`;
    try {
      const res = await this._fetch(m.url || m.file, { timeoutMs: 60 * 60 * 1000 });
      const hash = crypto.createHash('sha512');
      let got = 0;
      const meter = new Transform({
        transform: (chunk, enc, cb) => {
          got += chunk.length;
          if (got > m.size) return cb(new Error('File tải về lớn hơn khai báo'));
          hash.update(chunk);
          this.state.progress = Math.round((got / m.size) * 100);
          cb(null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(res.body), meter, fs.createWriteStream(part));
      if (got !== m.size || hash.digest('base64') !== m.sha512) throw httpError(502, 'File cập nhật tải về bị hỏng hoặc không khớp chữ ký');
      fs.renameSync(part, file);
      this.state.status = 'idle';
      return file;
    } catch (e) {
      fs.rmSync(part, { force: true });
      Object.assign(this.state, { status: 'error', error: e.message });
      throw e.status ? e : httpError(502, `Tải bản cập nhật lỗi: ${e.message}`);
    }
  }

  async _sha512(file) {
    const h = crypto.createHash('sha512');
    await pipeline(fs.createReadStream(file), new Transform({ transform(c, e, cb) { h.update(c); cb(); } }));
    return h.digest('base64');
  }

  async install() {
    if (!this.installer) throw httpError(400, 'Bản đang chạy không tự cập nhật được (chế độ server: dùng git pull)');
    await this.check();
    if (!this.status().available) throw httpError(400, 'Đang dùng bản mới nhất');
    const info = typeof this.installer.info === 'function' ? this.installer.info() : { ok: true };
    if (!info.ok) throw httpError(400, info.reason);
    const file = await this.download();
    this.state.status = 'installing';
    this.store.setSetting('pendingUpdate', { version: this.manifest.version, from: this.current, at: new Date().toISOString() });
    try {
      await this.installer(file, this.manifest);
    } catch (e) {
      this.store.setSetting('pendingUpdate', null);
      Object.assign(this.state, { status: 'error', error: e.message });
      throw e;
    }
    return this.status();
  }
}

module.exports = { Updater, verifyManifest, cmpVersion, DEFAULT_URL, LEGACY_URLS };
