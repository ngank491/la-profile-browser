'use strict';
// Đồng bộ nhiều máy qua sync hub.
//
// - Danh mục (profile, proxy kèm mật khẩu) => từng bản ghi mã hoá AES-256-GCM bằng KHOÁ ĐỒNG BỘ,
//   hợp nhất last-write-wins theo updatedAt; xoá truyền bằng tombstone.
// - Dữ liệu profile (thư mục Chrome) => gói tar.gz mã hoá, tải lên khi đóng profile, tải về khi mở
//   ở máy có phiên bản cũ hơn. Mỗi profile chỉ mở trên một máy (khoá + heartbeat trên hub).
// - Cookie: Chrome trên Windows mã hoá cookie bằng khoá gắn với máy (DPAPI / app-bound), chép file
//   sang máy khác sẽ mất đăng nhập. Vì vậy cookie được xuất qua CDP (chụp định kỳ khi đang mở) và
//   nhập lại sau khi khôi phục ở máy khác. localStorage/IndexedDB là file thường, chép được.
//   Mật khẩu đã lưu trong Chrome (Login Data) cũng khoá theo máy => không đồng bộ.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');
const tar = require('tar');
const secret = require('./secret');
const { httpError } = require('./store');

const MAGIC = Buffer.from('LAPB1');
const HEARTBEAT_MS = 30 * 1000;
const LOOP_MS = 60 * 1000;

// Thư mục bỏ qua khi đóng gói (cache, dữ liệu Chrome tự tải lại, file khoá theo máy).
const EXCLUDE_DIRS = new Set([
  'Cache', 'Code Cache', 'GPUCache', 'GrShaderCache', 'GraphiteDawnCache', 'DawnCache', 'DawnGraphiteCache',
  'DawnWebGPUCache', 'ShaderCache', 'Crashpad', 'BrowserMetrics', 'component_crx_cache', 'extensions_crx_cache',
  'optimization_guide_model_store', 'optimization_guide_hint_cache_store', 'Safe Browsing', 'blob_storage',
  'Download Service', 'segmentation_platform', 'screen_ai', 'WidevineCdm', 'MediaFoundationWidevineCdm',
  'VideoDecodeStats', 'shared_proto_db', 'Feature Engagement Tracker', 'GCM Store',
]);

function includePath(p) {
  const parts = p.split(/[\\/]/).filter((x) => x && x !== '.');
  if (!parts.length) return true;
  if (parts[0] !== 'Default' && parts[0] !== 'LAPB') return false;
  if (parts.some((seg) => EXCLUDE_DIRS.has(seg))) return false;
  const joined = parts.join('/');
  if (/^Default\/Service Worker\/(CacheStorage|ScriptCache)(\/|$)/.test(joined)) return false;
  const base = parts[parts.length - 1];
  if (/Cookies(-journal)?$/.test(base) || /^Login Data/.test(base) || /^Singleton/.test(base)) return false;
  if (/^\.org\.chromium\./.test(base) || /^\.com\.google\.Chrome\./.test(base) || /\.tmp$/i.test(base)) return false; // file tạm khi Chrome ghi
  return true;
}

function encryptStream(key) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  let started = false;
  const head = (t) => { if (!started) { t.push(Buffer.concat([MAGIC, iv])); started = true; } };
  return new Transform({
    transform(chunk, enc, cb) { head(this); this.push(c.update(chunk)); cb(); },
    flush(cb) { head(this); this.push(c.final()); this.push(c.getAuthTag()); cb(); },
  });
}

function hashStream(hash) {
  return new Transform({ transform(chunk, enc, cb) { hash.update(chunk); cb(null, chunk); } });
}

const CONNECT_PREFIX = 'lapb1.';

