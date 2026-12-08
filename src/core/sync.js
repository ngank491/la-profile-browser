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
const { renameRetry, moveToTrash, purgeTrash, cleanDir } = require('./fsutil');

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
const APP_VERSION = (() => { try { return require('../../package.json').version; } catch { return ''; } })();
const ID_RE = /^[a-f0-9]{12}$/;
// File gắn với máy: không có trong gói (không dùng được ở máy khác) và phải GIỮ LẠI khi khôi phục bản từ máy khác.
// Local State chứa khoá giải mã Login Data trên Windows nên phải đi cùng.
const MACHINE_BOUND = ['Local State', 'Default/Login Data', 'Default/Login Data-journal', 'Default/Login Data For Account', 'Default/Login Data For Account-journal'];

class SyncClient extends EventEmitter {
  constructor({ store, dataDir }) {
    super();
    this.store = store;
    this.dataDir = dataDir;
    this.queues = new Map();   // id -> Promise (thao tác đồng bộ của từng profile chạy tuần tự)
    this.pending = new Set();  // id đang tải lên / tải về
    this.held = new Set();     // id máy này đang giữ khoá trên hub
    this.offline = new Set();  // id đang mở ở chế độ không đồng bộ
    this.lostLock = new Set(); // id bị máy khác giành khoá trong lúc đang mở
    this.prevDirty = new Map();
    this.locks = {};           // khoá trên hub (từ lần đồng bộ gần nhất)
    this.remoteVersions = {};
    this.cookieHashes = new Map();
    this.keyOk = false;
    this.status = { connected: false, lastSyncAt: null, lastError: null };
    this.launcher = null; // gán sau (tránh phụ thuộc vòng)
  }

  // ---------------- cấu hình ----------------
  // Token hub và khoá đồng bộ được mã hoá bằng secret.key của máy (giống mật khẩu proxy).
  get cfg() {
    const c = this.store.getSetting('sync', null) || {};
    if (c.token || c.key) { // chuyển từ bản cũ lưu dạng rõ
      const { token, key, ...rest } = c;
      if (token) rest.tokenEnc = secret.encrypt(this.store.key, token);
      if (key) rest.keyEnc = secret.encrypt(this.store.key, key);
      this.store.setSetting('sync', rest);
      return rest;
    }
    return c;
  }
  setCfg(patch) {
    const c = { ...this.cfg, ...patch };
    if (!c.deviceId) c.deviceId = crypto.randomBytes(8).toString('hex');
    if (!c.deviceName) c.deviceName = os.hostname();
    this.store.setSetting('sync', c);
    return c;
  }
  token() { const c = this.cfg; return c.tokenEnc ? secret.decrypt(this.store.key, c.tokenEnc) : ''; }
  keyB64() { const c = this.cfg; return c.keyEnc ? secret.decrypt(this.store.key, c.keyEnc) : ''; }
  key() { return Buffer.from(this.keyB64(), 'base64'); }

