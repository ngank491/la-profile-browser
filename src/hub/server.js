'use strict';
// Sync hub: kho trung tâm cho nhiều máy chạy LA Profile Browser.
//
// Hub KHÔNG đọc được dữ liệu: mọi bản ghi (profile, proxy, cả lệnh xoá) và gói dữ liệu profile đều được
// máy khách mã hoá bằng khoá đồng bộ trước khi gửi. Hub chỉ biết id, thời điểm sửa, phiên bản,
// và máy nào đang giữ khoá profile. Lệnh xoá cũng được mã hoá, máy khách tự kiểm tra trước khi áp dụng,
// nên người có token hub cũng không thể giả lệnh xoá. Gói dữ liệu của profile bị xoá được giữ thêm
// GC_DAYS ngày (phòng trường hợp máy khác sửa sau và profile "sống lại").
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pipeline } = require('stream');
const express = require('express');
const { HubAccess } = require('./access');
const { mountAdmin } = require('./admin');

const LOCK_TTL_MS = 120 * 1000; // không có heartbeat trong 2 phút => khoá hết hạn
const KEEP_VERSIONS = 2;
const GC_DAYS = 30;
const MAX_BUNDLE_BYTES = 4 * 1024 ** 3;
const ID_RE = /^[a-z0-9_-]{1,64}$/i;

