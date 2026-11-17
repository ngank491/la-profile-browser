'use strict';
// Lưu trữ profile/proxy/cài đặt trong SQLite (sql.js — WASM, không cần build native,
// chạy được cả trong Electron trên Windows lẫn Node trên Linux).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const initSqlJs = require('sql.js');
const secret = require('./secret');
const { renameRetry } = require('./fsutil');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS profiles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  grp TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '[]',
  notes TEXT NOT NULL DEFAULT '',
  proxy_id TEXT,
  start_url TEXT NOT NULL DEFAULT '',
  fingerprint TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_opened_at TEXT
);
CREATE TABLE IF NOT EXISTS proxies (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL DEFAULT 'http',
  host TEXT NOT NULL,
  port INTEGER NOT NULL,
  username TEXT NOT NULL DEFAULT '',
  password_enc TEXT NOT NULL DEFAULT '',
  last_check TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tombstones (
  kind TEXT NOT NULL,
  id TEXT NOT NULL,
  deleted_at TEXT NOT NULL,
  PRIMARY KEY (kind, id)
);
CREATE TABLE IF NOT EXISTS sync_state (
  profile_id TEXT PRIMARY KEY,
  version INTEGER NOT NULL DEFAULT 0,
  dirty INTEGER NOT NULL DEFAULT 0,
  conflict TEXT
);
`;

const PROXY_TYPES = ['http', 'https', 'socks4', 'socks5'];

function now() { return new Date().toISOString(); }
function newId() { return crypto.randomBytes(6).toString('hex'); }

class Store {
  static async open(dataDir) {
    fs.mkdirSync(dataDir, { recursive: true });
    const wasmBinary = fs.readFileSync(require.resolve('sql.js/dist/sql-wasm.wasm'));
    const SQL = await initSqlJs({ wasmBinary });
    const file = path.join(dataDir, 'lapb.sqlite');
    const db = fs.existsSync(file) ? new SQL.Database(fs.readFileSync(file)) : new SQL.Database();
    db.run('PRAGMA foreign_keys = ON;');
    db.exec(SCHEMA);
    // migration: proxies.updated_at (cần cho đồng bộ last-write-wins)
    const cols = db.exec('PRAGMA table_info(proxies)')[0].values.map((r) => r[1]);
    if (!cols.includes('updated_at')) {
      db.run("ALTER TABLE proxies ADD COLUMN updated_at TEXT NOT NULL DEFAULT ''");
      db.run('UPDATE proxies SET updated_at = created_at');
    }
    // migration: cờ "chờ đẩy lên hub" theo từng dòng (thay cho so sánh mốc thời gian) + sha gói đang tải lên
    const addCol = (table, col, def) => {
      const have = db.exec(`PRAGMA table_info(${table})`)[0].values.map((r) => r[1]);
      if (!have.includes(col)) db.run(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
    };
    addCol('profiles', 'pending', 'INTEGER NOT NULL DEFAULT 1');
    addCol('proxies', 'pending', 'INTEGER NOT NULL DEFAULT 1');
    addCol('tombstones', 'pending', 'INTEGER NOT NULL DEFAULT 1');
    addCol('sync_state', 'pending_sha', 'TEXT');
    const store = new Store(db, file, secret.loadKey(dataDir));
    // Đồng hồ logic: không bao giờ lùi và luôn sau mọi mốc đã thấy (kể cả từ máy khác)
    const maxRow = store.one(`SELECT MAX(t) AS t FROM (SELECT MAX(updated_at) AS t FROM profiles UNION ALL
      SELECT MAX(updated_at) FROM proxies UNION ALL SELECT MAX(deleted_at) FROM tombstones)`);
    store.observe(maxRow && maxRow.t);
    store.save();
    return store;
  }

  constructor(db, file, key) {
    this.db = db;
    this.file = file;
    this.key = key;
    this.onChange = null; // gọi khi profile/proxy đổi do người dùng trên máy này (để đẩy lên hub)
    this.clock = 0;
  }

  // Mốc thời gian cho thay đổi trên máy này (hybrid logical clock): max(giờ máy, mốc lớn nhất đã thấy + 1ms).
  // Nhờ vậy sửa đổi mới trên máy có đồng hồ chạy chậm vẫn thắng sửa đổi cũ của máy khác, và đồng hồ lùi không làm mất thay đổi.
  stamp() {
    const t = Math.max(Date.now(), this.clock + 1);
    this.clock = t;
    return new Date(t).toISOString();
  }
  observe(iso) {
    const t = iso ? Date.parse(iso) : NaN;
    if (Number.isFinite(t) && t > this.clock) this.clock = t;
  }

  _changed() { if (this.onChange) { try { this.onChange(); } catch { /* bỏ qua */ } } }

  // Ghi nguyên tử: ghi file tạm rồi rename, tránh hỏng DB khi mất điện giữa chừng.
  save() {
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, Buffer.from(this.db.export()));
    renameRetry(tmp, this.file); // Windows: antivirus/backup có thể giữ file trong chốc lát
  }

  all(sql, params = []) {
    const st = this.db.prepare(sql);
    try {
      st.bind(params);
      const rows = [];
      while (st.step()) rows.push(st.getAsObject());
      return rows;
    } finally { st.free(); }
  }
  one(sql, params = []) { return this.all(sql, params)[0] || null; }
  run(sql, params = []) { this.db.run(sql, params); this.save(); }

  // ---------- settings ----------
  getSetting(key, def = null) {
    const r = this.one('SELECT value FROM settings WHERE key = ?', [key]);
    return r ? JSON.parse(r.value) : def;
  }
  setSetting(key, value) {
    this.run('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      [key, JSON.stringify(value)]);
  }

  // ---------- proxies ----------
  _proxyOut(r, withSecret = false) {
    if (!r) return null;
    const out = {
      id: r.id, name: r.name, type: r.type, host: r.host, port: r.port,
      username: r.username, hasPassword: !!r.password_enc,
      lastCheck: r.last_check ? JSON.parse(r.last_check) : null, createdAt: r.created_at, updatedAt: r.updated_at,
    };
    if (withSecret) out.password = r.password_enc ? secret.decrypt(this.key, r.password_enc) : '';
    return out;
  }
  listProxies() {
    const usage = {};
    for (const r of this.all('SELECT proxy_id, COUNT(*) AS n FROM profiles WHERE proxy_id IS NOT NULL GROUP BY proxy_id')) usage[r.proxy_id] = r.n;
    return this.all('SELECT * FROM proxies ORDER BY created_at').map((r) => ({ ...this._proxyOut(r), usedBy: usage[r.id] || 0 }));
  }
  getProxy(id, withSecret = false) { return this._proxyOut(this.one('SELECT * FROM proxies WHERE id = ?', [id]), withSecret); }

  _validateProxy(p) {
    const type = String(p.type || 'http').toLowerCase();
    if (!PROXY_TYPES.includes(type)) throw httpError(400, `Loại proxy không hợp lệ: ${type}`);
    const host = String(p.host || '').trim();
    const port = Number(p.port);
    if (!host || /[\s/@]/.test(host)) throw httpError(400, 'Host proxy không hợp lệ');
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw httpError(400, 'Port proxy không hợp lệ');
    return { type, host, port };
  }
  createProxy(p) {
    const { type, host, port } = this._validateProxy(p);
    const id = newId();
    const t = this.stamp();
    this.run('INSERT INTO proxies(id, name, type, host, port, username, password_enc, created_at, updated_at, pending) VALUES(?,?,?,?,?,?,?,?,?,1)', [
      id, String(p.name || '').trim(), type, host, port, String(p.username || ''),
      p.password ? secret.encrypt(this.key, String(p.password)) : '', t, t,
    ]);
    this._changed();
    return this.getProxy(id);
  }
  updateProxy(id, p) {
    const cur = this.getProxy(id, true);
    if (!cur) throw httpError(404, 'Không tìm thấy proxy');
    const merged = { ...cur, ...p };
    const { type, host, port } = this._validateProxy(merged);
    // password: undefined = giữ nguyên, '' = xoá
    const pwEnc = p.password === undefined
      ? (cur.password ? secret.encrypt(this.key, cur.password) : '')
      : (p.password ? secret.encrypt(this.key, String(p.password)) : '');
    this.run('UPDATE proxies SET name=?, type=?, host=?, port=?, username=?, password_enc=?, last_check=NULL, updated_at=?, pending=1 WHERE id=?',
      [String(merged.name || ''), type, host, port, String(merged.username || ''), pwEnc, this.stamp(), id]);
    this._changed();
    return this.getProxy(id);
  }
  setProxyCheck(id, result) { this.run('UPDATE proxies SET last_check = ? WHERE id = ?', [JSON.stringify(result), id]); }
  deleteProxy(id) {
    if (!this.getProxy(id)) throw httpError(404, 'Không tìm thấy proxy');
    const t = this.stamp();
    this.db.run('UPDATE profiles SET proxy_id = NULL, updated_at = ?, pending = 1 WHERE proxy_id = ?', [t, id]);
    this.db.run('DELETE FROM proxies WHERE id = ?', [id]);
    this.run('INSERT OR REPLACE INTO tombstones(kind, id, deleted_at, pending) VALUES(?,?,?,1)', ['proxy', id, t]);
    this._changed();
  }

  // ---------- profiles ----------
  _profileOut(r) {
    if (!r) return null;
    return {
      id: r.id, name: r.name, group: r.grp, tags: JSON.parse(r.tags), notes: r.notes,
      proxyId: r.proxy_id, startUrl: r.start_url, fingerprint: JSON.parse(r.fingerprint),
      createdAt: r.created_at, updatedAt: r.updated_at, lastOpenedAt: r.last_opened_at,
    };
  }
  listProfiles() { return this.all('SELECT * FROM profiles ORDER BY created_at DESC').map((r) => this._profileOut(r)); }
  getProfile(id) { return this._profileOut(this.one('SELECT * FROM profiles WHERE id = ?', [id])); }

  _checkProxyRef(proxyId) {
    if (proxyId && !this.getProxy(proxyId)) throw httpError(400, 'Proxy được gán không tồn tại');
  }
  createProfile(p, fingerprint) {
    const name = String(p.name || '').trim();
    if (!name) throw httpError(400, 'Tên profile không được để trống');
    const proxyId = p.proxyId || null;
    this._checkProxyRef(proxyId);
    const id = newId();
    const t = this.stamp();
    this.run(`INSERT INTO profiles(id, name, grp, tags, notes, proxy_id, start_url, fingerprint, created_at, updated_at, pending)
      VALUES(?,?,?,?,?,?,?,?,?,?,1)`, [
      id, name, String(p.group || '').trim(), JSON.stringify(normTags(p.tags)), String(p.notes || ''),
      proxyId, String(p.startUrl || ''), JSON.stringify(fingerprint), t, t,
    ]);
    this._changed();
    return this.getProfile(id);
  }
  updateProfile(id, p) {
    const cur = this.getProfile(id);
    if (!cur) throw httpError(404, 'Không tìm thấy profile');
    const m = { ...cur, ...p };
    if (p.proxyId !== undefined) this._checkProxyRef(p.proxyId || null);
    const name = String(m.name || '').trim();
    if (!name) throw httpError(400, 'Tên profile không được để trống');
    this.run(`UPDATE profiles SET name=?, grp=?, tags=?, notes=?, proxy_id=?, start_url=?, fingerprint=?, updated_at=?, pending=1 WHERE id=?`, [
      name, String(m.group || '').trim(), JSON.stringify(normTags(m.tags)), String(m.notes || ''),
      m.proxyId || null, String(m.startUrl || ''), JSON.stringify(m.fingerprint), this.stamp(), id,
    ]);
    this._changed();
    return this.getProfile(id);
  }
  touchProfile(id) { this.run('UPDATE profiles SET last_opened_at = ? WHERE id = ?', [now(), id]); }
  deleteProfile(id) {
    this.db.run('DELETE FROM profiles WHERE id = ?', [id]);
    this.db.run('DELETE FROM sync_state WHERE profile_id = ?', [id]);
    this.run('INSERT OR REPLACE INTO tombstones(kind, id, deleted_at, pending) VALUES(?,?,?,1)', ['profile', id, this.stamp()]);
    this._changed();
  }

  // ---------- đồng bộ: áp bản ghi từ hub (giữ nguyên updated_at của nguồn, không bắn onChange) ----------
  // Các dòng có pending=1 là thay đổi của máy này chưa lên hub.
  pendingChanges() {
    return {
      profiles: this.all('SELECT * FROM profiles WHERE pending = 1').map((r) => this._profileOut(r)),
      proxies: this.all('SELECT * FROM proxies WHERE pending = 1').map((r) => this._proxyOut(r, true)),
      tombstones: this.all('SELECT kind, id, deleted_at FROM tombstones WHERE pending = 1'),
    };
  }
  // Bỏ cờ pending cho các dòng đã đẩy — chỉ khi dòng chưa bị sửa tiếp trong lúc đẩy.
  markPushed(list) {
    for (const r of list) {
      if (r.deleted) this.db.run('UPDATE tombstones SET pending = 0 WHERE kind = ? AND id = ? AND deleted_at = ?', [r.kind, r.id, r.updatedAt]);
      else this.db.run(`UPDATE ${r.kind === 'profile' ? 'profiles' : 'proxies'} SET pending = 0 WHERE id = ? AND updated_at = ?`, [r.id, r.updatedAt]);
    }
    this.save();
  }
  markAllPending() {
    this.db.run('UPDATE profiles SET pending = 1');
    this.db.run('UPDATE proxies SET pending = 1');
    this.run('UPDATE tombstones SET pending = 1');
  }
  // Đổi sang hub khác: phiên bản cũ không còn ý nghĩa. Giữ cờ dirty (thay đổi chưa đồng bộ vẫn là chưa đồng bộ).
  resetSyncVersions() {
    this.run('UPDATE sync_state SET version = 0, conflict = NULL, pending_sha = NULL');
  }
  applyRemoteProxy(p) {
    this.observe(p.updatedAt);
    const cur = this.one('SELECT updated_at FROM proxies WHERE id = ?', [p.id]);
    if (cur && cur.updated_at >= p.updatedAt) return false;
    const tomb = this.one("SELECT deleted_at FROM tombstones WHERE kind='proxy' AND id = ?", [p.id]);
    if (tomb && tomb.deleted_at >= p.updatedAt) return false;
    const { type, host, port } = this._validateProxy(p);
    const pw = p.password ? secret.encrypt(this.key, String(p.password)) : '';
    this.run(`INSERT INTO proxies(id, name, type, host, port, username, password_enc, created_at, updated_at, pending) VALUES(?,?,?,?,?,?,?,?,?,0)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name, type=excluded.type, host=excluded.host, port=excluded.port,
      username=excluded.username, password_enc=excluded.password_enc, updated_at=excluded.updated_at, last_check=NULL, pending=0`,
    [p.id, String(p.name || ''), type, host, port, String(p.username || ''), pw, p.createdAt || p.updatedAt, p.updatedAt]);
    return true;
  }
  applyRemoteProfile(p) {
    this.observe(p.updatedAt);
    const cur = this.one('SELECT updated_at FROM profiles WHERE id = ?', [p.id]);
    if (cur && cur.updated_at >= p.updatedAt) return false;
    const tomb = this.one("SELECT deleted_at FROM tombstones WHERE kind='profile' AND id = ?", [p.id]);
    if (tomb && tomb.deleted_at >= p.updatedAt) return false;
    if (!p.fingerprint || typeof p.fingerprint !== 'object') throw new Error('bản ghi profile thiếu fingerprint');
    // proxy có thể chưa về kịp: giữ id, launcher sẽ báo nếu thiếu
    this.run(`INSERT INTO profiles(id, name, grp, tags, notes, proxy_id, start_url, fingerprint, created_at, updated_at, pending)
      VALUES(?,?,?,?,?,?,?,?,?,?,0) ON CONFLICT(id) DO UPDATE SET name=excluded.name, grp=excluded.grp, tags=excluded.tags,
      notes=excluded.notes, proxy_id=excluded.proxy_id, start_url=excluded.start_url, fingerprint=excluded.fingerprint,
      updated_at=excluded.updated_at, pending=0`,
    [p.id, String(p.name || 'Profile'), String(p.group || ''), JSON.stringify(normTags(p.tags)), String(p.notes || ''),
      p.proxyId || null, String(p.startUrl || ''), JSON.stringify(p.fingerprint), p.createdAt || p.updatedAt, p.updatedAt]);
    return true;
  }
  applyRemoteDelete(kind, id, deletedAt) {
    this.observe(deletedAt);
    const table = kind === 'profile' ? 'profiles' : 'proxies';
    const cur = this.one(`SELECT updated_at FROM ${table} WHERE id = ?`, [id]);
    if (cur && cur.updated_at > deletedAt) return false; // máy này sửa sau khi máy kia xoá => giữ
    if (kind === 'proxy') this.db.run('UPDATE profiles SET proxy_id = NULL WHERE proxy_id = ?', [id]);
    if (kind === 'profile') this.db.run('DELETE FROM sync_state WHERE profile_id = ?', [id]);
    this.db.run(`DELETE FROM ${table} WHERE id = ?`, [id]);
    const tomb = this.one('SELECT deleted_at FROM tombstones WHERE kind = ? AND id = ?', [kind, id]);
    if (!tomb || tomb.deleted_at < deletedAt) {
      this.db.run('INSERT OR REPLACE INTO tombstones(kind, id, deleted_at, pending) VALUES(?,?,?,0)', [kind, id, deletedAt]);
    }
    this.save();
    return !!cur;
  }

  getSyncState(id) {
    const r = this.one('SELECT * FROM sync_state WHERE profile_id = ?', [id]);
    return {
      version: r ? r.version : 0, dirty: !!(r && r.dirty), conflict: r && r.conflict ? JSON.parse(r.conflict) : null,
      pendingSha: r ? r.pending_sha || null : null,
    };
  }
  setSyncState(id, patch) {
    const cur = this.getSyncState(id);
    const m = { ...cur, ...patch };
    this.run(`INSERT INTO sync_state(profile_id, version, dirty, conflict, pending_sha) VALUES(?,?,?,?,?)
      ON CONFLICT(profile_id) DO UPDATE SET version=excluded.version, dirty=excluded.dirty, conflict=excluded.conflict,
      pending_sha=excluded.pending_sha`,
    [id, m.version, m.dirty ? 1 : 0, m.conflict ? JSON.stringify(m.conflict) : null, m.pendingSha || null]);
  }
}

function normTags(t) {
  if (typeof t === 'string') t = t.split(',');
  if (!Array.isArray(t)) return [];
  return [...new Set(t.map((x) => String(x).trim()).filter(Boolean))];
}

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

module.exports = { Store, httpError, PROXY_TYPES, newId };