class SyncClient extends EventEmitter {
  constructor({ store, dataDir }) {
    super();
    this.store = store;
    this.dataDir = dataDir;
    this.queues = new Map();   // id -> Promise (thao tác đồng bộ của từng profile chạy tuần tự)
    this.pending = new Set();  // id đang tải lên / tải về
    this.held = new Set();     // id máy này đang giữ khoá trên hub
    this.offline = new Set();  // id đang mở ở chế độ không đồng bộ
    this.locks = {};           // khoá trên hub (từ lần đồng bộ gần nhất)
    this.remoteVersions = {};
    this.cookieHashes = new Map();
    this.deferredDeletes = new Map();
    this.keyOk = false;
    this.status = { connected: false, lastSyncAt: null, lastError: null };
    this.launcher = null; // gán sau (tránh phụ thuộc vòng)
  }

  // ---------------- cấu hình ----------------
  get cfg() { return this.store.getSetting('sync', null) || {}; }
  setCfg(patch) {
    const c = { ...this.cfg, ...patch };
    if (!c.deviceId) c.deviceId = crypto.randomBytes(8).toString('hex');
    if (!c.deviceName) c.deviceName = os.hostname();
    this.store.setSetting('sync', c);
    return c;
  }
  configure(patch) {
    const before = this.cfg;
    const next = {};
    if (patch.url !== undefined) {
      const u = String(patch.url).trim().replace(/\/+$/, '');
      if (u && !/^https?:\/\/[^\s]+$/.test(u)) throw httpError(400, 'Địa chỉ hub không hợp lệ (vd http://192.168.1.8:8094)');
      next.url = u;
    }
    if (patch.token !== undefined) next.token = String(patch.token).trim();
    if (patch.deviceName !== undefined) next.deviceName = String(patch.deviceName).trim().slice(0, 80) || os.hostname();
    if (patch.key !== undefined) {
      const k = String(patch.key).trim();
      if (k && Buffer.from(k, 'base64').length !== 32) throw httpError(400, 'Khoá đồng bộ không hợp lệ');
      next.key = k;
    }
    if (patch.enabled !== undefined) next.enabled = !!patch.enabled;
    // đổi hub hoặc khoá => đồng bộ lại từ đầu
    if ((next.url !== undefined && next.url !== before.url) || (next.key !== undefined && next.key !== before.key)) {
      Object.assign(next, { lastRev: 0, lastPushAt: '' });
      this.keyOk = false;
    }
    const merged = { ...before, ...next };
    if (merged.enabled && !(merged.url && merged.token && merged.key)) {
      if (next.enabled) throw httpError(400, 'Cần đủ địa chỉ hub, token và khoá đồng bộ trước khi bật');
      next.enabled = false; // xoá bớt thông tin => tự tắt đồng bộ
    }
    const c = this.setCfg(next);
    this.scheduleSoon();
    return c;
  }
  generateKey() { return this.configure({ key: crypto.randomBytes(32).toString('base64') }); }
  connectCode() {
    const c = this.cfg;
    if (!c.url || !c.token || !c.key) throw httpError(400, 'Chưa cấu hình đủ hub và khoá');
    return CONNECT_PREFIX + Buffer.from(JSON.stringify({ u: c.url, t: c.token, k: c.key })).toString('base64url');
  }
  useConnectCode(code) {
    const s = String(code || '').trim();
    if (!s.startsWith(CONNECT_PREFIX)) throw httpError(400, 'Mã kết nối không đúng định dạng');
    let j;
    try { j = JSON.parse(Buffer.from(s.slice(CONNECT_PREFIX.length), 'base64url').toString('utf8')); } catch { throw httpError(400, 'Mã kết nối hỏng'); }
    return this.configure({ url: j.u, token: j.t, key: j.k, enabled: true });
  }
  publicConfig() {
    const c = this.cfg;
    return {
      enabled: !!c.enabled, url: c.url || '', hasToken: !!c.token, hasKey: !!c.key,
      deviceId: c.deviceId || null, deviceName: c.deviceName || os.hostname(), ...this.status,
    };
  }
  enabled() { const c = this.cfg; return !!(c.enabled && c.url && c.token && c.key); }
  key() { return Buffer.from(this.cfg.key, 'base64'); }
  profileDir(id) { return path.join(this.dataDir, 'profiles', id); }
  tmpDir() { const d = path.join(this.dataDir, 'sync-tmp'); fs.mkdirSync(d, { recursive: true }); return d; }

