'use strict';
// API + giao diện web. Dùng chung cho bản desktop (Electron) và chế độ server.
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { Store, httpError } = require('./core/store');
const { Launcher, findBrowser } = require('./core/launcher');
const fingerprint = require('./core/fingerprint');
const { checkProxy, parseProxyLines } = require('./core/net');
const { Updater } = require('./core/updater');
const { ShardX } = require('./core/shardx');
const { AgentManager } = require('./core/agent');
const { PostingManager } = require('./core/posting');
const PKG_VERSION = require('../package.json').version;

const DEFAULT_PORT = 47800;

// installer: do vỏ Electron cung cấp (Windows) để cài bản cập nhật; chế độ server không có => chỉ báo phiên bản.
async function createApp({ dataDir, headless = false, version = PKG_VERSION, installer = null, anthropicBaseURL, geminiBaseURL, openaiBaseURL, pickFolder = null }) {
  const store = await Store.open(dataDir);
  let token = store.getSetting('apiToken');
  if (!token) {
    token = crypto.randomBytes(24).toString('hex');
    store.setSetting('apiToken', token);
  }
  const shardx = new ShardX({ dataDir });
  const launcher = new Launcher({ store, dataDir, headless, shardx });
  const updater = new Updater({ store, dataDir, currentVersion: version, installer });
  updater.start();
  const agent = new AgentManager({ store, launcher, baseURL: anthropicBaseURL, geminiBaseURL, openaiBaseURL });
  const posting = new PostingManager({ store, launcher, dataDir });
  posting.start();

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '2mb' }));
  app.use((req, res, next) => { if (req.body == null || typeof req.body !== 'object') req.body = {}; next(); });
  app.use(express.static(path.join(__dirname, '..', 'public'), { index: 'index.html' }));

  // Mọi /api cần token (header Authorization: Bearer <token> hoặc X-Api-Token).
  app.use('/api', (req, res, next) => {
    const h = req.get('authorization') || '';
    const given = h.startsWith('Bearer ') ? h.slice(7) : (req.get('x-api-token') || '');
    const a = Buffer.from(given);
    const b = Buffer.from(token);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: 'Sai hoặc thiếu API token' });
    next();
  });
  // id trong đường dẫn: chỉ chấp nhận đúng dạng id do app sinh (12 ký tự hex)
  app.param('id', (req, res, next, id) => (/^[a-f0-9]{12}$/.test(id) ? next() : res.status(400).json({ error: 'id không hợp lệ' })));

  const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  // Chỉ lấy các trường hợp lệ của profile từ body (đúng kiểu dữ liệu).
  const profileInput = (b) => {
    const out = {};
    for (const k of ['name', 'group', 'notes', 'startUrl']) {
      if (b[k] === undefined) continue;
      if (typeof b[k] !== 'string') throw httpError(400, `Trường ${k} phải là chuỗi`);
      out[k] = b[k];
    }
    if (b.tags !== undefined) {
      if (typeof b.tags !== 'string' && !(Array.isArray(b.tags) && b.tags.every((t) => typeof t === 'string'))) throw httpError(400, 'tags phải là chuỗi hoặc mảng chuỗi');
      out.tags = b.tags;
    }
    if (b.proxyId !== undefined) {
      if (b.proxyId !== null && typeof b.proxyId !== 'string') throw httpError(400, 'proxyId không hợp lệ');
      out.proxyId = b.proxyId || null;
    }
    if (out.startUrl && !/^https?:\/\/\S+$/i.test(out.startUrl.trim())) throw httpError(400, 'Trang mở đầu phải là địa chỉ http:// hoặc https://');
    if (b.fingerprint !== undefined && !isObj(b.fingerprint)) throw httpError(400, 'fingerprint phải là object');
    return out;
  };

  const wrap = (fn) => (req, res) => Promise.resolve().then(() => fn(req, res)).then(
    (out) => { if (!res.headersSent) res.json(out === undefined ? { ok: true } : out); },
    (e) => {
      const status = e.status || 500;
      if (status >= 500) console.error('[api]', req.method, req.path, e);
      res.status(status).json({ error: e.message });
    },
  );

  const withStatus = (p) => ({
    ...p, running: launcher.status(p.id), busy: launcher.isBusy(p.id),
  });

  // ---------- profiles ----------
  app.get('/api/profiles', wrap(() => store.listProfiles().map(withStatus)));
  app.get('/api/profiles/:id', wrap((req) => {
    const p = store.getProfile(req.params.id);
    if (!p) throw httpError(404, 'Không tìm thấy profile');
    return withStatus(p);
  }));
  // Lõi ShardX: dựng fingerprint ShardX cố định khi chọn lõi lần đầu hoặc khi đổi mẫu thiết bị.
  //   fingerprint.shardxTemplate: id mẫu | 'random:Windows' | 'random:macOS' | 'random:Linux' | 'random:Android'
  const applyEngine = (fp, fpBody) => {
    if (fp.engine !== 'shardx') return fp;
    const tpl = isObj(fpBody) && typeof fpBody.shardxTemplate === 'string' ? fpBody.shardxTemplate : null;
    if (!fp.shardx || (tpl && tpl !== fp.shardx.template)) fp.shardx = shardx.buildProfileConfig(tpl || 'random:Windows');
    return fp;
  };
  app.post('/api/profiles', wrap((req) => {
    const input = profileInput(req.body);
    const fp = applyEngine(fingerprint.merge(fingerprint.generate(), req.body.fingerprint || {}), req.body.fingerprint);
    return withStatus(store.createProfile(input, fp));
  }));
  // Tạo nhiều profile một lần: { prefix, count, group, proxyIds?: [] (gán xoay vòng) }
  app.post('/api/profiles/bulk', wrap((req) => {
    const count = Number(req.body.count);
    if (!Number.isInteger(count) || count < 1 || count > 500) throw httpError(400, 'Số lượng phải từ 1 đến 500');
    const prefix = (typeof req.body.prefix === 'string' && req.body.prefix.trim()) || 'Profile';
    const proxyIds = Array.isArray(req.body.proxyIds) ? req.body.proxyIds.filter(Boolean) : [];
    const input = profileInput({ group: req.body.group, tags: req.body.tags, startUrl: req.body.startUrl, fingerprint: req.body.fingerprint });
    // kiểm tra hết trước khi tạo, để không tạo dở dang rồi mới báo lỗi
    const bad = proxyIds.find((pid) => typeof pid !== 'string' || !store.getProxy(pid));
    if (bad !== undefined) throw httpError(400, `Proxy không tồn tại: ${bad}`);
    applyEngine(fingerprint.merge(fingerprint.generate(), req.body.fingerprint || {}), req.body.fingerprint); // kiểm tra trước (vd chưa tải lõi)
    const start = store.listProfiles().length + 1;
    const created = [];
    for (let i = 0; i < count; i++) {
      created.push(store.createProfile({
        ...input, name: `${prefix} ${start + i}`,
        proxyId: proxyIds.length ? proxyIds[i % proxyIds.length] : null,
      }, applyEngine(fingerprint.merge(fingerprint.generate(), req.body.fingerprint || {}), req.body.fingerprint)));
    }
    return { created: created.length };
  }));
  app.put('/api/profiles/:id', wrap((req) => {
    const cur = store.getProfile(req.params.id);
    if (!cur) throw httpError(404, 'Không tìm thấy profile');
    const patch = profileInput(req.body);
    delete patch.id;
    if (req.body.fingerprint !== undefined) patch.fingerprint = applyEngine(fingerprint.merge(cur.fingerprint, req.body.fingerprint), req.body.fingerprint);
    return withStatus(store.updateProfile(req.params.id, patch));
  }));
  app.post('/api/profiles/:id/regenerate-fingerprint', wrap((req) => {
    const cur = store.getProfile(req.params.id);
    if (!cur) throw httpError(404, 'Không tìm thấy profile');
    if (launcher.isBusy(cur.id)) throw httpError(409, 'Đóng profile trước khi đổi fingerprint');
    // giữ các lựa chọn của người dùng (múi giờ, ngôn ngữ...), chỉ sinh lại phần phần cứng/seed
    const keep = { timezone: cur.fingerprint.timezone, locale: cur.fingerprint.locale, geolocation: cur.fingerprint.geolocation, noise: cur.fingerprint.noise, webrtc: cur.fingerprint.webrtc };
    const fp = fingerprint.merge(fingerprint.generate(), keep);
    // lõi ShardX: giữ lõi, sinh lại thiết bị từ cùng mẫu (seed mới)
    if (cur.fingerprint.engine === 'shardx') {
      fp.engine = 'shardx';
      fp.shardx = shardx.buildProfileConfig(cur.fingerprint.shardx?.template || 'random:Windows');
    }
    return withStatus(store.updateProfile(cur.id, { fingerprint: fp }));
  }));
  app.delete('/api/profiles/:id', wrap((req) => {
    const id = req.params.id;
    if (!store.getProfile(id)) throw httpError(404, 'Không tìm thấy profile');
    if (launcher.isBusy(id)) throw httpError(409, 'Profile đang mở, hãy đóng trước khi xoá');
    store.deleteProfile(id);
    launcher.removeProfileData(id);
  }));

  // ---------- mở / đóng (cũng là API tự động hoá) ----------
  app.post('/api/profiles/:id/start', wrap((req) => launcher.start(req.params.id)));
  app.post('/api/profiles/:id/stop', wrap(async (req) => ({ stopped: await launcher.stop(req.params.id) })));
  app.get('/api/running', wrap(() => launcher.listRunning()));
  app.post('/api/stop-all', wrap(async () => { await launcher.stopAll(); }));

  // ---------- lõi ShardX (thử nghiệm) ----------
  app.get('/api/shardx', wrap(() => shardx.status()));
  app.post('/api/shardx/install', wrap(() => {
    shardx.install().catch(() => {}); // chạy nền; theo dõi tiến độ qua GET /api/shardx
    return shardx.status();
  }));
  app.get('/api/shardx/templates', wrap(() => shardx.templates()));

  // ---------- proxies ----------
  app.get('/api/proxies', wrap(() => store.listProxies()));
  app.post('/api/proxies', wrap((req) => store.createProxy(req.body)));
  app.post('/api/proxies/import', wrap((req) => {
    const { proxies, errors } = parseProxyLines(req.body.text, req.body.type || 'http');
    let created = 0;
    for (const p of proxies) {
      try { store.createProxy(p); created++; } catch (e) { errors.push(`${p.host}:${p.port} — ${e.message}`); }
    }
    return { created, errors };
  }));
  app.put('/api/proxies/:id', wrap((req) => store.updateProxy(req.params.id, req.body)));
  app.delete('/api/proxies/:id', wrap((req) => {
    const inUse = store.listProfiles().filter((p) => p.proxyId === req.params.id && launcher.isBusy(p.id));
    if (inUse.length) throw httpError(409, `Proxy đang được dùng bởi profile đang mở: ${inUse.map((p) => p.name).join(', ')}`);
    store.deleteProxy(req.params.id);
  }));
  app.post('/api/proxies/:id/check', wrap(async (req) => {
    const p = store.getProxy(req.params.id, true);
    if (!p) throw httpError(404, 'Không tìm thấy proxy');
    const result = await checkProxy(p);
    store.setProxyCheck(p.id, result);
    return result;
  }));

  // ---------- cài đặt ----------
  app.get('/api/settings', wrap(() => {
    const browserPath = store.getSetting('browserPath', '');
    let detected = null;
    try { detected = findBrowser(browserPath); } catch (e) { detected = null; }
    return { browserPath, detectedBrowser: detected, apiToken: token, dataDir };
  }));
  app.put('/api/settings', wrap((req) => {
    if (req.body.browserPath !== undefined) {
      const bp = String(req.body.browserPath || '').trim();
      if (bp) findBrowser(bp); // báo lỗi nếu đường dẫn sai
      store.setSetting('browserPath', bp);
    }
  }));

  // ---------- cập nhật phần mềm ----------
  app.get('/api/update', wrap(() => updater.status()));
  app.post('/api/update/check', wrap(() => updater.check()));
  app.put('/api/update/settings', wrap((req) => { updater.setUrl(req.body.url); return updater.status(); }));
  // Tải + kiểm tra chữ ký + cài: app sẽ đóng mọi profile, chờ đồng bộ xong rồi tự khởi động lại bản mới.
  app.post('/api/update/install', wrap(() => updater.install()));
  app.post('/api/update/dismiss', wrap(() => { updater.dismissResult(); return updater.status(); }));

  // ---------- trợ lý AI ----------
  app.get('/api/ai/config', wrap(() => agent.config()));
  app.put('/api/ai/config', wrap((req) => agent.setConfig(req.body)));
  app.post('/api/ai/test', wrap(() => agent.testKey()));
  const pidOk = (req) => { if (!/^[a-f0-9]{8}$/.test(req.params.pid)) throw httpError(400, 'id khoá không hợp lệ'); return req.params.pid; };
  app.post('/api/ai/providers', wrap((req) => agent.addProvider(req.body)));
  app.post('/api/ai/chatgpt/login', wrap(() => agent.chatgptLoginStart()));
  const loginId = (req) => { if (!/^[a-f0-9]{12}$/.test(req.params.lid)) throw httpError(400, 'id không hợp lệ'); return req.params.lid; };
  app.get('/api/ai/chatgpt/login/:lid', wrap((req) => agent.chatgptLoginStatus(loginId(req))));
  app.delete('/api/ai/chatgpt/login/:lid', wrap((req) => agent.chatgptLoginCancel(loginId(req))));
  app.post('/api/ai/providers/order', wrap((req) => agent.orderProviders(req.body.ids)));
  app.put('/api/ai/providers/:pid', wrap((req) => agent.updateProvider(pidOk(req), req.body)));
  app.delete('/api/ai/providers/:pid', wrap((req) => agent.removeProvider(pidOk(req))));
  app.post('/api/ai/providers/:pid/test', wrap((req) => agent.testProvider(pidOk(req))));
  app.get('/api/ai/providers/:pid/models', wrap((req) => agent.listProviderModels(pidOk(req))));
  app.get('/api/ai/tasks', wrap(() => agent.list()));
  app.post('/api/ai/tasks', wrap((req) => agent.start(req.body)));
  app.get('/api/ai/tasks/:id', wrap((req) => agent.get(req.params.id, Number(req.query.since) || 0)));
  app.post('/api/ai/tasks/:id/message', wrap((req) => agent.message(req.params.id, req.body.text)));
  app.post('/api/ai/tasks/:id/stop', wrap((req) => agent.stop(req.params.id)));
  app.post('/api/ai/tasks/:id/approve', wrap((req) => agent.approve(req.params.id, String(req.body.approvalId || ''), req.body.ok === true)));
  app.delete('/api/ai/tasks/:id', wrap((req) => agent.remove(req.params.id)));

  // ---------- đăng video theo lịch ----------
  const cidOk = (req) => { if (!/^[a-f0-9]{8}$/.test(req.params.cid)) throw httpError(400, 'id kênh không hợp lệ'); return req.params.cid; };
  const jidOk = (req) => { if (!/^[a-f0-9]{12}$/.test(req.params.jid)) throw httpError(400, 'id không hợp lệ'); return req.params.jid; };
  app.get('/api/posting', wrap(() => posting.overview()));
  app.put('/api/posting/settings', wrap((req) => posting.setSettings(req.body || {})));
  app.post('/api/posting/channels', wrap((req) => posting.addChannel(req.body || {})));
  app.put('/api/posting/channels/:cid', wrap((req) => posting.updateChannel(cidOk(req), req.body || {})));
  app.delete('/api/posting/channels/:cid', wrap((req) => posting.removeChannel(cidOk(req))));
  app.post('/api/posting/channels/:cid/scan', wrap((req) => posting.scan(cidOk(req))));
  app.post('/api/posting/channels/:cid/schedule', wrap((req) => posting.schedule(cidOk(req), (req.body || {}).items)));
  app.put('/api/posting/jobs/:jid', wrap((req) => posting.updateJob(jidOk(req), req.body || {})));
  app.post('/api/posting/jobs/:jid/run', wrap((req) => posting.runNow(jidOk(req), { dryRun: !!(req.body || {}).dryRun })));
  app.post('/api/posting/jobs/:jid/cancel', wrap((req) => posting.cancelJob(jidOk(req))));
  app.delete('/api/posting/jobs/:jid', wrap((req) => posting.removeJob(jidOk(req))));
  app.get('/api/posting/jobs/:jid/shot', (req, res) => {
    try { res.set('cache-control', 'no-store'); res.sendFile(posting.shot(String(req.params.jid))); } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
  });
  // Hộp chọn thư mục của Windows (chỉ bản desktop); bản chạy server thì gõ đường dẫn.
  app.post('/api/pick-folder', wrap(async () => {
    if (!pickFolder) throw httpError(501, 'Chỉ chọn thư mục được ở bản desktop — hãy gõ đường dẫn');
    return { folder: await pickFolder() };
  }));

  app.use('/api', (req, res) => res.status(404).json({ error: 'Không có API này' }));

  return { app, store, launcher, updater, shardx, agent, posting, token };
}

// Khởi động HTTP server; nếu cổng mặc định bận thì lấy cổng ngẫu nhiên.
function listen(app, { host = '127.0.0.1', port = DEFAULT_PORT } = {}) {
  return new Promise((resolve, reject) => {
    const tryListen = (p, fallback) => {
      const srv = app.listen(p, host);
      srv.once('listening', () => resolve(srv));
      srv.once('error', (e) => {
        if (e.code === 'EADDRINUSE' && fallback) return tryListen(0, false);
        reject(e);
      });
    };
    tryListen(port, port !== 0);
  });
}

module.exports = { createApp, listen, DEFAULT_PORT };
