'use strict';
// Lõi ShardX — Chromium 158 đã vá, đổi fingerprint ngay trong mã C++ của trình duyệt
// (https://github.com/ProxyShard/ShardBrowser). Là TUỲ CHỌN cho từng profile; mặc định vẫn là Chrome/Edge thật.
//
// Lõi là file chạy ĐÓNG MÃ, giấy phép riêng: dùng cá nhân / quản lý tài khoản của mình được phép,
// CẤM dùng trong sản phẩm antidetect thương mại, cấm dịch ngược. Vì vậy:
//   - LA không đóng gói lõi; mỗi máy tự tải từ CDN của họ khi người dùng bấm "Tải lõi".
//   - Gói tải về phải khớp đúng kích thước + SHA-256 GHIM SẴN dưới đây (đã kiểm tra trước khi phát hành LA).
//     Lõi mới của họ chỉ được dùng khi LA phát hành bản mới với mã băm mới — không tự nhận bản lạ.
//
// File fingerprint.json cho lõi được dựng bằng phần SDK của họ (MIT) chép trong src/vendor/shardx-sdk.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');
const { Transform } = require('stream');
const yauzl = require('yauzl');
const { httpError } = require('./store');
const sdkProfile = require('../vendor/shardx-sdk/profile');
const sdkRandom = require('../vendor/shardx-sdk/randomize');
const sdkScreen = require('../vendor/shardx-sdk/screen');
const sdkLang = require('../vendor/shardx-sdk/languages');
const { RETIRED_TEMPLATES } = require('../vendor/shardx-sdk/runtime');

// Ghim theo runtime.json revision 1 / engine_build 1 của ShardBrowser (kiểm tra ngày 08/12/2026).
const PIN = {
  chromiumVersion: '158.0.8127.88',
  engineBuild: '1',
  greaseBrand: 'Not.A/Brand',
  greaseVersion: '24',
  androidVersion: '158.0.8127.42',
  desktopVersions: { macOS: '158.0.8127.108', Windows: '158.0.8127.108', Linux: '158.0.8127.107' },
  tls: {
    signature_algorithms: [2308, 2309, 2310, 1027, 2052, 1025, 1283, 2053, 1281, 2054, 1537],
    cipher_suites: [4865, 4866, 4867, 49195, 49199, 49196, 49200, 52393, 52392, 49171, 49172, 156, 157, 47, 53],
  },
  base: 'https://pub-e57a7c60f6934eb09a6600bf2fc59cdc.r2.dev',
  engine: {
    win32: { file: 'ShardX-Windows.zip', size: 206063224, sha256: '8ae1706612836f6d5047f528d75a3508fba51b7a5fe469dc4ef08af4417619c9', dir: 'ShardX-Windows', exe: 'chrome.exe' },
    linux: { file: 'ShardX-Linux.zip', size: 210475040, sha256: 'af892eb70ee3374d6932e7d70b1947da40883fd9f22480a512f9d7e962ba8c8e', dir: 'ShardX-Linux', exe: 'chrome' },
  },
  fingerprints: { file: 'ShardX-Fingerprints.zip', size: 721084, sha256: 'eb011924c4948338cd1b06f68ec8c05f3dc5df8d296fee5c5a10aa910152a898', dir: 'shardx-fingerprints' },
};

const LICENSE_NOTE = 'Lõi ShardX là phần mềm đóng mã của nhóm ShardBrowser: được dùng cho mục đích cá nhân và quản lý tài khoản của chính mình; '
  + 'không được dùng trong sản phẩm/dịch vụ antidetect thương mại, không được dịch ngược hay phát hành lại bản đã sửa.';

const TEMPLATE_RE = /^[a-z0-9][a-z0-9._-]{1,80}$/;

function osOfPlatform(platform, mobile) {
  if (mobile) return 'Android';
  const p = String(platform || '').toLowerCase();
  if (p.startsWith('win')) return 'Windows';
  if (p.startsWith('mac')) return 'macOS';
  if (p.startsWith('linux') || p.startsWith('x11')) return 'Linux';
  return 'Khác';
}