  // ---------------- HTTP tới hub ----------------
  async req(method, p, { json, headers = {}, body, raw = false, long = false } = {}) {
    const c = this.cfg;
    let res;
    try {
      res = await fetch(`${c.url}/hub/v1${p}`, {
        method,
        headers: { Authorization: `Bearer ${c.token}`, ...(json ? { 'content-type': 'application/json' } : {}), ...headers },
        body: json ? JSON.stringify(json) : body,
        duplex: body ? 'half' : undefined,
        signal: AbortSignal.timeout(long ? 60 * 60 * 1000 : 15000),
      });
    } catch (e) {
      this.status.connected = false;
      throw httpError(503, `Không kết nối được sync hub ${c.url} (${e.cause?.code || e.name})`);
    }
    this.status.connected = true;
    if (raw && res.ok) return res;
    const j = await res.json().catch(() => ({}));
    if (!res.ok) {
      const e = httpError(res.status === 401 ? 502 : res.status, res.status === 401 ? 'Hub từ chối: sai token của hub' : (j.error || `Hub lỗi ${res.status}`));
      e.hubStatus = res.status;
      e.hub = j;
      throw e;
    }
    return j;
  }
  async ping() { return this.req('GET', '/ping'); }

  encRecord(obj) { return secret.encrypt(this.key(), JSON.stringify(obj)); }
  decRecord(blob) { return JSON.parse(secret.decrypt(this.key(), blob)); }

  async _checkKey() {
    const cat = await this.req('GET', '/catalog?since=0');
    const kc = cat.records.find((r) => r.kind === 'meta' && r.id === 'keycheck');
    if (kc) {
      try { if (this.decRecord(kc.blob).check !== 'lapb-keycheck') throw new Error('x'); }
      catch { throw httpError(400, 'Khoá đồng bộ của máy này không khớp với hub. Dùng mã kết nối từ máy đã đồng bộ.'); }
    } else {
      await this.req('POST', '/catalog', { json: { records: [{ kind: 'meta', id: 'keycheck', updatedAt: new Date().toISOString(), blob: this.encRecord({ check: 'lapb-keycheck' }) }] } });
    }
    this.keyOk = true;
  }

  // ---------------- danh mục ----------------
  scheduleSoon() {
    clearTimeout(this.debounce);
    this.debounce = setTimeout(() => this.syncCatalog().catch(() => {}), 1500);
  }
  start() {
    this.store.onChange = () => { if (this.enabled()) this.scheduleSoon(); };
    this.loop = setInterval(() => {
      if (!this.enabled()) return;
      this.syncCatalog().then(() => this.retryDirty()).catch(() => {});
    }, LOOP_MS);
    this.scheduleSoon();
  }
  stop() { clearInterval(this.loop); clearTimeout(this.debounce); }

