'use strict';
// Trang quản trị hub: http://<hub>/admin
//   - Lần đầu: nhập mã thiết lập (file <data>/admin-setup-code trên máy chủ) + đặt mật khẩu quản trị.
//   - Quên mật khẩu: tạo file <data>/reset-admin rồi khởi động lại hub => có mã thiết lập mới.
// Phiên đăng nhập: cookie HttpOnly + SameSite=Strict; mọi lệnh thay đổi cần thêm header x-lapb-admin
// (trình duyệt không gửi header tự đặt sang trang khác nếu không có CORS) => chống CSRF.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');

const SESSION_MS = 12 * 3600 * 1000;
const MAX_FAILS = 5;
const FAIL_WINDOW_MS = 15 * 60 * 1000;
const COOKIE = 'lapb_admin';
const PKG_VERSION = (() => { try { return require('../../package.json').version; } catch { return null; } })();

function hashPassword(pw, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(String(pw), salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
  return { salt, hash };
}
function checkPassword(pw, admin) {
  if (!admin) return false;
  const h = Buffer.from(hashPassword(pw, admin.salt).hash, 'hex');
  const want = Buffer.from(admin.hash, 'hex');
  return h.length === want.length && crypto.timingSafeEqual(h, want);
}
const goodPassword = (pw) => typeof pw === 'string' && pw.length >= 8 && pw.length <= 200;

function mountAdmin(app, { st, access, dataDir, startedAt = Date.now() }) {
  const setupFile = path.join(dataDir, 'admin-setup-code');
  const resetFile = path.join(dataDir, 'reset-admin');
  if (fs.existsSync(resetFile)) {
    st.s.admin = null;
    st.save();
    fs.rmSync(resetFile, { force: true });
    fs.rmSync(setupFile, { force: true });
    console.log('[hub] đã xoá mật khẩu quản trị (reset-admin)');
  }
  let setupCode = null;
  if (!st.s.admin) {
    if (fs.existsSync(setupFile)) setupCode = fs.readFileSync(setupFile, 'utf8').trim();
    if (!/^[A-Z0-9]{4}(-[A-Z0-9]{4}){3}$/.test(setupCode || '')) {
      const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
      setupCode = Array.from({ length: 4 }, () => Array.from({ length: 4 }, () => abc[crypto.randomInt(abc.length)]).join('')).join('-');
      fs.writeFileSync(setupFile, `${setupCode}\n`, { mode: 0o600 });
    }
    console.log(`[hub] chưa có mật khẩu quản trị — mở /admin, mã thiết lập trong ${setupFile}`);
  } else {
    fs.rmSync(setupFile, { force: true });
  }

  const sessions = new Map(); // id -> hết hạn lúc
  const fails = new Map();    // ip -> [thời điểm sai]
  const ipOf = (req) => String(req.ip || req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
  const cookieOf = (req) => {
    for (const part of String(req.headers.cookie || '').split(';')) {
      const [k, ...v] = part.trim().split('=');
      if (k === COOKIE) return v.join('=');
    }
    return null;
  };
  const loggedIn = (req) => {
    const id = cookieOf(req);
    const exp = id && sessions.get(id);
    if (!exp) return false;
    if (exp < Date.now()) { sessions.delete(id); return false; }
    sessions.set(id, Date.now() + SESSION_MS); // gia hạn khi còn dùng
    return true;
  };
  const startSession = (res) => {
    const id = crypto.randomBytes(32).toString('base64url');
    sessions.set(id, Date.now() + SESSION_MS);
    res.setHeader('Set-Cookie', `${COOKIE}=${id}; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MS / 1000}`);
  };
  const tooMany = (ip) => {
    const now = Date.now();
    const list = (fails.get(ip) || []).filter((t) => now - t < FAIL_WINDOW_MS);
    fails.set(ip, list);
    return list.length >= MAX_FAILS;
  };
  const failed = (ip) => fails.set(ip, [...(fails.get(ip) || []), Date.now()]);
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [k, exp] of sessions) if (exp < now) sessions.delete(k);
    for (const [ip, list] of fails) if (!list.some((t) => now - t < FAIL_WINDOW_MS)) fails.delete(ip);
  }, 10 * 60 * 1000);
  sweep.unref();

  const fail = (res, status, error) => res.status(status).json({ error });
  const api = express.Router();
  api.use(express.json({ limit: '64kb' }));
  api.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'GET' && req.get('x-lapb-admin') !== '1') return fail(res, 403, 'Thiếu header x-lapb-admin');
    next();
  });
  const need = (req, res, next) => (loggedIn(req) ? next() : fail(res, 401, 'Cần đăng nhập'));

  api.get('/me', (req, res) => res.json({ setup: !st.s.admin, loggedIn: loggedIn(req), setupFile: !st.s.admin ? setupFile : null }));

  api.post('/setup', (req, res) => {
    const ip = ipOf(req);
    if (st.s.admin) return fail(res, 409, 'Hub đã có mật khẩu quản trị');
    if (tooMany(ip)) return fail(res, 429, 'Sai quá nhiều lần, thử lại sau 15 phút');
    const code = String(req.body?.code || '').trim().toUpperCase();
    const a = Buffer.from(code);
    const b = Buffer.from(setupCode || '');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) { failed(ip); return fail(res, 403, 'Mã thiết lập không đúng'); }
    if (!goodPassword(req.body?.password)) return fail(res, 400, 'Mật khẩu phải từ 8 ký tự');
    st.s.admin = { ...hashPassword(req.body.password), setAt: new Date().toISOString() };
    st.save();
    fs.rmSync(setupFile, { force: true });
    setupCode = null;
    startSession(res);
    res.json({ ok: true });
  });

  api.post('/login', (req, res) => {
    const ip = ipOf(req);
    if (!st.s.admin) return fail(res, 409, 'Hub chưa đặt mật khẩu quản trị');
    if (tooMany(ip)) return fail(res, 429, 'Sai quá nhiều lần, thử lại sau 15 phút');
    if (!checkPassword(req.body?.password, st.s.admin)) { failed(ip); return fail(res, 403, 'Sai mật khẩu'); }
    fails.delete(ip);
    startSession(res);
    res.json({ ok: true });
  });

  api.post('/logout', (req, res) => {
    const id = cookieOf(req);
    if (id) sessions.delete(id);
    res.setHeader('Set-Cookie', `${COOKIE}=; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=0`);
    res.json({ ok: true });
  });

  api.post('/password', need, (req, res) => {
    if (!checkPassword(req.body?.current, st.s.admin)) return fail(res, 403, 'Mật khẩu hiện tại không đúng');
    if (!goodPassword(req.body?.password)) return fail(res, 400, 'Mật khẩu mới phải từ 8 ký tự');
    st.s.admin = { ...hashPassword(req.body.password), setAt: new Date().toISOString() };
    st.save();
    sessions.clear(); // đăng xuất mọi nơi khác
    startSession(res);
    res.json({ ok: true });
  });

  api.get('/overview', need, (req, res) => {
    const locks = st.publicLocks();
    const profiles = Object.values(st.s.records).filter((r) => r.kind === 'profile').map((r) => {
      const b = st.s.bundles[r.id];
      return {
        id: r.id, updatedAt: r.updatedAt, deleted: !!r.deleted,
        version: b ? b.version : 0, size: b ? b.size : 0, uploadedAt: b?.uploadedAt || null, uploadedBy: b?.deviceName || null,
        lock: locks[r.id] || null,
      };
    }).sort((a, b) => Number(a.deleted) - Number(b.deleted) || (b.uploadedAt || b.updatedAt).localeCompare(a.uploadedAt || a.updatedAt));
    const live = profiles.filter((p) => !p.deleted);
    res.json({
      hub: {
        id: st.s.hubId, version: PKG_VERSION, startedAt: new Date(startedAt).toISOString(),
        profiles: live.length, deletedProfiles: profiles.length - live.length,
        proxies: Object.values(st.s.records).filter((r) => r.kind === 'proxy' && !r.deleted).length,
        bytes: Object.values(st.s.bundles).reduce((n, b) => n + (b.size || 0), 0),
        adminSetAt: st.s.admin?.setAt || null,
      },
      devices: access.devices(),
      tokens: access.tokens(),
      profiles,
    });
  });

  api.post('/tokens', need, (req, res) => res.json(access.createToken(req.body?.label)));
  api.post('/tokens/:id/revoke', need, (req, res) => (access.revokeToken(req.params.id) ? res.json({ ok: true }) : fail(res, 404, 'Không có token này')));
  api.post('/tokens/:id/rename', need, (req, res) => (access.renameToken(req.params.id, req.body?.label) ? res.json({ ok: true }) : fail(res, 404, 'Không có token này')));
  api.post('/tokens/:id/delete', need, (req, res) => (access.deleteToken(req.params.id) ? res.json({ ok: true }) : fail(res, 400, 'Chỉ xoá được token đã thu hồi')));
  api.post('/devices/:id/forget', need, (req, res) => (access.forgetDevice(req.params.id) ? res.json({ ok: true }) : fail(res, 404, 'Không có máy này')));
  // Gỡ khoá profile khi máy giữ khoá đã hỏng/mất (máy đó sẽ được báo mất khoá ở lần heartbeat tới).
  api.post('/profiles/:id/unlock', need, (req, res) => {
    if (!st.s.locks[req.params.id]) return fail(res, 404, 'Profile này không bị khoá');
    delete st.s.locks[req.params.id];
    st.save();
    res.json({ ok: true });
  });
  api.use((req, res) => fail(res, 404, 'Không có API này'));

  app.use('/admin/api', api);
  const page = path.join(__dirname, 'admin.html');
  app.get(['/admin', '/admin/'], (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'");
    res.sendFile(page);
  });
  app.get('/', (req, res) => res.redirect('/admin'));
}

module.exports = { mountAdmin, hashPassword, checkPassword };