// Đọc .zip có kiểm tra đường dẫn (chống "zip slip") và giữ quyền chạy trên Linux/macOS.
function extractZip(file, dest, { strip = null } = {}) {
  return new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true, autoClose: true }, (err, zip) => {
      if (err) return reject(err);
      const root = path.resolve(dest);
      zip.on('error', reject);
      zip.on('end', resolve);
      zip.on('entry', (entry) => {
        let name = entry.fileName.replace(/\\/g, '/');
        if (strip) {
          if (!name.startsWith(`${strip}/`)) { zip.readEntry(); return; }
          name = name.slice(strip.length + 1);
        }
        if (!name) { zip.readEntry(); return; }
        const out = path.resolve(root, name);
        if (out !== root && !out.startsWith(root + path.sep)) { reject(new Error(`Gói có đường dẫn lạ: ${entry.fileName}`)); zip.close(); return; }
        if (name.endsWith('/')) { fs.mkdirSync(out, { recursive: true }); zip.readEntry(); return; }
        fs.mkdirSync(path.dirname(out), { recursive: true });
        zip.openReadStream(entry, (e2, rs) => {
          if (e2) { reject(e2); return; }
          const mode = (entry.externalFileAttributes >>> 16) & 0o777;
          const ws = fs.createWriteStream(out, mode ? { mode } : {});
          pipeline(rs, ws).then(() => zip.readEntry(), reject);
        });
      });
      zip.readEntry();
    });
  });
}

class ShardX {
  constructor({ dataDir, fetchImpl = globalThis.fetch, pin = PIN, platform = process.platform }) {
    this.dataDir = dataDir;
    this.fetch = fetchImpl;
    this.pin = pin;
    this.platform = platform;
    this.state = { status: 'idle', phase: null, progress: 0, error: null };
    this._installing = null;
    this._templates = null;
  }

  spec() { return this.pin.engine[this.platform] || null; }
  root() { return path.join(this.dataDir, 'engines'); }
  engineDir() { const s = this.spec(); return s ? path.join(this.root(), `shardx-${this.pin.chromiumVersion}-${s.sha256.slice(0, 8)}`) : null; }
  fingerprintsDir() { return path.join(this.root(), `shardx-fp-${this.pin.fingerprints.sha256.slice(0, 8)}`); }
  binaryPath() { const s = this.spec(); return s ? path.join(this.engineDir(), s.exe) : null; }

  installed() {
    const s = this.spec();
    if (!s) return false;
    return fs.existsSync(path.join(this.engineDir(), '.lapb-ok')) && fs.existsSync(this.binaryPath())
      && fs.existsSync(path.join(this.fingerprintsDir(), '.lapb-ok'));
  }

  status() {
    const s = this.spec();
    return {
      supported: !!s, installed: this.installed(), version: this.pin.chromiumVersion,
      sha256: s ? s.sha256 : null, size: s ? s.size + this.pin.fingerprints.size : null,
      license: LICENSE_NOTE, templates: this.installed() ? this.templates().length : 0,
      ...this.state,
    };
  }

  install() {
    if (!this.spec()) throw httpError(400, 'Lõi ShardX chỉ có cho Windows x64 và Linux x64');
    if (this.installed()) return Promise.resolve(this.status());
    if (!this._installing) {
      this.state = { status: 'downloading', phase: 'engine', progress: 0, error: null };
      this._installing = this._install()
        .then(() => { this.state = { status: 'idle', phase: null, progress: 100, error: null }; this._templates = null; })
        .catch((e) => { this.state = { status: 'error', phase: null, progress: 0, error: e.message }; throw e; })
        .finally(() => { this._installing = null; });
      this._installing.catch(() => {});
    }
    return this._installing.then(() => this.status());
  }

  async _install() {
    const s = this.spec();
    const fpSpec = this.pin.fingerprints;
    const total = s.size + fpSpec.size;
    fs.mkdirSync(this.root(), { recursive: true });
    if (!fs.existsSync(path.join(this.engineDir(), '.lapb-ok'))) {
      const zip = await this._download(s, 0, total);
      this.state.phase = 'extract';
      await this._extractTo(zip, this.engineDir(), s.dir);
      if (!fs.existsSync(this.binaryPath())) throw new Error(`Gói lõi thiếu ${s.exe}`);
      fs.writeFileSync(path.join(this.engineDir(), '.lapb-ok'), JSON.stringify({ sha256: s.sha256, at: new Date().toISOString() }));
      fs.rmSync(zip, { force: true });
    }
    if (!fs.existsSync(path.join(this.fingerprintsDir(), '.lapb-ok'))) {
      this.state.phase = 'fingerprints';
      const zip = await this._download(fpSpec, s.size, total);
      await this._extractTo(zip, this.fingerprintsDir(), fpSpec.dir);
      fs.writeFileSync(path.join(this.fingerprintsDir(), '.lapb-ok'), JSON.stringify({ sha256: fpSpec.sha256, at: new Date().toISOString() }));
      fs.rmSync(zip, { force: true });
    }
    this._cleanupOld();
  }