  async syncCatalog() {
    if (!this.enabled()) return null;
    if (this.syncing) { this.again = true; return this.syncing; }
    this.syncing = (async () => {
      try {
        if (!this.keyOk) await this._checkKey();
        const c = this.cfg;
        // 1) đẩy thay đổi của máy này
        const startedAt = new Date().toISOString();
        const ch = this.store.changedSince(c.lastPushAt || '');
        const records = [
          ...ch.proxies.map((p) => ({ kind: 'proxy', id: p.id, updatedAt: p.updatedAt, blob: this.encRecord({ ...p, lastCheck: undefined, hasPassword: undefined }) })),
          ...ch.profiles.map((p) => ({ kind: 'profile', id: p.id, updatedAt: p.updatedAt, blob: this.encRecord({ ...p, lastOpenedAt: undefined }) })),
          ...ch.tombstones.map((t) => ({ kind: t.kind, id: t.id, updatedAt: t.deleted_at, deleted: true })),
        ];
        for (let i = 0; i < records.length; i += 200) {
          await this.req('POST', '/catalog', { json: { records: records.slice(i, i + 200) } });
        }
        this.setCfg({ lastPushAt: startedAt });

        // 2) kéo thay đổi từ máy khác
        const r = await this.req('GET', `/catalog?since=${c.lastRev || 0}`);
        const order = { proxy: 0, profile: 1 };
        const recs = r.records.filter((x) => x.kind !== 'meta').sort((a, b) => (a.deleted - b.deleted) || (order[a.kind] - order[b.kind]));
        let changed = 0;
        const errors = [];
        for (const rec of recs) {
          try {
            if (rec.deleted) {
              if (rec.kind === 'profile' && this.launcher?.isBusy(rec.id)) { this.deferredDeletes.set(rec.id, rec.updatedAt); continue; }
              if (this.store.applyRemoteDelete(rec.kind, rec.id, rec.updatedAt)) {
                changed++;
                if (rec.kind === 'profile') fs.rmSync(this.profileDir(rec.id), { recursive: true, force: true });
              }
            } else {
              const obj = this.decRecord(rec.blob);
              const ok = rec.kind === 'proxy' ? this.store.applyRemoteProxy(obj) : this.store.applyRemoteProfile(obj);
              if (ok) changed++;
            }
          } catch (e) {
            errors.push(`${rec.kind} ${rec.id}: ${e.message}`);
          }
        }
        for (const [id, at] of this.deferredDeletes) {
          if (this.launcher?.isBusy(id)) continue;
          this.deferredDeletes.delete(id);
          if (this.store.applyRemoteDelete('profile', id, at)) { changed++; fs.rmSync(this.profileDir(id), { recursive: true, force: true }); }
        }
        this.locks = r.locks || {};
        this.remoteVersions = r.versions || {};
        this.setCfg({ lastRev: r.rev });
        this.status.lastSyncAt = new Date().toISOString();
        this.status.lastError = errors.length ? `Không áp được ${errors.length} bản ghi: ${errors[0]}` : null;
        if (changed) this.emit('changed');
        return { pushed: records.length, pulled: changed };
      } catch (e) {
        this.status.lastError = e.message;
        throw e;
      } finally {
        this.syncing = null;
        if (this.again) { this.again = false; this.scheduleSoon(); }
      }
    })();
    return this.syncing;
  }

  statusFor(id) {
    const st = this.store.getSyncState(id);
    const lock = this.locks[id];
    const me = this.cfg.deviceId;
    return {
      version: st.version, dirty: st.dirty, conflict: st.conflict, syncing: this.pending.has(id),
      remoteVersion: this.remoteVersions[id] || 0, offline: this.offline.has(id),
      lockedBy: lock && lock.deviceId !== me && !this.held.has(id) ? lock.deviceName : null,
    };
  }

  // ---------------- hàng đợi từng profile ----------------
  _enqueue(id, fn) {
    const prev = this.queues.get(id) || Promise.resolve();
    const run = prev.catch(() => {}).then(async () => {
      this.pending.add(id);
      this.emit('profile', id);
      try { return await fn(); } finally {
        this.pending.delete(id);
        this.emit('profile', id);
      }
    });
    const tail = run.catch(() => {});
    this.queues.set(id, tail);
    tail.then(() => { if (this.queues.get(id) === tail) this.queues.delete(id); });
    return run;
  }
  isSyncing(id) { return this.pending.has(id) || this.queues.has(id); }
  // Chờ mọi việc đồng bộ đang dở (dùng trước khi thoát app).
  async drain(timeoutMs = 10 * 60 * 1000) {
    const all = Promise.all([...this.queues.values()]);
    await Promise.race([all, new Promise((r) => setTimeout(r, timeoutMs))]);
  }

  async _lock(id, force = false) {
    const c = this.cfg;
    try {
      const r = await this.req('POST', `/profiles/${id}/lock`, { json: { deviceId: c.deviceId, deviceName: c.deviceName, force } });
      this.held.add(id);
      return r;
    } catch (e) {
      if (e.hubStatus === 410) {
        // đã bị xoá ở máy khác => xoá luôn ở máy này
        this.store.applyRemoteDelete('profile', id, new Date().toISOString());
        fs.rmSync(this.profileDir(id), { recursive: true, force: true });
        throw httpError(410, 'Profile này đã bị xoá ở máy khác');
      }
      if (e.hubStatus === 423) e.lock = e.hub.lock;
      throw e;
    }
  }
  async _unlock(id) {
    if (!this.held.has(id)) return;
    this.held.delete(id);
    await this.req('POST', `/profiles/${id}/unlock`, { json: { deviceId: this.cfg.deviceId } }).catch(() => {});
  }

