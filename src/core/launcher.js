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

const INJECT_TEMPLATE = fs.readFileSync(path.join(__dirname, '..', 'inject', 'fingerprint.js'), 'utf8');

function findBrowser(custom) {
  if (custom) {
    if (!fs.existsSync(custom)) throw httpError(400, `Không thấy trình duyệt tại: ${custom}`);
    return custom;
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
    http.get({ host: '127.0.0.1', port, path: p }, (res) => {
      let b = '';
      res.on('data', (c) => { b += c; });
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
    }).on('error', reject);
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
  constructor({ store, dataDir, headless = false }) {
    super();
    this.store = store;
    this.dataDir = dataDir;
    this.headless = headless;
    this.running = new Map(); // id -> { context, localProxy, info }
    this.starting = new Map(); // id -> Promise
  }

  profileDir(id) { return path.join(this.dataDir, 'profiles', id); }

  status(id) { return this.running.get(id)?.info || null; }
  listRunning() { return [...this.running.values()].map((r) => r.info); }

  async start(id) {
    if (this.running.has(id)) return this.running.get(id).info;
    if (this.starting.has(id)) return this.starting.get(id);
    const p = this._start(id).finally(() => this.starting.delete(id));
    this.starting.set(id, p);
    return p;
  }

  async _start(id) {
    const profile = this.store.getProfile(id);
    if (!profile) throw httpError(404, 'Không tìm thấy profile');
    const fp = profile.fingerprint;
    const executablePath = findBrowser(this.store.getSetting('browserPath', ''));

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

    await context.addInitScript({ content: INJECT_TEMPLATE.split('__LAPB_FP__').join(JSON.stringify({ ...fp, languages })) });

    let wsEndpoint = null;
    try { wsEndpoint = (await getJsonLocal(cdpPort, '/json/version')).webSocketDebuggerUrl; } catch { /* để null */ }

    const info = {
      id, name: profile.name, startedAt: new Date().toISOString(),
      cdpPort, cdpUrl: `http://127.0.0.1:${cdpPort}`, wsEndpoint,
      browser: path.basename(executablePath), browserVersion: context.browser()?.version() || null,
      ip: geo?.ip || null, country: geo?.country || null, countryCode: geo?.countryCode || null,
      timezone: timezoneId || 'system', locale: locale || 'system',
    };
    this.running.set(id, { context, localProxy, info });
    this.store.touchProfile(id);

    context.on('close', () => {
      const r = this.running.get(id);
      if (r && r.context === context) {
        this.running.delete(id);
        if (r.localProxy) r.localProxy.close();
        this.emit('change', { id, running: false });
      }
    });

    // Trang đầu: dùng tab có sẵn, mở URL khởi đầu nếu có (lỗi điều hướng không làm hỏng việc mở profile).
    const page = context.pages()[0] || await context.newPage();
    if (profile.startUrl) page.goto(profile.startUrl).catch(() => {});

    this.emit('change', { id, running: true });
    return info;
  }

  async stop(id) {
    const r = this.running.get(id);
    if (!r) return false;
    await r.context.close().catch(() => {});
    // 'close' handler dọn dẹp; gọi lại phòng khi event không bắn
    if (this.running.get(id) === r) {
      this.running.delete(id);
      if (r.localProxy) await r.localProxy.close();
      this.emit('change', { id, running: false });
    }
    return true;
  }

  async stopAll() {
    await Promise.all([...this.running.keys()].map((id) => this.stop(id)));
  }

  isBusy(id) { return this.running.has(id) || this.starting.has(id); }

  removeProfileData(id) {
    fs.rmSync(this.profileDir(id), { recursive: true, force: true });
  }
}

module.exports = { Launcher, findBrowser };