  // Tải về .part, đếm SHA-256 trong lúc tải; sai kích thước hoặc mã băm => xoá, báo lỗi.
  async _download(spec, doneBefore, total) {
    const dir = path.join(this.root(), '.download');
    fs.mkdirSync(dir, { recursive: true });
    const final = path.join(dir, spec.file);
    const part = `${final}.part`;
    fs.rmSync(part, { force: true });
    let res;
    try {
      res = await this.fetch(`${this.pin.base}/${spec.file}`);
    } catch (e) {
      throw new Error(`Không tải được ${spec.file}: ${e.message}`);
    }
    if (!res.ok || !res.body) throw new Error(`Không tải được ${spec.file}: HTTP ${res.status}`);
    const hash = crypto.createHash('sha256');
    let got = 0;
    const self = this;
    const meter = new Transform({
      transform(chunk, _enc, cb) {
        got += chunk.length;
        if (got > spec.size) { cb(new Error(`${spec.file} lớn hơn kích thước đã ghim — từ chối`)); return; }
        hash.update(chunk);
        self.state.progress = Math.floor(((doneBefore + got) / total) * 100);
        cb(null, chunk);
      },
    });
    const { Readable } = require('stream');
    const body = typeof res.body.getReader === 'function' ? Readable.fromWeb(res.body) : res.body;
    try {
      await pipeline(body, meter, fs.createWriteStream(part));
    } catch (e) {
      fs.rmSync(part, { force: true });
      throw e;
    }
    const sha = hash.digest('hex');
    if (got !== spec.size || sha !== spec.sha256) {
      fs.rmSync(part, { force: true });
      throw new Error(`${spec.file} không khớp mã băm đã ghim (có thể bị tráo hoặc nhóm ShardX đã đổi bản) — không cài. Chờ bản LA mới.`);
    }
    fs.renameSync(part, final);
    return final;
  }

  async _extractTo(zip, dest, strip) {
    const staging = `${dest}.staging`;
    fs.rmSync(staging, { recursive: true, force: true });
    await extractZip(zip, staging, { strip });
    fs.rmSync(dest, { recursive: true, force: true });
    fs.renameSync(staging, dest);
  }

  // Xoá lõi / thư viện mẫu của các bản ghim cũ.
  _cleanupOld() {
    const keep = new Set([path.basename(this.engineDir()), path.basename(this.fingerprintsDir()), '.download']);
    for (const f of fs.readdirSync(this.root())) {
      if (/^shardx-/.test(f) && !keep.has(f)) fs.rmSync(path.join(this.root(), f), { recursive: true, force: true });
    }
  }