  // ---------------- vòng đời mở / đóng ----------------
  // Gọi trước khi mở trình duyệt. Trả về { restored, tookOverFrom, offline }.
  beforeStart(id, { force = false, offline = false } = {}) {
    return this._enqueue(id, async () => {
      if (offline) {
        this.offline.add(id);
        this.store.setSyncState(id, { dirty: true });
        return { offline: true, restored: false };
      }
      const lock = await this._lock(id, force);
      try {
        const local = this.store.getSyncState(id);
        const remoteV = lock.version;
        if (local.dirty && remoteV > local.version) {
          this.store.setSyncState(id, { conflict: { remoteVersion: remoteV, localVersion: local.version, at: new Date().toISOString() } });
          throw httpError(409, 'Xung đột: profile vừa được dùng ở máy khác trong khi máy này có thay đổi chưa đồng bộ. Hãy chọn giữ bản nào.');
        }
        let restored = false;
        if (remoteV > local.version) {
          await this._download(id);
          this.store.setSyncState(id, { version: remoteV, dirty: false, conflict: null });
          restored = true;
        }
        this.locks[id] = { deviceId: this.cfg.deviceId, deviceName: this.cfg.deviceName };
        return { restored, tookOverFrom: lock.tookOverFrom || null, offline: false };
      } catch (e) {
        await this._unlock(id);
        throw e;
      }
    });
  }

  // Mở trình duyệt thất bại sau beforeStart => trả khoá.
  async abortStart(id) {
    this.offline.delete(id);
    await this._unlock(id);
  }

  async heartbeat(id) {
    if (!this.held.has(id)) return;
    try {
      await this.req('POST', `/profiles/${id}/heartbeat`, { json: { deviceId: this.cfg.deviceId } });
    } catch (e) {
      if (e.hubStatus === 409) {
        this.held.delete(id);
        this.status.lastError = `Mất khoá profile ${id}: ${e.message}`;
        this.emit('lost-lock', id);
      }
    }
  }

  // Sau khi trình duyệt đã đóng hẳn: đóng gói + tải lên + trả khoá (chạy nền theo hàng đợi).
  afterStop(id) {
    return this._enqueue(id, async () => {
      const wasOffline = this.offline.delete(id);
      try {
        if (!this.store.getProfile(id)) return; // đã bị xoá
        this.store.setSyncState(id, { dirty: true });
        if (!this.held.has(id)) {
          // mở offline hoặc mất khoá => phải lấy lại khoá và kiểm tra không có ai đẩy bản mới hơn
          const lock = await this._lock(id);
          const local = this.store.getSyncState(id);
          if (lock.version !== local.version) {
            this.store.setSyncState(id, { conflict: { remoteVersion: lock.version, localVersion: local.version, at: new Date().toISOString() } });
            this.status.lastError = `Xung đột đồng bộ ở profile ${id}${wasOffline ? ' (mở offline)' : ''}`;
            return;
          }
        }
        await this._upload(id, this.store.getSyncState(id).version);
      } catch (e) {
        if (e.hubStatus === 409) {
          const st = this.store.getSyncState(id);
          this.store.setSyncState(id, { conflict: { remoteVersion: e.hub?.version ?? null, localVersion: st.version, at: new Date().toISOString() } });
        }
        this.status.lastError = `Đồng bộ profile ${id} lỗi: ${e.message}`;
      } finally {
        await this._unlock(id);
      }
    });
  }

