'use strict';
// Mở / đóng profile bằng Playwright launchPersistentContext:
// mỗi profile một user-data-dir riêng => cookie, localStorage, IndexedDB, cache, extension tách hẳn.
const fs = require('fs');
const path = require('path');
const http = require('http');
const { EventEmitter } = require('events');
const { chromium } = require('playwright-core');
const { startLocalProxy, lookupGeo, freePort } = require('./net');
const { localeForCountry } = require('./fingerprint');
const { httpError } = require('./store');
const { moveToTrash } = require('./fsutil');
const { ShardxSession } = require('./shardx-session');

const ID_RE = /^[a-f0-9]{12}$/;

const INJECT_TEMPLATE = fs.readFileSync(path.join(__dirname, '..', 'inject', 'fingerprint.js'), 'utf8');

// Script fingerprint kèm tên nguồn ngẫu nhiên (để script tự lọc khung stack của chính nó).
function injectScript(fp) {
  const src = require('crypto').randomBytes(6).toString('hex');
  return `${INJECT_TEMPLATE.split('__LAPB_FP__').join(JSON.stringify({ ...fp, src }))}\n//# sourceURL=${src}\n`;
}

function findBrowser(custom) {
  if (custom) {
    const p = String(custom).trim().replace(/^"(.*)"$/, '$1'); // "Copy as path" của Windows có dấu ngoặc kép
    let ok = false;
    try { ok = fs.statSync(p).isFile(); } catch { ok = false; }
    if (!ok) throw httpError(400, `Không thấy file trình duyệt tại: ${p}`);
    if (process.platform === 'win32' && !/\.exe$/i.test(p)) throw httpError(400, 'Đường dẫn trình duyệt phải là file .exe (chrome.exe hoặc msedge.exe)');
    return p;
  }
  const env = process.env;
  const candidates = process.platform === 'win32'
    ? [
      // Ưu tiên Chrome thật (có codec H.264/AAC cho video MXH), rồi tới Edge (luôn có trên Windows 10/11).
      `${env.ProgramFiles}\\Google\\Chrome\\Application\\chrome.exe`,
      `${env['ProgramFiles(x86)']}\\Google\\Chrome\\Application\\chrome.exe`,
      `${env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`,
      `${env['ProgramFiles(x86)']}\\Microsoft\\Edge\\Application\\msedge.exe`,
      `${env.ProgramFiles}\\Microsoft\\Edge\\Application\\msedge.exe`,
    ]
    : process.platform === 'darwin'
      ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium']
      : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  const found = candidates.find((p) => p && !p.startsWith('undefined') && fs.existsSync(p));
  if (!found) throw httpError(400, 'Không tìm thấy Chrome/Edge. Cài Google Chrome hoặc khai báo đường dẫn trong Cài đặt.');
  return found;
}