  configure(patch) {
    const before = this.cfg;
    const next = {};
    if (patch.url !== undefined) {
      let u = String(patch.url).trim().replace(/\/+$/, '').replace(/\/hub\/v1$/, '');
      if (u && !/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) u = `http://${u}`; // gõ thiếu http:// (vd 192.168.1.8:8094)
      if (u && !/^https?:\/\/[^\s/:]+(:\d+)?$/i.test(u)) throw httpError(400, 'Địa chỉ hub không hợp lệ (vd http://192.168.1.8:8094)');
      next.url = u;
    }
    if (patch.token !== undefined) {
      const t = String(patch.token).trim();
      next.tokenEnc = t ? secret.encrypt(this.store.key, t) : '';
    }
    if (patch.deviceName !== undefined) next.deviceName = String(patch.deviceName).trim().slice(0, 80) || os.hostname();
    let keyChanged = false;
    if (patch.key !== undefined) {
      const k = String(patch.key).trim();
      if (k && Buffer.from(k, 'base64').length !== 32) throw httpError(400, 'Khoá đồng bộ không hợp lệ');
      keyChanged = k !== this.keyB64();
      next.keyEnc = k ? secret.encrypt(this.store.key, k) : '';
    }
    if (patch.enabled !== undefined) next.enabled = !!patch.enabled;
    // đổi hub hoặc khoá => đồng bộ lại từ đầu (hubId rỗng => lần kết nối tới sẽ đặt lại phiên bản)
    if ((next.url !== undefined && next.url !== before.url) || keyChanged) {
      Object.assign(next, { lastRev: 0, hubId: null });
      this.keyOk = false;
    }
    const merged = { ...before, ...next };
    if (merged.enabled && !(merged.url && merged.tokenEnc && merged.keyEnc)) {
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
    if (!c.url || !c.tokenEnc || !c.keyEnc) throw httpError(400, 'Chưa cấu hình đủ hub và khoá');
    return CONNECT_PREFIX + Buffer.from(JSON.stringify({ u: c.url, t: this.token(), k: this.keyB64() })).toString('base64url');
  }
  // token: token riêng của máy này (tạo trên trang quản trị hub) thay cho token có trong mã
  useConnectCode(code, token) {
    const s = String(code || '').trim();
    if (!s.startsWith(CONNECT_PREFIX)) throw httpError(400, 'Mã kết nối không đúng định dạng');
    let j;
    try { j = JSON.parse(Buffer.from(s.slice(CONNECT_PREFIX.length), 'base64url').toString('utf8')); } catch { throw httpError(400, 'Mã kết nối hỏng'); }
    if (!j || typeof j.u !== 'string' || typeof j.t !== 'string' || typeof j.k !== 'string') throw httpError(400, 'Mã kết nối hỏng');
    const own = typeof token === 'string' ? token.trim() : '';
    return this.configure({ url: j.u, token: own || j.t, key: j.k, enabled: true });
  }
  publicConfig() {
    const c = this.cfg;
    return {
      enabled: !!c.enabled, url: c.url || '', hasToken: !!c.tokenEnc, hasKey: !!c.keyEnc,
      deviceId: c.deviceId || null, deviceName: c.deviceName || os.hostname(), ...this.status,
    };
  }
  enabled() { const c = this.cfg; return !!(c.enabled && c.url && c.tokenEnc && c.keyEnc); }
  profileDir(id) {
    if (!ID_RE.test(id)) throw httpError(400, 'id profile không hợp lệ');
    return path.join(this.dataDir, 'profiles', id);
  }
  tmpDir() { const d = path.join(this.dataDir, 'sync-tmp'); fs.mkdirSync(d, { recursive: true }); return d; }

  // ---------------- HTTP tới hub ----------------
  async req(method, p, { json, headers = {}, body, raw = false, long = false } = {}) {
    const c = this.cfg;
    if (!c.url) throw httpError(400, 'Chưa lưu địa chỉ hub: nhập vào ô "Địa chỉ hub" (chữ mờ trong ô chỉ là ví dụ) rồi bấm Lưu');
    if (!c.tokenEnc) throw httpError(400, 'Chưa lưu token của hub: dán token vào ô "Token của hub" rồi bấm Lưu');
    let res;
    try {
      res = await fetch(`${c.url}/hub/v1${p}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.token()}`,
          // cho trang quản trị hub biết máy nào đang kết nối (tên có dấu => mã hoá URL)
          'x-lapb-device-id': c.deviceId || '', 'x-lapb-device-name': encodeURIComponent(c.deviceName || os.hostname()),
          'x-lapb-version': APP_VERSION, 'x-lapb-platform': process.platform,
          ...(json ? { 'content-type': 'application/json' } : {}), ...headers,
        },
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
      const e = httpError(res.status === 401 ? 502 : res.status, res.status === 401 ? 'Hub từ chối: token sai hoặc đã bị thu hồi trên trang quản trị hub' : (j.error || `Hub lỗi ${res.status}`));
      e.hubStatus = res.status;
      e.hub = j;
      throw e;
    }
    return j;
  }
  async ping() { return this.req('GET', '/ping'); }

  // Bản ghi mã hoá kèm kind + id bên trong => hub không thể tráo bản ghi giữa các id.
  encRecord(kind, id, obj) { return secret.encrypt(this.key(), JSON.stringify({ ...obj, _k: kind, _id: id })); }
  decRecord(rec) {
    const obj = JSON.parse(secret.decrypt(this.key(), rec.blob));
    if (obj._k !== rec.kind || obj._id !== rec.id) throw new Error('bản ghi không khớp kind/id');
    delete obj._k; delete obj._id;
    return obj;
  }

  async _checkKey() {
    const verify = (cat) => {
      const kc = cat.records.find((r) => r.kind === 'meta' && r.id === 'keycheck');
      if (!kc) return false;
      try { if (this.decRecord(kc).check === 'lapb-keycheck') return true; } catch { /* sai khoá */ }
      throw httpError(400, 'Khoá đồng bộ của máy này không khớp với hub. Dùng mã kết nối từ máy đã đồng bộ.');
    };
    if (!verify(await this.req('GET', '/catalog?since=0'))) {
      await this.req('POST', '/catalog', { json: { records: [{ kind: 'meta', id: 'keycheck', updatedAt: new Date().toISOString(), blob: this.encRecord('meta', 'keycheck', { check: 'lapb-keycheck' }) }] } });
      // đọc lại: nếu máy khác (khoá khác) ghi trước một tích tắc thì bản của mình bị hub bỏ qua
      if (!verify(await this.req('GET', '/catalog?since=0'))) throw httpError(502, 'Hub không lưu được bản ghi kiểm tra khoá');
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
    cleanDir(path.join(this.dataDir, 'sync-tmp')); // rác từ lần chạy trước bị ngắt
    purgeTrash(this.dataDir);
    this.loop = setInterval(() => {
      if (!this.enabled()) return;
      this.syncCatalog().then(() => this.retryDirty()).catch(() => {});
    }, LOOP_MS);
    this.scheduleSoon();
  }
  stop() { clearInterval(this.loop); clearTimeout(this.debounce); }

  // Lần đầu gặp hub (hoặc hub mới / hub bị dựng lại): phiên bản cũ vô nghĩa => đặt về 0,
  // đẩy lại toàn bộ danh mục. Thay đổi chưa đồng bộ (dirty) vẫn giữ.
  _adoptHub(hubId) {
    const c = this.cfg;
    if (hubId && c.hubId === hubId) return;
    this.store.resetSyncVersions();
    this.store.markAllPending();
    this.setCfg({ hubId: hubId || null, lastRev: 0 });
  }

  async syncCatalog() {
    if (!this.enabled()) return null;
    if (this.syncing) { this.again = true; return this.syncing; }
    this.syncing = (async () => {
      try {
        if (!this.keyOk) await this._checkKey();
        const ping = await this.ping();
        this._adoptHub(ping.hubId);
        // 1) đẩy các dòng chờ (pending) của máy này
        const ch = this.store.pendingChanges();
        const records = [
          ...ch.proxies.map((p) => ({ kind: 'proxy', id: p.id, updatedAt: p.updatedAt, blob: this.encRecord('proxy', p.id, { ...p, lastCheck: undefined, hasPassword: undefined }) })),
          ...ch.profiles.map((p) => ({ kind: 'profile', id: p.id, updatedAt: p.updatedAt, blob: this.encRecord('profile', p.id, { ...p, lastOpenedAt: undefined }) })),
          // lệnh xoá cũng được mã hoá + ký => hub / người có token hub không thể giả lệnh xoá
          ...ch.tombstones.map((t) => ({ kind: t.kind, id: t.id, updatedAt: t.deleted_at, deleted: true, blob: this.encRecord(t.kind, t.id, { deletedAt: t.deleted_at, tomb: true }) })),
        ];
        for (let i = 0; i < records.length; i += 200) {
          const batch = records.slice(i, i + 200);
          await this.req('POST', '/catalog', { json: { records: batch } });
          this.store.markPushed(batch);
        }

        // 2) kéo thay đổi từ máy khác
        const c = this.cfg;
        const r = await this.req('GET', `/catalog?since=${c.lastRev || 0}`);
        const order = { proxy: 0, profile: 1 };
        const recs = r.records.filter((x) => x.kind !== 'meta').sort((a, b) => (a.deleted - b.deleted) || (order[a.kind] - order[b.kind]) || (a.rev - b.rev));
        let changed = 0;
        let retryFrom = Infinity; // bản ghi chưa áp được vì lý do tạm thời => lần sau kéo lại từ đây
        const errors = [];
        for (const rec of recs) {
          try {
            if (!ID_RE.test(rec.id)) throw new Error('id không hợp lệ');
            const obj = this.decRecord(rec);
            if (rec.deleted) {
              if (!obj.tomb || obj.deletedAt !== rec.updatedAt) throw new Error('lệnh xoá không hợp lệ');
              if (rec.kind === 'profile' && (this.launcher?.isBusy(rec.id))) { retryFrom = Math.min(retryFrom, rec.rev); continue; }
              if (this.store.applyRemoteDelete(rec.kind, rec.id, rec.updatedAt)) {
                changed++;
                if (rec.kind === 'profile') moveToTrash(this.dataDir, this.profileDir(rec.id));
              }
            } else {
              if (obj.id !== rec.id || obj.updatedAt !== rec.updatedAt) throw new Error('bản ghi không khớp');
              const ok = rec.kind === 'proxy' ? this.store.applyRemoteProxy(obj) : this.store.applyRemoteProfile(obj);
              if (ok) changed++;
            }
          } catch (e) {
            errors.push(`${rec.kind} ${rec.id}: ${e.message}`); // lỗi vĩnh viễn (sai khoá, giả mạo): bỏ qua
          }
        }
        this.locks = r.locks || {};
        this.remoteVersions = r.versions || {};
        this.setCfg({ lastRev: retryFrom === Infinity ? r.rev : Math.min(r.rev, retryFrom - 1) });
        this.status.lastSyncAt = new Date().toISOString();
        this.status.lastError = errors.length ? `Bỏ qua ${errors.length} bản ghi không hợp lệ: ${errors[0]}` : null;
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
      remoteVersion: this.remoteVersions[id] || 0, offline: this.offline.has(id), lostLock: this.lostLock.has(id),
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
    await Promise.race([all, new Promise((r) => setTimeout(r, timeoutMs).unref())]);
  }
  hasPendingWork() { return this.queues.size > 0; }

  async _lock(id, force = false) {
    const c = this.cfg;
    try {
      const r = await this.req('POST', `/profiles/${id}/lock`, { json: { deviceId: c.deviceId, deviceName: c.deviceName, force } });
      this.held.add(id);
      this.lostLock.delete(id);
      return r;
    } catch (e) {
      if (e.hubStatus === 410) {
        // Chỉ là gợi ý từ hub: kéo catalog để áp lệnh xoá đã ký (nếu có thật), không tự xoá dữ liệu.
        await this.syncCatalog().catch(() => {});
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
  // Giữ khoá sống trong lúc tải về / đóng gói / tải lên (có thể lâu hơn hạn 2 phút của khoá).
  async _withHeartbeat(id, fn) {
    const t = setInterval(() => this.heartbeat(id), HEARTBEAT_MS);
    try { return await fn(); } finally { clearInterval(t); }
  }

  // Lần tải lên trước có thể đã thành công trên hub nhưng mất phản hồi: nếu hub đang giữ đúng gói đó thì nhận luôn.
  async _reconcilePending(id, hubVersion, hubSha) {
    const st = this.store.getSyncState(id);
    if (!st.pendingSha || hubVersion !== st.version + 1) return false;
    const sha = hubSha || (await this.req('GET', `/profiles/${id}/state`)).sha256;
    if (sha !== st.pendingSha) return false;
    this.store.setSyncState(id, { version: hubVersion, pendingSha: null, conflict: null });
    return true;
  }

  // ---------------- vòng đời mở / đóng ----------------
  // Gọi trước khi mở trình duyệt. Trả về { restored, tookOverFrom, offline }.
  beforeStart(id, { force = false, offline = false } = {}) {
    return this._enqueue(id, async () => {
      const before = this.store.getSyncState(id);
      this.prevDirty.set(id, before.dirty);
      if (offline) {
        this.offline.add(id);
        this.store.setSyncState(id, { dirty: true });
        return { offline: true, restored: false };
      }
      const lock = await this._lock(id, force);
      try {
        return await this._withHeartbeat(id, async () => {
          await this._reconcilePending(id, lock.version, lock.sha256);
          const local = this.store.getSyncState(id);
          const remoteV = lock.version;
          let restored = false;
          if (remoteV < local.version) {
            // hub bị khôi phục về bản cũ hơn: dữ liệu máy này mới hơn => sẽ đẩy lên khi đóng
            this.store.setSyncState(id, { version: remoteV, dirty: true });
          } else if (remoteV > local.version) {
            if (local.dirty) {
              this.store.setSyncState(id, { conflict: { remoteVersion: remoteV, localVersion: local.version, at: new Date().toISOString() } });
              throw httpError(409, 'Xung đột: profile vừa được dùng ở máy khác trong khi máy này có thay đổi chưa đồng bộ. Hãy chọn giữ bản nào.');
            }
            await this._download(id);
            this.store.setSyncState(id, { version: remoteV, conflict: null });
            restored = true;
          }
          // Đánh dấu "có thay đổi chưa đồng bộ" NGAY khi mở: máy tắt đột ngột thì lần sau vẫn biết để đẩy lên
          // (hoặc báo xung đột) thay vì bị bản của máy khác ghi đè.
          this.store.setSyncState(id, { dirty: true });
          this.locks[id] = { deviceId: this.cfg.deviceId, deviceName: this.cfg.deviceName };
          return { restored, tookOverFrom: lock.tookOverFrom || null, offline: false };
        });
      } catch (e) {
        await this._unlock(id);
        throw e;
      }
    });
  }

  // Mở trình duyệt thất bại sau beforeStart => trả khoá, khôi phục cờ dirty như trước khi mở.
  abortStart(id) {
    return this._enqueue(id, async () => {
      this.offline.delete(id);
      if (this.prevDirty.has(id)) this.store.setSyncState(id, { dirty: this.prevDirty.get(id) });
      this.prevDirty.delete(id);
      await this._unlock(id);
    });
  }

  async heartbeat(id) {
    if (!this.held.has(id)) return;
    try {
      await this.req('POST', `/profiles/${id}/heartbeat`, { json: { deviceId: this.cfg.deviceId } });
    } catch (e) {
      if (e.hubStatus === 409) {
        this.held.delete(id);
        this.lostLock.add(id);
        this.status.lastError = `Profile ${id} đã bị máy khác mở cưỡng bức — thay đổi trên máy này sẽ không được đẩy lên tự động`;
        this.emit('lost-lock', id);
      } else {
        this.status.lastError = `Không gửi được heartbeat lên hub: ${e.message}`;
      }
    }
  }

  // Sau khi trình duyệt đã đóng hẳn: đóng gói + tải lên + trả khoá (chạy nền theo hàng đợi).
  afterStop(id) {
    return this._enqueue(id, async () => {
      const wasOffline = this.offline.delete(id);
      this.prevDirty.delete(id);
      const markConflict = (remoteVersion) => {
        const st = this.store.getSyncState(id);
        this.store.setSyncState(id, { conflict: { remoteVersion, localVersion: st.version, at: new Date().toISOString() } });
        this.status.lastError = `Xung đột đồng bộ ở profile ${id}${wasOffline ? ' (mở offline)' : ''}`;
      };
      try {
        if (!this.store.getProfile(id)) return; // đã bị xoá
        this.store.setSyncState(id, { dirty: true });
        if (!this.held.has(id)) {
          // mở offline / mất khoá / đẩy lại sau lỗi mạng => lấy lại khoá và kiểm tra không ai đẩy bản mới hơn
          let lock;
          try { lock = await this._lock(id); } catch (e) {
            if (e.hubStatus === 423) { markConflict(null); return; } // máy khác đang dùng => dữ liệu đã rẽ nhánh
            throw e;
          }
          await this._reconcilePending(id, lock.version, lock.sha256);
          const local = this.store.getSyncState(id);
          if (lock.version < local.version) this.store.setSyncState(id, { version: lock.version }); // hub bị dựng lại
          else if (lock.version > local.version) { markConflict(lock.version); return; }
        }
        this.lostLock.delete(id);
        await this._withHeartbeat(id, () => this._upload(id, this.store.getSyncState(id).version));
      } catch (e) {
        if (e.hubStatus === 409) markConflict(e.hub?.version ?? null);
        else this.status.lastError = `Đồng bộ profile ${id} lỗi: ${e.message}`;
      } finally {
        await this._unlock(id);
      }
    });
  }

  // Thử đẩy lại các profile có thay đổi chưa lên hub (lỗi mạng lúc đóng, hoặc máy tắt đột ngột khi đang mở).
  async retryDirty() {
    const ids = this.store.all('SELECT profile_id FROM sync_state WHERE dirty = 1 AND conflict IS NULL').map((r) => r.profile_id);
    for (const id of ids) {
      if (this.launcher?.isBusy(id) || this.isSyncing(id)) continue;
      await this.afterStop(id).catch(() => {});
    }
  }

  // Chọn cách giải quyết xung đột: 'remote' = lấy bản trên hub, 'local' = đẩy bản máy này đè lên.
  resolve(id, use) {
    if (use !== 'remote' && use !== 'local') throw httpError(400, 'use phải là local hoặc remote');
    return this._enqueue(id, async () => {
      if (this.launcher?.isOpen(id)) throw httpError(409, 'Đóng profile trước khi giải quyết xung đột');
      const lock = await this._lock(id);
      try {
        await this._withHeartbeat(id, async () => {
          if (use === 'remote') {
            if (lock.version > 0) await this._download(id);
            this.store.setSyncState(id, { version: lock.version, dirty: false, conflict: null, pendingSha: null });
          } else {
            await this._upload(id, lock.version);
          }
        });
        this.lostLock.delete(id);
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
    renameRetry(tmp, path.join(dir, 'cookies.enc'));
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

  // ---------------- đóng gói / khôi phục ----------------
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

  async _upload(id, baseVersion) {
    const dir = this.profileDir(id);
    fs.mkdirSync(dir, { recursive: true });
    await this._waitBrowserExit(dir);
    const file = path.join(this.tmpDir(), `${id}-up-${crypto.randomBytes(3).toString('hex')}.bin`);
    try {
      const entries = ['Default', 'LAPB'].filter((e) => fs.existsSync(path.join(dir, e)));
      const hash = crypto.createHash('sha256');
      const src = entries.length
        ? tar.c({ gzip: { level: 6 }, cwd: dir, portable: true, filter: (p) => includePath(p) }, entries)
        : Readable.from([]);
      await pipeline(src, encryptStream(this.key()), hashStream(hash), fs.createWriteStream(file));
      const sha = hash.digest('hex');
      this.store.setSyncState(id, { pendingSha: sha }); // phòng mất phản hồi sau khi hub đã nhận
      const r = await this.req('PUT', `/profiles/${id}/bundle`, {
        body: Readable.toWeb(fs.createReadStream(file)),
        headers: { 'x-device-id': this.cfg.deviceId, 'x-base-version': String(baseVersion), 'x-sha256': sha, 'content-type': 'application/octet-stream' },
        long: true,
      });
      this.store.setSyncState(id, { version: r.version, dirty: false, conflict: null, pendingSha: null });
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
      const decipher = crypto.createDecipheriv('aes-256-gcm', this.key(), head.subarray(MAGIC.length), { authTagLength: 16 });
      decipher.setAuthTag(tag);
      fs.mkdirSync(extractDir, { recursive: true });
      if (size - head.length - 16 > 0) {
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

      // Giữ lại file gắn với máy này (mật khẩu Chrome đã lưu + khoá giải mã của nó).
      const dir = this.profileDir(id);
      for (const rel of MACHINE_BOUND) {
        const from = path.join(dir, rel);
        if (fs.existsSync(from)) {
          fs.mkdirSync(path.dirname(path.join(extractDir, rel)), { recursive: true });
          fs.copyFileSync(from, path.join(extractDir, rel));
        }
      }

      // Hoán đổi thư mục: cũ -> .old, mới -> vị trí profile (thử lại khi Windows giữ file; lỗi thì trả lại bản cũ).
      const old = `${dir}.old-${Date.now()}`;
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      const hadOld = fs.existsSync(dir);
      if (hadOld) renameRetry(dir, old);
      try {
        renameRetry(extractDir, dir);
      } catch (e) {
        if (hadOld) { try { renameRetry(old, dir); } catch { /* để nguyên .old để cứu tay */ } }
        throw e;
      }
      if (hadOld) moveToTrash(this.dataDir, old);
      this.cookieHashes.delete(id);
    } catch (e) {
      if (/unsupported state|unable to authenticate/i.test(e.message)) throw httpError(400, 'Không giải mã được gói dữ liệu: khoá đồng bộ không khớp');
      throw e;
    } finally {
      fs.rmSync(file, { force: true });
      fs.rmSync(extractDir, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

module.exports = { SyncClient, includePath, ID_RE };