  // ---- mẫu thiết bị ----
  templates() {
    if (this._templates) return this._templates;
    const dir = this.fingerprintsDir();
    if (!fs.existsSync(dir)) return [];
    const list = [];
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json')).sort()) {
      try {
        const cfg = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        const mobile = sdkProfile.configClaimsMobile(cfg);
        const os = osOfPlatform(cfg.navigator?.platform, mobile);
        const gpu = cfg.webgl?.unmasked_renderer || cfg.webgl?.renderer || '';
        const scr = cfg.screen ? `${cfg.screen.width}×${cfg.screen.height}` : '';
        list.push({ id: f.slice(0, -5), os, mobile, gpu: String(gpu).slice(0, 120), screen: scr });
      } catch { /* bỏ mẫu hỏng */ }
    }
    this._templates = list;
    return list;
  }

  _requireInstalled() {
    if (!this.installed()) throw httpError(400, 'Máy này chưa tải lõi ShardX — vào Cài đặt & API → Lõi ShardX để tải.');
  }

  // Tạo fingerprint ShardX cố định cho một profile: từ mẫu (hoặc ngẫu nhiên trong nhóm), trộn phần cứng theo seed riêng.
  //   template: id mẫu | 'random' | 'random:Windows' | 'random:macOS' | 'random:Linux' | 'random:Android'
  buildProfileConfig(template = 'random:Windows') {
    this._requireInstalled();
    let id = String(template || 'random:Windows');
    if (id.startsWith('random')) {
      const os = id.split(':')[1] || 'Windows';
      const pool = this.templates().filter((t) => t.os === os);
      if (!pool.length) throw httpError(400, `Không có mẫu thiết bị ${os}`);
      id = pool[crypto.randomInt(pool.length)].id;
    }
    id = RETIRED_TEMPLATES.get(id) || id;
    if (!TEMPLATE_RE.test(id) || !this.templates().some((t) => t.id === id)) throw httpError(400, `Không có mẫu thiết bị "${id}"`);
    const src = JSON.parse(fs.readFileSync(path.join(this.fingerprintsDir(), `${id}.json`), 'utf8'));
    const seed = crypto.randomBytes(16).toString('hex');
    const p = new sdkProfile.Profile(src, seed);
    sdkRandom.randomizeHardware(p.config, seed);
    sdkRandom.randomizePlatformVersion(p.config);
    sdkRandom.randomizeDeviceClaims(p.config);
    return { template: id, seed, config: p.config };
  }

  // File fingerprint.json cho lần mở này: bản cố định của profile + phiên bản lõi + múi giờ/ngôn ngữ/vị trí theo IP.
  //   opts: { timezone, locale, geolocation: {latitude, longitude} | null, noise: {canvas, audio} }
  launchConfig(shardxFp, opts = {}) {
    this._requireInstalled();
    if (!shardxFp || !shardxFp.config || !shardxFp.seed) throw httpError(400, 'Profile chưa có fingerprint ShardX');
    const p = new sdkProfile.Profile(shardxFp.config, shardxFp.seed);
    const cfg = p.config;
    const mobile = p.claimsMobile;
    const os = osOfPlatform(p.platform, mobile);
    const claimed = mobile ? this.pin.androidVersion : this.pin.desktopVersions[os];
    sdkProfile.applyEngineVersion(cfg, this.pin.chromiumVersion, this.pin.greaseBrand, this.pin.greaseVersion, this.pin.tls, claimed);
    sdkProfile.adoptLibraryFields(cfg, this.fingerprintsDir());
    sdkProfile.applyAppleWebGpuFeatures(cfg);
    sdkRandom.settlePlatformVersion(cfg);
    if (mobile) sdkProfile.applyChromeBrand(cfg);
    // nhiễu canvas/audio theo lựa chọn của profile, seed cố định theo profile
    const vectors = [];
    if (opts.noise?.canvas) vectors.push('canvas', 'webgl', 'client_rects');
    if (opts.noise?.audio) vectors.push('audio');
    p.setNoise(...vectors);
    for (const slot of Object.keys(cfg.noise || {})) {
      const b = cfg.noise[slot];
      if (b && typeof b === 'object' && !b.seed) b.seed = noiseSeed(shardxFp.seed, slot);
    }
    sdkScreen.applyScreenStrategy(cfg, sdkScreen.defaultScreenModeFor(p.platform, mobile));
    if (opts.timezone) cfg.timezone = opts.timezone;
    if (opts.locale) {
      const languages = sdkLang.chromeLanguages(opts.locale);
      cfg.navigator = cfg.navigator || {};
      cfg.navigator.language = opts.locale;
      cfg.navigator.languages = languages;
      cfg.navigator.accept_language = sdkLang.acceptLanguageHeader(languages);
      cfg.icu_locale = opts.locale;
    }
    if (opts.geolocation) {
      cfg.geolocation = { mode: 'manual', latitude: opts.geolocation.latitude, longitude: opts.geolocation.longitude, accuracy: 50.0 };
    } else {
      delete cfg.geolocation;
    }
    return { config: cfg, hasWebGPU: p.hasWebGPU, claimsLinuxDesktop: p.claimsLinuxDesktop, mobile, os };
  }
}

// FNV-1a 32 bit khác 0 của "<seed>::<slot>" (như SDK).
function noiseSeed(id, slot) {
  let h = 2166136261;
  const s = `${id}::${slot}`;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  h >>>= 0;
  return h === 0 ? 1 : h;
}

module.exports = { ShardX, PIN, LICENSE_NOTE, extractZip, osOfPlatform };