function getJsonLocal(port, p) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: p }, (res) => {
      let b = '';
      res.on('data', (c) => { b += c; });
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
    });
    req.setTimeout(3000, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

function languageList(locale) {
  const base = locale.split('-')[0];
  return [...new Set([locale, base, 'en-US', 'en'])];
}
function acceptLanguageHeader(langs) {
  return langs.map((l, i) => (i === 0 ? l : `${l};q=${(1 - i / 10).toFixed(1)}`)).join(',');
}

class Launcher extends EventEmitter {
  constructor({ store, dataDir, headless = false, shardx = null }) {
    super();
    this.store = store;
    this.dataDir = dataDir;
    this.headless = headless;
    this.shardx = shardx; // lõi ShardX (tuỳ chọn cho từng profile)
    this.running = new Map(); // id -> { context, localProxy, info }
    this.starting = new Map(); // id -> Promise
  }

  profileDir(id) {
    if (!ID_RE.test(String(id))) throw httpError(400, 'id profile không hợp lệ');
    return path.join(this.dataDir, 'profiles', id);
  }

  status(id) { return this.running.get(id)?.info || null; }
  listRunning() { return [...this.running.values()].map((r) => r.info); }

  async start(id, opts = {}) {
    if (this.running.has(id)) return this.running.get(id).info;
    if (this.starting.has(id)) return this.starting.get(id);
    const p = this._start(id, opts).finally(() => this.starting.delete(id));
    this.starting.set(id, p);
    return p;
  }

  async _start(id, opts) {
    const profile = this.store.getProfile(id);
    if (!profile) throw httpError(404, 'Không tìm thấy profile');
    const useShardx = profile.fingerprint?.engine === 'shardx';
    if (useShardx && !(this.shardx && this.shardx.installed())) {
      throw httpError(400, 'Profile dùng lõi ShardX nhưng máy này chưa tải lõi — vào Cài đặt & API → Lõi ShardX để tải.');
    }
    const executablePath = useShardx ? this.shardx.binaryPath() : findBrowser(this.store.getSetting('browserPath', ''));

    // Đồng bộ: lấy khoá trên hub + tải bản mới nhất nếu máy khác vừa dùng.
    const useSync = !!(this.sync && this.sync.enabled());
    const syncInfo = useSync ? await this.sync.beforeStart(id, opts) : null;
    try {
      // đọc lại: catalog có thể vừa được cập nhật trong lúc chờ đồng bộ
      return await this._launch(id, this.store.getProfile(id) || profile, executablePath, syncInfo);
    } catch (e) {
      if (useSync) await this.sync.abortStart(id);
      throw e;
    }
  }

  async _launch(id, profile, executablePath, syncInfo) {
    const fp = profile.fingerprint;
    // 1) Proxy: dựng proxy cục bộ và tra IP thật đi ra ngoài => dùng để khớp múi giờ/ngôn ngữ/vị trí.
    let localProxy = null;
    let geo = null;
    if (profile.proxyId) {
      const proxy = this.store.getProxy(profile.proxyId, true);
      if (!proxy) throw httpError(400, 'Proxy của profile đã bị xoá');
      localProxy = await startLocalProxy(proxy);
      try {
        geo = await lookupGeo(localProxy.port);
      } catch (e) {
        await localProxy.close();
        // Không mở khi proxy hỏng: nếu không trình duyệt sẽ không vào được mạng,
        // còn nếu bỏ qua proxy thì lộ IP thật — cả hai đều tệ hơn là báo lỗi.
        throw httpError(502, `Proxy không hoạt động: ${e.message}`);
      }
    }

    const pick = (val) => (val === 'auto' ? undefined : val === 'system' ? undefined : val);
    const timezoneId = fp.timezone === 'auto' ? geo?.timezone : pick(fp.timezone);
    const locale = fp.locale === 'auto' ? (geo ? localeForCountry(geo.countryCode) : undefined) : pick(fp.locale);
    // Danh sách ngôn ngữ như Chrome thật: vi-VN → vi-VN, vi, en-US, en (header có trọng số q).
    const languages = locale ? languageList(locale) : null;
    const geolocation = fp.geolocation === 'auto' && geo ? { latitude: geo.lat, longitude: geo.lon, accuracy: 3000 } : undefined;

    if (fp.engine === 'shardx') {
      return this._launchShardx(id, profile, executablePath, syncInfo, { localProxy, geo, timezoneId, locale, geolocation });
    }

    // 2) Tham số dòng lệnh.
    const cdpPort = await freePort();
    const winW = fp.screen.width;
    const winH = Math.max(600, fp.screen.height - 40);
    const userDataDir = this.profileDir(id);
    // Không dùng bộ tham số mặc định của Playwright: nó tắt extension, chặn popup, tắt sync,
    // ép màu sRGB, tắt field trial... khiến Chrome khác hẳn trình duyệt người dùng thật.
    // Chỉ giữ những gì cần thiết để điều khiển được, cộng tham số của profile.
    const args = [
      `--user-data-dir=${userDataDir}`,
      '--remote-debugging-pipe', // kênh Playwright dùng để quản lý (bắt buộc)
      `--remote-debugging-port=${cdpPort}`, // kênh cho script tự động hoá bên ngoài
      '--remote-debugging-address=127.0.0.1',
      `--window-size=${winW},${winH}`,
      '--window-position=0,0',
      '--disable-blink-features=AutomationControlled',
      '--no-default-browser-check',
      '--no-first-run',
      '--disable-search-engine-choice-screen',
    ];
    if (localProxy) args.push(`--proxy-server=${localProxy.url}`);
    if (fp.webrtc !== 'default') {
      args.push('--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--webrtc-ip-handling-policy=disable_non_proxied_udp');
    }
    if (locale) args.push(`--lang=${locale}`);
    if (process.platform === 'win32') args.push('--do-not-de-elevate');
    if (/msedge/i.test(executablePath)) args.push('--edge-skip-compat-layer-relaunch');
    if (process.platform === 'linux') args.push('--password-store=basic');
    if (process.env.LAPB_NO_SANDBOX === '1') args.push('--no-sandbox');
    if (this.headless) args.push('--headless');

    fs.mkdirSync(userDataDir, { recursive: true });

    let context;
    try {
      context = await chromium.launchPersistentContext(userDataDir, {
        executablePath,
        headless: this.headless,
        viewport: null, // cửa sổ co giãn tự nhiên như trình duyệt thường
        locale,
        timezoneId,
        geolocation,
        extraHTTPHeaders: languages ? { 'Accept-Language': acceptLanguageHeader(languages) } : undefined,
        args,
        ignoreDefaultArgs: true,
        acceptDownloads: true,
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false,
      });
    } catch (e) {
      if (localProxy) await localProxy.close();
      if (/ProcessSingleton|already in use|SingletonLock/i.test(e.message)) {
        throw httpError(409, 'Thư mục profile đang bị một trình duyệt khác giữ (profile đang mở ở nơi khác?)');
      }
      throw httpError(500, `Không mở được trình duyệt: ${e.message.split('\n')[0]}`);
    }

    // Đăng ký bắt sự kiện đóng NGAY: người dùng tắt cửa sổ (hoặc Chrome crash) trong lúc đang khởi tạo
    // thì không để lại profile "đang mở" ảo, proxy cục bộ và timer rò rỉ.
    let closedEarly = false;
    context.on('close', () => {
      if (this.running.get(id)?.context === context) this._finish(id, context);
      else closedEarly = true;
    });
    const timers = [];
    let info;
    try {
      await context.addInitScript({ content: injectScript({ ...fp, languages }) });

      let importedCookies = 0;
      if (syncInfo && this.sync) importedCookies = await this.sync.importCookiesIfRestored(id, context).catch(() => 0);

      let wsEndpoint = null;
      try { wsEndpoint = (await getJsonLocal(cdpPort, '/json/version')).webSocketDebuggerUrl; } catch { /* để null */ }

      // Trang đầu: dùng tab có sẵn, mở URL khởi đầu nếu có (lỗi điều hướng không làm hỏng việc mở profile).
      const page = context.pages()[0] || await context.newPage();
      if (profile.startUrl && /^https?:\/\//i.test(profile.startUrl)) page.goto(profile.startUrl).catch(() => {});

      info = {
        id, name: profile.name, startedAt: new Date().toISOString(),
        cdpPort, cdpUrl: `http://127.0.0.1:${cdpPort}`, wsEndpoint,
        engine: 'chrome', browser: path.basename(executablePath), browserVersion: context.browser()?.version() || null,
        ip: geo?.ip || null, country: geo?.country || null, countryCode: geo?.countryCode || null,
        timezone: timezoneId || 'system', locale: locale || 'system',
        sync: syncInfo ? { ...syncInfo, importedCookies } : null,
      };

      // Đồng bộ: chụp cookie định kỳ (để mang sang máy khác) + heartbeat giữ khoá.
      if (syncInfo && this.sync) {
        const snap = () => context.cookies().then((c) => this.sync.snapshotCookies(id, c)).catch(() => {});
        snap();
        timers.push(setInterval(snap, 30 * 1000));
        context.on('page', (pg) => pg.on('close', snap));
        if (!syncInfo.offline) timers.push(setInterval(() => this.sync.heartbeat(id), 30 * 1000));
      }
      if (closedEarly) throw httpError(500, 'Trình duyệt đã đóng ngay sau khi mở');
    } catch (e) {
      timers.forEach(clearInterval);
      await context.close().catch(() => {});
      if (localProxy) await localProxy.close();
      throw e.status ? e : httpError(500, `Không khởi tạo được trình duyệt: ${e.message.split('\n')[0]}`);
    }
    // (đồng bộ, không có await xen giữa kiểm tra closedEarly và set => không lỡ sự kiện close)
    this.running.set(id, { context, localProxy, info, timers, synced: !!syncInfo });
    this.store.touchProfile(id);
    this.emit('change', { id, running: true });
    return info;
  }

  // Mở bằng lõi ShardX: lõi tự đổi fingerprint theo file fingerprint.json; không gắn Playwright vào trang.
  async _launchShardx(id, profile, binary, syncInfo, { localProxy, geo, timezoneId, locale, geolocation }) {
    const fp = profile.fingerprint;
    let launch;
    try {
      // Không có múi giờ (không proxy, chọn "tự động"): dùng múi giờ máy như Chrome thường, không giữ múi giờ của mẫu.
      const tz = timezoneId || Intl.DateTimeFormat().resolvedOptions().timeZone;
      launch = this.shardx.launchConfig(fp.shardx, {
        timezone: tz, locale,
        geolocation: geolocation ? { latitude: geolocation.latitude, longitude: geolocation.longitude } : null,
        noise: fp.noise,
      });
    } catch (e) {
      if (localProxy) await localProxy.close();
      throw e;
    }
    const cdpPort = await freePort();
    const userDataDir = this.profileDir(id);
    fs.mkdirSync(userDataDir, { recursive: true });
    const fpFile = path.join(userDataDir, 'lapb-shardx-fingerprint.json');
    fs.writeFileSync(fpFile, JSON.stringify(launch.config));
    const args = [
      `--fingerprint-profile=${fpFile}`,
      `--user-data-dir=${userDataDir}`,
      `--remote-debugging-port=${cdpPort}`, // cho LA (cấp trình duyệt) và script tự động hoá bên ngoài
      '--remote-debugging-address=127.0.0.1',
      '--no-first-run',
      '--no-default-browser-check',
      '--hide-crash-restore-bubble',
    ];
    // Proxy cục bộ của LA là HTTP => không chở được UDP: tắt QUIC, WebRTC chỉ qua TCP và báo IP proxy.
    if (localProxy) args.push(`--proxy-server=${localProxy.url}`, '--disable-quic');
    if (fp.webrtc !== 'default') {
      args.push('--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--shardx-webrtc-policy=tcp_only');
      if (geo?.ip) args.push(`--shardx-webrtc-public-ip=${geo.ip}`);
    }
    if (!launch.hasWebGPU && !launch.claimsLinuxDesktop) args.push('--disable-features=WebGPU');
    if (process.platform === 'win32') args.push('--do-not-de-elevate');
    if (process.platform === 'linux') args.push('--password-store=basic');
    if (process.env.LAPB_NO_SANDBOX === '1') args.push('--no-sandbox');
    if (this.headless) args.push('--headless=new');

    let session;
    try {
      session = await ShardxSession.launch({ binary, args, cdpPort });
    } catch (e) {
      if (localProxy) await localProxy.close();
      throw httpError(500, `Không mở được lõi ShardX: ${e.message}`);
    }
    let closedEarly = false;
    session.on('close', () => {
      if (this.running.get(id)?.context === session) this._finish(id, session);
      else closedEarly = true;
    });
    const timers = [];
    let info;
    try {
      let importedCookies = 0;
      if (syncInfo && this.sync) importedCookies = await this.sync.importCookiesIfRestored(id, session).catch(() => 0);
      if (profile.startUrl && /^https?:\/\//i.test(profile.startUrl)) await session.openStartUrl(profile.startUrl).catch(() => {});
      info = {
        id, name: profile.name, startedAt: new Date().toISOString(),
        cdpPort, cdpUrl: `http://127.0.0.1:${cdpPort}`, wsEndpoint: session.wsEndpoint,
        engine: 'shardx', template: fp.shardx?.template || null, device: launch.os,
        browser: 'ShardX', browserVersion: session.version,
        ip: geo?.ip || null, country: geo?.country || null, countryCode: geo?.countryCode || null,
        timezone: timezoneId || 'system', locale: locale || 'system',
        sync: syncInfo ? { ...syncInfo, importedCookies } : null,
      };
      if (syncInfo && this.sync) {
        const snap = () => session.cookies().then((c) => this.sync.snapshotCookies(id, c)).catch(() => {});
        snap();
        timers.push(setInterval(snap, 20 * 1000));
        session.on('pageClosed', snap);
        if (!syncInfo.offline) timers.push(setInterval(() => this.sync.heartbeat(id), 30 * 1000));
      }
      if (closedEarly) throw httpError(500, 'Lõi ShardX đã đóng ngay sau khi mở');
    } catch (e) {
      timers.forEach(clearInterval);
      await session.close().catch(() => {});
      if (localProxy) await localProxy.close();
      throw e.status ? e : httpError(500, `Không khởi tạo được lõi ShardX: ${e.message.split('\n')[0]}`);
    }
    this.running.set(id, { context: session, localProxy, info, timers, synced: !!syncInfo });
    this.store.touchProfile(id);
    this.emit('change', { id, running: true });
    return info;
  }

  _finish(id, context) {
    const r = this.running.get(id);
    if (!r || r.context !== context) return;
    this.running.delete(id);
    r.timers.forEach(clearInterval);
    if (r.localProxy) r.localProxy.close();
    // tải dữ liệu lên hub + trả khoá (chạy nền; mở lại profile sẽ chờ xong việc này)
    if (r.synced && this.sync) this.sync.afterStop(id).catch(() => {});
    this.emit('change', { id, running: false });
  }

  async stop(id) {
    // Đang mở dở: chờ mở xong rồi đóng (nếu mở lỗi thì coi như đã đóng).
    if (this.starting.has(id)) {
      try { await this.starting.get(id); } catch { return false; }
    }
    const r = this.running.get(id);
    if (!r) return false;
    if (r.synced && this.sync) {
      try { await this.sync.snapshotCookies(id, await r.context.cookies()); } catch { /* trình duyệt đã đóng */ }
    }
    await r.context.close().catch(() => {});
    this._finish(id, r.context); // phòng khi event 'close' không bắn
    return true;
  }

  async stopAll() {
    const ids = new Set([...this.running.keys(), ...this.starting.keys()]);
    await Promise.all([...ids].map((id) => this.stop(id)));
  }

  isOpen(id) { return this.running.has(id) || this.starting.has(id); }
  isBusy(id) { return this.running.has(id) || this.starting.has(id) || !!(this.sync && this.sync.isSyncing(id)); }

  // Xoá mềm: chuyển vào thùng rác (dọn sau 7 ngày). Windows hay giữ file vài giây sau khi Chrome thoát.
  removeProfileData(id) {
    moveToTrash(this.dataDir, this.profileDir(id));
  }
}

module.exports = { Launcher, findBrowser, injectScript };