  // Thử đẩy lại các profile có thay đổi chưa lên hub (lỗi mạng lúc đóng).
  async retryDirty() {
    const ids = this.store.all('SELECT profile_id FROM sync_state WHERE dirty = 1 AND conflict IS NULL').map((r) => r.profile_id);
    for (const id of ids) {
      if (this.launcher?.isBusy(id) || this.isSyncing(id)) continue;
      await this.afterStop(id).catch(() => {});
    }
  }

  // Chọn cách giải quyết xung đột: 'remote' = lấy bản trên hub, 'local' = đẩy bản máy này đè lên.
  resolve(id, use) {
    return this._enqueue(id, async () => {
      if (this.launcher?.isOpen(id)) throw httpError(409, 'Đóng profile trước khi giải quyết xung đột');
      const lock = await this._lock(id);
      try {
        if (use === 'remote') {
          if (lock.version > 0) await this._download(id);
          this.store.setSyncState(id, { version: lock.version, dirty: false, conflict: null });
        } else if (use === 'local') {
          await this._upload(id, lock.version);
        } else throw httpError(400, 'use phải là local hoặc remote');
      } finally {
        await this._unlock(id);
      }
      return this.statusFor(id);
    });
  }

  // ---------------- cookie ----------------
  async snapshotCookies(id, cookies) {
    if (!this.enabled() || !Array.isArray(cookies)) return;
    const json = JSON.stringify(cookies);
    const h = crypto.createHash('sha256').update(json).digest('hex');
    if (this.cookieHashes.get(id) === h) return;
    const dir = path.join(this.profileDir(id), 'LAPB');
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, 'cookies.enc.tmp');
    fs.writeFileSync(tmp, secret.encrypt(this.key(), json));
    fs.renameSync(tmp, path.join(dir, 'cookies.enc'));
    this.cookieHashes.set(id, h);
  }

  // Sau khi khôi phục từ hub: nạp cookie đã xuất ở máy trước vào trình duyệt.
  async importCookiesIfRestored(id, context) {
    const dir = path.join(this.profileDir(id), 'LAPB');
    const marker = path.join(dir, 'restored');
    if (!fs.existsSync(marker)) return 0;
    let n = 0;
    try {
      const file = path.join(dir, 'cookies.enc');
      if (!fs.existsSync(file)) return 0;
      const now = Date.now() / 1000;
      const list = JSON.parse(secret.decrypt(this.key(), fs.readFileSync(file, 'utf8')))
        .filter((c) => c.expires === -1 || c.expires > now);
      try {
        await context.addCookies(list);
        n = list.length;
      } catch {
        for (const c of list) { try { await context.addCookies([c]); n++; } catch { /* cookie lỗi: bỏ qua */ } }
      }
    } finally {
      fs.rmSync(marker, { force: true });
    }
    return n;
  }

  // Sự kiện 'close' của Playwright có thể đến trước khi tiến trình Chrome thoát hẳn.
  // Chờ file khoá của Chrome biến mất (Linux/mac: SingletonLock, Windows: lockfile) rồi mới đọc thư mục.
  async _waitBrowserExit(dir, timeoutMs = 20000) {
    const locks = ['SingletonLock', 'lockfile'].map((f) => path.join(dir, f));
    const exists = (f) => { try { fs.lstatSync(f); return true; } catch { return false; } };
    const end = Date.now() + timeoutMs;
    while (Date.now() < end && locks.some(exists)) {
      // Windows: lockfile có thể còn sót sau khi thoát => thử xoá, Chrome đang chạy sẽ giữ file nên xoá thất bại
      try { if (process.platform === 'win32' && exists(locks[1])) fs.rmSync(locks[1]); } catch { /* vẫn đang chạy */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    await new Promise((r) => setTimeout(r, 300));
  }

  // ---------------- đóng gói / khôi phục ----------------
  async _upload(id, baseVersion) {
    const dir = this.profileDir(id);
    fs.mkdirSync(dir, { recursive: true });
    await this._waitBrowserExit(dir);
    const file = path.join(this.tmpDir(), `${id}-up-${crypto.randomBytes(3).toString('hex')}.bin`);
    try {
      const entries = ['Default', 'LAPB'].filter((e) => fs.existsSync(path.join(dir, e)));
      const hash = crypto.createHash('sha256');
      if (entries.length) {
        await pipeline(
          tar.c({ gzip: { level: 6 }, cwd: dir, portable: true, noMtime: false, filter: (p) => includePath(p) }, entries),
          encryptStream(this.key()), hashStream(hash), fs.createWriteStream(file),
        );
      } else {
        await pipeline(Readable.from([]), encryptStream(this.key()), hashStream(hash), fs.createWriteStream(file));
      }
      const sha = hash.digest('hex');
      const r = await this.req('PUT', `/profiles/${id}/bundle`, {
        body: Readable.toWeb(fs.createReadStream(file)),
        headers: { 'x-device-id': this.cfg.deviceId, 'x-base-version': String(baseVersion), 'x-sha256': sha, 'content-type': 'application/octet-stream' },
        long: true,
      });
      this.store.setSyncState(id, { version: r.version, dirty: false, conflict: null });
      this.remoteVersions[id] = r.version;
      return r;
    } finally {
      fs.rmSync(file, { force: true });
    }
  }

  async _download(id) {
    const tmp = this.tmpDir();
    const file = path.join(tmp, `${id}-down-${crypto.randomBytes(3).toString('hex')}.bin`);
    const extractDir = path.join(tmp, `${id}-x-${crypto.randomBytes(3).toString('hex')}`);
    try {
      const res = await this.req('GET', `/profiles/${id}/bundle`, { raw: true, long: true });
      const wantSha = res.headers.get('x-sha256');
      const hash = crypto.createHash('sha256');
      await pipeline(Readable.fromWeb(res.body), hashStream(hash), fs.createWriteStream(file));
      if (wantSha && hash.digest('hex') !== wantSha) throw httpError(502, 'Gói tải về bị hỏng (sai checksum)');

      const size = fs.statSync(file).size;
      if (size < MAGIC.length + 12 + 16) throw httpError(502, 'Gói dữ liệu không hợp lệ');
      const fd = fs.openSync(file, 'r');
      const head = Buffer.alloc(MAGIC.length + 12);
      const tag = Buffer.alloc(16);
      fs.readSync(fd, head, 0, head.length, 0);
      fs.readSync(fd, tag, 0, 16, size - 16);
      fs.closeSync(fd);
      if (!head.subarray(0, MAGIC.length).equals(MAGIC)) throw httpError(502, 'Gói dữ liệu không đúng định dạng');
      const decipher = crypto.createDecipheriv('aes-256-gcm', this.key(), head.subarray(MAGIC.length));
      decipher.setAuthTag(tag);
      fs.mkdirSync(extractDir, { recursive: true });
      const bodyLen = size - head.length - 16;
      if (bodyLen > 0) {
        await pipeline(
          fs.createReadStream(file, { start: head.length, end: size - 17 }),
          decipher,
          tar.x({ cwd: extractDir }),
        ); // GCM kiểm tra toàn vẹn ở cuối luồng: sai khoá / bị sửa => lỗi, thư mục cũ giữ nguyên
      } else {
        decipher.final();
      }
      fs.mkdirSync(path.join(extractDir, 'LAPB'), { recursive: true });
      fs.writeFileSync(path.join(extractDir, 'LAPB', 'restored'), new Date().toISOString());

      // Hoán đổi thư mục: cũ -> .old, mới -> vị trí profile.
      const dir = this.profileDir(id);
      const old = `${dir}.old-${Date.now()}`;
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      if (fs.existsSync(dir)) fs.renameSync(dir, old);
      fs.renameSync(extractDir, dir);
      fs.rmSync(old, { recursive: true, force: true });
      this.cookieHashes.delete(id);
    } catch (e) {
      if (/unsupported state|unable to authenticate/i.test(e.message)) throw httpError(400, 'Không giải mã được gói dữ liệu: khoá đồng bộ không khớp');
      throw e;
    } finally {
      fs.rmSync(file, { force: true });
      fs.rmSync(extractDir, { recursive: true, force: true });
    }
  }
}

module.exports = { SyncClient, includePath };
