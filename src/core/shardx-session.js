'use strict';
// Một profile đang mở bằng lõi ShardX.
//
// Khác Chrome thường: KHÔNG gắn Playwright vào trang. Playwright bật kênh Runtime trên từng trang,
// trang kiểm tra bot nhận ra ngay ("isAutomatedWithCDP"). Ở đây lõi chạy như trình duyệt bình thường,
// LA chỉ giữ một kết nối CDP ở cấp TRÌNH DUYỆT (không vào trang) để:
//   - nạp / chụp cookie cho đồng bộ (Storage.setCookies / Storage.getCookies),
//   - biết lúc tab đóng (Target.setDiscoverTargets — chỉ nghe, không gắn vào trang),
//   - đóng gọn (Browser.close).
// Đối tượng này có cookies() / addCookies() / close() / on('close') giống BrowserContext của Playwright
// để Launcher và SyncClient dùng chung một cách.
const http = require('http');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const WebSocket = require('ws');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getJson(port, p, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: p }, (res) => {
      let b = '';
      res.on('data', (c) => { b += c; });
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

// cookie CDP <-> định dạng Playwright (dùng trong cookies.enc của đồng bộ)
function cdpToPw(c) {
  return {
    name: c.name, value: c.value, domain: c.domain, path: c.path,
    expires: c.session || !(c.expires > 0) ? -1 : c.expires,
    httpOnly: !!c.httpOnly, secure: !!c.secure, sameSite: c.sameSite || 'Lax',
  };
}
function pwToCdp(c) {
  const o = { name: c.name, value: c.value, domain: c.domain, path: c.path || '/', secure: !!c.secure, httpOnly: !!c.httpOnly };
  if (c.sameSite && ['Strict', 'Lax', 'None'].includes(c.sameSite)) o.sameSite = c.sameSite;
  if (c.expires > 0) o.expires = c.expires;
  return o;
}

class ShardxSession extends EventEmitter {
  constructor(child, cdpPort) {
    super();
    this.child = child;
    this.cdpPort = cdpPort;
    this.closed = false;
    this.ws = null;
    this.version = null;
    this.wsEndpoint = null;
    this._id = 0;
    this._wait = new Map();
    this._targets = new Map(); // targetId -> type
    this._exited = new Promise((resolve) => {
      child.once('exit', (code, sig) => {
        this.closed = true;
        this.exitCode = code ?? sig;
        for (const w of this._wait.values()) w.reject(new Error('Trình duyệt đã đóng'));
        this._wait.clear();
        try { this.ws?.terminate(); } catch { /* bỏ qua */ }
        resolve();
        this.emit('close');
      });
    });
  }

  // Mở lõi, chờ cổng CDP sẵn sàng rồi nối kết nối cấp trình duyệt.
  static async launch({ binary, args, cdpPort, timeoutMs = 30000, spawnImpl = spawn }) {
    const child = spawnImpl(binary, args, { stdio: 'ignore', detached: process.platform !== 'win32' });
    const s = new ShardxSession(child, cdpPort);
    let spawnErr = null;
    child.once('error', (e) => { spawnErr = e; });
    const end = Date.now() + timeoutMs;
    let ver = null;
    while (Date.now() < end) {
      if (spawnErr) throw new Error(`Không chạy được lõi ShardX: ${spawnErr.message}`);
      if (s.closed) throw new Error(`Lõi ShardX thoát ngay khi mở (mã ${s.exitCode})`);
      try { ver = await getJson(cdpPort, '/json/version'); break; } catch { await sleep(250); }
    }
    if (!ver) { await s.close(); throw new Error('Lõi ShardX không phản hồi (hết thời gian chờ)'); }
    s.version = ver.Browser || null;
    s.wsEndpoint = ver.webSocketDebuggerUrl;
    await s._connect();
    return s;
  }

  _connect() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsEndpoint, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });
      this.ws = ws;
      ws.once('open', async () => {
        try {
          await this.send('Target.setDiscoverTargets', { discover: true });
          resolve();
        } catch (e) { reject(e); }
      });
      ws.once('error', reject);
      ws.on('message', (data) => this._onMessage(data));
      ws.on('close', () => { this.ws = null; });
    });
  }

  _onMessage(data) {
    let m;
    try { m = JSON.parse(data.toString()); } catch { return; }
    if (m.id && this._wait.has(m.id)) {
      const w = this._wait.get(m.id);
      this._wait.delete(m.id);
      if (m.error) w.reject(new Error(m.error.message || 'Lỗi CDP')); else w.resolve(m.result || {});
      return;
    }
    if (m.method === 'Target.targetCreated' || m.method === 'Target.targetInfoChanged') {
      const t = m.params.targetInfo;
      this._targets.set(t.targetId, { type: t.type, url: t.url });
    } else if (m.method === 'Target.targetDestroyed') {
      const t = this._targets.get(m.params.targetId);
      this._targets.delete(m.params.targetId);
      if (t && t.type === 'page') this.emit('pageClosed');
    }
  }

  send(method, params = {}, timeoutMs = 10000) {
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('Trình duyệt đã đóng'));
    const id = ++this._id;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this._wait.delete(id); reject(new Error(`CDP ${method}: hết thời gian chờ`)); }, timeoutMs);
      this._wait.set(id, { resolve: (v) => { clearTimeout(t); resolve(v); }, reject: (e) => { clearTimeout(t); reject(e); } });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  pages() { return [...this._targets.entries()].filter(([, t]) => t.type === 'page').map(([id, t]) => ({ id, url: t.url })); }

  async cookies() {
    const r = await this.send('Storage.getCookies');
    return (r.cookies || []).map(cdpToPw);
  }

  async addCookies(list) {
    await this.send('Storage.setCookies', { cookies: list.map(pwToCdp) });
  }

  // Mở URL khởi đầu ở tab mới (không gắn vào trang), đóng các tab trống ban đầu.
  async openStartUrl(url) {
    const blanks = this.pages().filter((p) => /^(about:blank|chrome:\/\/new-tab-page\/?|chrome:\/\/newtab\/?)$/.test(p.url));
    await this.send('Target.createTarget', { url });
    for (const p of blanks) await this.send('Target.closeTarget', { targetId: p.id }).catch(() => {});
  }

  // Đóng gọn bằng Browser.close (Chrome ghi xong dữ liệu rồi thoát), quá giờ thì kill.
  async close() {
    if (this.closed) return;
    try { await this.send('Browser.close', {}, 3000); } catch { /* đã đóng / mất kết nối */ }
    const done = await Promise.race([this._exited.then(() => true), sleep(10000).then(() => false)]);
    if (!done) {
      try { this.child.kill('SIGKILL'); } catch { /* bỏ qua */ }
      await Promise.race([this._exited, sleep(3000)]);
    }
  }
}

module.exports = { ShardxSession, cdpToPw, pwToCdp };