class HubState {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'state.json');
    fs.mkdirSync(path.join(dir, 'bundles'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'tmp'), { recursive: true });
    // file tạm sót lại từ lần tải lên bị ngắt giữa chừng
    for (const f of fs.readdirSync(path.join(dir, 'tmp'))) fs.rmSync(path.join(dir, 'tmp', f), { force: true, recursive: true });
    this.s = this._load();
    if (!this.s.hubId) { this.s.hubId = crypto.randomBytes(8).toString('hex'); this.save(); }
    // heartbeat chỉ giữ trong RAM; sau khi hub khởi động lại, cho các khoá đang có thêm một chu kỳ
    const now = Date.now();
    for (const l of Object.values(this.s.locks)) l.heartbeatAt = now;
  }
  _load() {
    for (const f of [this.file, this.file + '.bak']) {
      if (!fs.existsSync(f)) continue;
      try {
        const s = JSON.parse(fs.readFileSync(f, 'utf8'));
        if (f !== this.file) console.error(`[hub] state.json hỏng, đã khôi phục từ ${f}`);
        return { rev: 0, records: {}, bundles: {}, locks: {}, tokens: {}, devices: {}, admin: null, ...s };
      } catch (e) {
        console.error(`[hub] không đọc được ${f}: ${e.message}`);
      }
    }
    if (fs.existsSync(this.file)) throw new Error('state.json và bản .bak đều hỏng — dừng để không ghi đè dữ liệu');
    return { rev: 0, records: {}, bundles: {}, locks: {}, tokens: {}, devices: {}, admin: null };
  }
  save() {
    const tmp = this.file + '.tmp';
    const fd = fs.openSync(tmp, 'w');
    try { fs.writeSync(fd, JSON.stringify(this.s)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    if (fs.existsSync(this.file)) fs.copyFileSync(this.file, this.file + '.bak');
    fs.renameSync(tmp, this.file);
  }
  bundleDir(id) { return path.join(this.dir, 'bundles', id); }

  activeLock(id) {
    const l = this.s.locks[id];
    if (!l) return null;
    if (Date.now() - l.heartbeatAt > LOCK_TTL_MS) return { ...l, stale: true };
    return l;
  }
  publicLocks() {
    const out = {};
    for (const id of Object.keys(this.s.locks)) {
      const l = this.activeLock(id);
      if (l && !l.stale) out[id] = { deviceId: l.deviceId, deviceName: l.deviceName, at: l.at };
    }
    return out;
  }
  // Xoá hẳn gói của profile đã bị xoá quá GC_DAYS ngày (và không sống lại).
  gc() {
    const cutoff = new Date(Date.now() - GC_DAYS * 86400 * 1000).toISOString();
    let changed = false;
    for (const id of Object.keys(this.s.bundles)) {
      const rec = this.s.records[`profile:${id}`];
      if (rec && rec.deleted && rec.updatedAt < cutoff) {
        fs.rmSync(this.bundleDir(id), { recursive: true, force: true });
        delete this.s.bundles[id];
        delete this.s.locks[id];
        changed = true;
      }
    }
    if (changed) this.save();
  }
}

function createHubApp({ dataDir, token }) {
  const st = new HubState(dataDir);
  st.gc();
  const gcTimer = setInterval(() => { try { st.gc(); } catch (e) { console.error('[hub] gc', e.message); } }, 6 * 3600 * 1000);
  gcTimer.unref();

  const access = new HubAccess(st, token);
  const app = express();
  app.disable('x-powered-by');
  mountAdmin(app, { st, access, dataDir });

  app.use('/hub', (req, res, next) => {
    const h = req.get('authorization') || '';
    const tokenId = access.authenticate(h.startsWith('Bearer ') ? h.slice(7) : '');
    if (!tokenId) return res.status(401).json({ error: 'Sai token của hub (hoặc token đã bị thu hồi)' });
    req.tokenId = tokenId;
    next();
  });

  const json = express.json({ limit: '20mb' });
  // ghi nhận máy: header x-lapb-device-* (LA >= 0.5.2); máy cũ chỉ được nhận ra qua lệnh khoá profile
  app.use('/hub', (req, res, next) => { access.seen(req.tokenId, req); next(); });
  const fail = (res, status, error, extra = {}) => res.status(status).json({ error, ...extra });
  const checkId = (req, res, next) => (ID_RE.test(req.params.id) ? next() : fail(res, 400, 'id không hợp lệ'));

  app.get('/hub/v1/ping', (req, res) => res.json({ ok: true, hubId: st.s.hubId, rev: st.s.rev, time: Date.now() }));

  // ---------- catalog: bản ghi mã hoá, last-write-wins theo updatedAt ----------
  app.get('/hub/v1/catalog', (req, res) => {
    const since = Number(req.query.since) || 0;
    const records = Object.values(st.s.records).filter((r) => r.rev > since);
    res.json({
      hubId: st.s.hubId, rev: st.s.rev, records, locks: st.publicLocks(),
      versions: Object.fromEntries(Object.entries(st.s.bundles).map(([k, v]) => [k, v.version])),
    });
  });

  app.post('/hub/v1/catalog', json, (req, res) => {
    const list = Array.isArray(req.body.records) ? req.body.records : [];
    let applied = 0;
    for (const r of list) {
      if (!['profile', 'proxy', 'meta'].includes(r.kind) || !ID_RE.test(String(r.id))) continue;
      if (typeof r.updatedAt !== 'string' || typeof r.blob !== 'string' || r.blob.length > 1e6) continue;
      // mốc thời gian ở tương lai xa sẽ "khoá chết" bản ghi theo last-write-wins => từ chối
      const t = Date.parse(r.updatedAt);
      if (!Number.isFinite(t) || t > Date.now() + 24 * 3600 * 1000) continue;
      const key = `${r.kind}:${r.id}`;
      const cur = st.s.records[key];
      // meta (vd keycheck) chỉ ghi lần đầu, không cho máy khác đè => phát hiện sai khoá
      if (r.kind === 'meta' && cur) continue;
      if (cur && cur.updatedAt >= r.updatedAt) continue;
      st.s.rev += 1;
      st.s.records[key] = { kind: r.kind, id: r.id, updatedAt: r.updatedAt, deleted: !!r.deleted, blob: r.blob, rev: st.s.rev };
      applied += 1;
    }
    if (applied) st.save();
    res.json({ rev: st.s.rev, applied });
  });

  // ---------- khoá profile: mỗi profile chỉ mở trên một máy ----------
  app.get('/hub/v1/profiles/:id/state', checkId, (req, res) => {
    const b = st.s.bundles[req.params.id];
    res.json({ version: b ? b.version : 0, sha256: b?.sha256 || null, size: b?.size || 0, uploadedAt: b?.uploadedAt || null, uploadedBy: b?.deviceName || null, lock: st.activeLock(req.params.id) });
  });

  app.post('/hub/v1/profiles/:id/lock', checkId, json, (req, res) => {
    const { deviceId, deviceName, force } = req.body || {};
    if (!deviceId) return fail(res, 400, 'Thiếu deviceId');
    if (!req.get('x-lapb-device-id')) access.seen(req.tokenId, req, { id: String(deviceId), name: deviceName });
    const id = req.params.id;
    const rec = st.s.records[`profile:${id}`];
    // chỉ là gợi ý cho máy khách (hub không xác thực được lệnh xoá); máy khách tự kiểm tra catalog
    if (rec && rec.deleted) return fail(res, 410, 'Profile đã bị xoá trên hub');
    const cur = st.activeLock(id);
    if (cur && !cur.stale && cur.deviceId !== deviceId && !force) {
      return fail(res, 423, `Profile đang mở trên máy “${cur.deviceName}”`, { lock: cur });
    }
    const now = Date.now();
    st.s.locks[id] = { deviceId, deviceName: String(deviceName || deviceId).slice(0, 80), at: cur && cur.deviceId === deviceId ? cur.at : now, heartbeatAt: now };
    st.save();
    const b = st.s.bundles[id];
    res.json({ lock: st.s.locks[id], version: b ? b.version : 0, sha256: b?.sha256 || null, tookOverFrom: cur && !cur.stale && cur.deviceId !== deviceId ? cur.deviceName : null });
  });

  app.post('/hub/v1/profiles/:id/heartbeat', checkId, json, (req, res) => {
    const l = st.s.locks[req.params.id];
    if (!l || l.deviceId !== req.body?.deviceId) return fail(res, 409, 'Máy này không còn giữ khoá profile (đã bị máy khác mở cưỡng bức?)');
    l.heartbeatAt = Date.now(); // chỉ trong RAM, không ghi đĩa mỗi 30 giây
    res.json({ ok: true });
  });

  app.post('/hub/v1/profiles/:id/unlock', checkId, json, (req, res) => {
    const l = st.s.locks[req.params.id];
    if (l && l.deviceId === req.body?.deviceId) { delete st.s.locks[req.params.id]; st.save(); }
    res.json({ ok: true });
  });

  // ---------- gói dữ liệu profile (đã mã hoá) ----------
  app.put('/hub/v1/profiles/:id/bundle', checkId, (req, res) => {
    const id = req.params.id;
    const deviceId = req.get('x-device-id');
    const baseVersion = Number(req.get('x-base-version'));
    const wantSha = String(req.get('x-sha256') || '').toLowerCase();
    const holds = () => { const l = st.s.locks[id]; return !!l && l.deviceId === deviceId; };
    if (!holds()) { req.resume(); return fail(res, 409, 'Phải giữ khoá profile mới được tải lên'); }
    const cur = st.s.bundles[id];
    const curVersion = cur ? cur.version : 0;
    if (baseVersion !== curVersion) { req.resume(); return fail(res, 409, 'Hub đã có phiên bản mới hơn', { version: curVersion }); }
    const len = Number(req.get('content-length') || 0);
    if (len > MAX_BUNDLE_BYTES) { req.resume(); return fail(res, 413, 'Gói dữ liệu quá lớn'); }

    const tmp = path.join(st.dir, 'tmp', `${id}-${crypto.randomBytes(4).toString('hex')}`);
    const out = fs.createWriteStream(tmp);
    const hash = crypto.createHash('sha256');
    let size = 0;
    let done = false;
    const abort = (status, msg) => {
      if (done) return;
      done = true;
      out.destroy();
      fs.rm(tmp, { force: true }, () => {});
      if (status && !res.headersSent) { res.status(status).json({ error: msg }); req.unpipe(out); req.resume(); }
    };
    req.on('data', (c) => {
      size += c.length;
      hash.update(c);
      if (size > MAX_BUNDLE_BYTES) abort(413, 'Gói dữ liệu quá lớn');
    });
    req.on('aborted', () => abort(null));
    req.pipe(out);
    out.on('error', (e) => abort(500, e.message));
    out.on('finish', () => {
      if (done) return;
      done = true;
      const sha = hash.digest('hex');
      const drop = (status, error, extra) => { fs.rmSync(tmp, { force: true }); fail(res, status, error, extra); };
      if (wantSha && sha !== wantSha) return drop(400, 'Sai checksum, gói bị hỏng khi truyền');
      // kiểm tra lại sau khi nhận xong: khoá có thể đã hết hạn / bị máy khác giành trong lúc tải lên
      if (!holds()) return drop(409, 'Mất khoá profile trong lúc tải lên (máy khác đã mở)');
      const now = st.s.bundles[id];
      if ((now ? now.version : 0) !== baseVersion) return drop(409, 'Hub đã có phiên bản mới hơn', { version: now ? now.version : 0 });
      try {
        const version = baseVersion + 1;
        const dir = st.bundleDir(id);
        fs.mkdirSync(dir, { recursive: true });
        fs.renameSync(tmp, path.join(dir, `${version}.bin`));
        st.s.bundles[id] = { version, sha256: sha, size, uploadedAt: new Date().toISOString(), deviceName: st.s.locks[id].deviceName };
        st.save();
        for (const f of fs.readdirSync(dir)) {
          const v = parseInt(f, 10);
          if (Number.isInteger(v) && v <= version - KEEP_VERSIONS) fs.rmSync(path.join(dir, f), { force: true });
        }
        res.json({ version, sha256: sha, size });
      } catch (e) {
        fs.rmSync(tmp, { force: true });
        fail(res, 500, e.message);
      }
    });
  });

  app.get('/hub/v1/profiles/:id/bundle', checkId, (req, res) => {
    const b = st.s.bundles[req.params.id];
    if (!b) return fail(res, 404, 'Hub chưa có dữ liệu của profile này');
    const file = path.join(st.bundleDir(req.params.id), `${b.version}.bin`);
    if (!fs.existsSync(file)) return fail(res, 404, 'Thiếu file dữ liệu trên hub');
    res.setHeader('x-version', String(b.version));
    res.setHeader('x-sha256', b.sha256);
    res.setHeader('content-type', 'application/octet-stream');
    res.setHeader('content-length', String(b.size));
    pipeline(fs.createReadStream(file), res, (err) => {
      if (err && !res.headersSent) fail(res, 500, err.message);
      else if (err) res.destroy();
    });
  });

  app.use('/hub', (req, res) => fail(res, 404, 'Không có API này'));
  // lỗi bất ngờ trong handler: trả 500 thay vì làm sập tiến trình
  app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    console.error('[hub]', req.method, req.path, err.message);
    if (!res.headersSent) fail(res, err.status || 500, err.message);
  });
  return { app, state: st, access };
}

module.exports = { createHubApp, LOCK_TTL_MS, GC_DAYS };
