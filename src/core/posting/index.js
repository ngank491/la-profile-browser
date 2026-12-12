'use strict';
// Đăng video theo lịch: mỗi "kênh" = một profile + một nền tảng + một thư mục video + khung giờ đăng.
// Phần mềm tự giữ lịch: tới giờ thì mở profile, chạy kịch bản đăng cố định (platforms.js), không dùng AI.
// Máy và phần mềm phải đang mở lúc tới giờ; lỡ giờ quá lâu thì việc chuyển sang "Lỡ giờ" chờ người dùng bấm đăng.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { httpError } = require('../store');
const { PLATFORMS } = require('./platforms');

const VIDEO_EXT = new Set(['.mp4', '.mov', '.m4v', '.webm', '.mkv', '.avi']);
const DEFAULTS = { concurrency: 2, lateMinutes: 180, uploadMinutes: 30 };
const KEEP_DONE = 500; // giữ tối đa chừng này việc đã xong / đã huỷ trong lịch sử
const TICK_MS = 15000;
const hex = (n) => crypto.randomBytes(n).toString('hex');
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const toMin = (hhmm) => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };
const randInt = (a, b) => a + crypto.randomInt(b - a + 1);
// làm tròn mốc thời gian tới bước phút (TikTok chỉ hẹn theo bước 5 phút)
const roundStep = (ms, step) => { const q = step * 60000; return Math.round(ms / q) * q; };
const nativeOf = (j) => (j.mode === 'native' && PLATFORMS[j.platform] && PLATFORMS[j.platform].native) || null;

// "2026-12-12 19:00", "2026-12-12T19:00", "12/12/2026 19:00" (giờ máy) => Date
function parseLocal(s) {
  const t = String(s || '').trim();
  let m = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})$/);
  if (m) return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  m = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2})$/);
  if (m) return new Date(+m[3], +m[2] - 1, +m[1], +m[4], +m[5]);
  return null;
}

// File mô tả cùng tên với video. Các dòng đầu "Tiêu đề: …", "Giờ đăng: …" (không bắt buộc), phần còn lại là mô tả.
function parseDescription(text) {
  const lines = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
  const out = { title: '', at: null, description: '' };
  let i = 0;
  for (; i < lines.length; i++) {
    const m = lines[i].match(/^\s*(tiêu đề|tieu de|title|giờ đăng|gio dang|lịch đăng|lich dang|schedule|time)\s*:\s*(.*)$/i);
    if (!m) break;
    const key = m[1].toLowerCase();
    if (/^(tiêu đề|tieu de|title)$/.test(key)) out.title = m[2].trim();
    else {
      const d = parseLocal(m[2]);
      if (!d || Number.isNaN(d.getTime())) throw new Error(`giờ đăng "${m[2].trim()}" không đúng dạng (vd 2026-12-12 19:00)`);
      out.at = d;
    }
  }
  if (i > 0 && /^\s*-{3,}\s*$/.test(lines[i] || '')) i++;
  out.description = lines.slice(i).join('\n').trim();
  return out;
}

class PostingManager {
  constructor({ store, launcher, dataDir }) {
    this.store = store;
    this.launcher = launcher;
    this.shotDir = path.join(dataDir, 'posting');
    this.running = new Map(); // jobId -> { profileId, abort }
    this.timer = null;
    // Việc đang chạy lúc phần mềm tắt đột ngột: không biết đã bấm Đăng hay chưa => không tự đăng lại.
    const st = this._state();
    let changed = false;
    for (const j of st.jobs) {
      if (j.status === 'running') {
        j.status = 'failed';
        j.error = 'Phần mềm bị tắt giữa lúc đang đăng — kiểm tra trên nền tảng xem video đã lên chưa rồi mới đăng lại';
        changed = true;
      }
    }
    if (changed) this._save(st);
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), TICK_MS); this.timer.unref?.();
    this.first = setTimeout(() => this.tick(), 3000); this.first.unref?.();
  }
  stop() { clearInterval(this.timer); clearTimeout(this.first); this.timer = null; this.first = null; }

  // ---------- dữ liệu ----------
  _state() {
    const s = this.store.getSetting('posting', null) || {};
    return { channels: Array.isArray(s.channels) ? s.channels : [], jobs: Array.isArray(s.jobs) ? s.jobs : [], settings: { ...DEFAULTS, ...(s.settings || {}) } };
  }
  _save(st) {
    // gọn lịch sử
    const old = st.jobs.filter((j) => ['done', 'cancelled'].includes(j.status));
    if (old.length > KEEP_DONE) {
      const drop = new Set(old.sort((a, b) => (a.doneAt || a.at).localeCompare(b.doneAt || b.at)).slice(0, old.length - KEEP_DONE).map((j) => j.id));
      st.jobs = st.jobs.filter((j) => !drop.has(j.id));
    }
    this.store.setSetting('posting', st);
  }
  _jobOut(j, st) {
    const ch = st.channels.find((c) => c.id === j.channelId);
    const p = this.store.getProfile(j.profileId);
    const nat = nativeOf(j);
    const uploadFrom = nat && j.status === 'scheduled' && Date.parse(j.at) - nat.maxAhead > Date.now() ? new Date(Date.parse(j.at) - nat.maxAhead).toISOString() : null;
    return { ...j, uploadFrom, channelName: ch ? ch.name : '(đã xoá kênh)', profileName: p ? p.name : '(đã xoá profile)', platformLabel: PLATFORMS[j.platform].label, hasShot: fs.existsSync(this._shotPath(j.id)) };
  }
  overview() {
    const st = this._state();
    return {
      settings: st.settings,
      platforms: Object.fromEntries(Object.entries(PLATFORMS).map(([k, v]) => [k, { label: v.label, needsTitle: v.needsTitle, maxDesc: v.maxDesc, native: v.native ? { days: v.native.days, step: v.native.step } : null }])),
      channels: st.channels.map((c) => {
        const p = this.store.getProfile(c.profileId);
        const jobs = st.jobs.filter((j) => j.channelId === c.id);
        return { ...c, profileName: p ? p.name : '(đã xoá profile)', scheduled: jobs.filter((j) => j.status === 'scheduled').length, done: jobs.filter((j) => j.status === 'done').length };
      }),
      jobs: st.jobs.slice().sort((a, b) => a.at.localeCompare(b.at)).map((j) => this._jobOut(j, st)),
    };
  }
  setSettings(b) {
    const st = this._state();
    if (b.concurrency !== undefined) {
      const n = Number(b.concurrency);
      if (!Number.isInteger(n) || n < 1 || n > 10) throw httpError(400, 'Số profile đăng cùng lúc phải từ 1 đến 10');
      st.settings.concurrency = n;
    }
    if (b.lateMinutes !== undefined) {
      const n = Number(b.lateMinutes);
      if (!Number.isInteger(n) || n < 0 || n > 1440) throw httpError(400, 'Thời gian cho phép trễ phải từ 0 đến 1440 phút');
      st.settings.lateMinutes = n;
    }
    if (b.uploadMinutes !== undefined) {
      const n = Number(b.uploadMinutes);
      if (!Number.isInteger(n) || n < 5 || n > 180) throw httpError(400, 'Thời gian chờ tải lên phải từ 5 đến 180 phút');
      st.settings.uploadMinutes = n;
    }
    this._save(st);
    return st.settings;
  }

  // ---------- kênh ----------
  _checkChannel(b, cur = {}) {
    const c = { ...cur };
    if (b.name !== undefined || !cur.id) {
      c.name = String(b.name ?? '').trim().slice(0, 80);
      if (!c.name) throw httpError(400, 'Đặt tên kênh');
    }
    if (b.profileId !== undefined || !cur.id) {
      if (!this.store.getProfile(String(b.profileId || ''))) throw httpError(400, 'Chọn profile');
      c.profileId = b.profileId;
    }
    if (b.platform !== undefined || !cur.id) {
      if (!PLATFORMS[b.platform]) throw httpError(400, 'Chọn nền tảng TikTok, Facebook hoặc YouTube');
      c.platform = b.platform;
    }
    if (b.folder !== undefined || !cur.id) {
      const f = String(b.folder || '').trim();
      if (!f || !path.isAbsolute(f)) throw httpError(400, 'Nhập đường dẫn đầy đủ tới thư mục video (vd D:\\Video\\Shop A)');
      let st;
      try { st = fs.statSync(f); } catch { throw httpError(400, 'Không thấy thư mục này trên máy'); }
      if (!st.isDirectory()) throw httpError(400, 'Đường dẫn không phải thư mục');
      c.folder = path.resolve(f);
    }
    if (b.mode !== undefined || !cur.id) {
      const nat = PLATFORMS[c.platform].native;
      c.mode = b.mode === 'native' || (b.mode === undefined && nat) ? 'native' : 'app';
      if (c.mode === 'native' && !nat) c.mode = 'app'; // YouTube: phần mềm tự đăng
    } else if (c.mode === 'native' && !PLATFORMS[c.platform].native) c.mode = 'app';
    if (b.timeMode !== undefined || !cur.id) c.timeMode = b.timeMode === 'random' ? 'random' : 'fixed';
    const intIn = (v, lo, hi, msg) => { const n = Number(v); if (!Number.isInteger(n) || n < lo || n > hi) throw httpError(400, msg); return n; };
    if (c.timeMode === 'random') {
      const from = String(b.winFrom ?? c.winFrom ?? '08:00').trim(); const to = String(b.winTo ?? c.winTo ?? '22:00').trim();
      for (const x of [from, to]) if (!TIME_RE.test(x)) throw httpError(400, `Giờ "${x}" không đúng dạng HH:MM`);
      if (toMin(to) - toMin(from) < 30) throw httpError(400, 'Khoảng giờ ngẫu nhiên phải dài ít nhất 30 phút (và không qua nửa đêm)');
      c.winFrom = from; c.winTo = to;
      c.perMin = intIn(b.perMin ?? c.perMin ?? 1, 1, 10, 'Số video mỗi ngày từ 1 đến 10');
      c.perMax = intIn(b.perMax ?? c.perMax ?? c.perMin, 1, 10, 'Số video mỗi ngày từ 1 đến 10');
      if (c.perMax < c.perMin) throw httpError(400, 'Số video mỗi ngày: "đến" phải ≥ "từ"');
      c.gapMin = intIn(b.gapMin ?? c.gapMin ?? 1, 1, 14, 'Số ngày cách nhau từ 1 đến 14 (1 = ngày nào cũng đăng)');
      c.gapMax = intIn(b.gapMax ?? c.gapMax ?? c.gapMin, 1, 14, 'Số ngày cách nhau từ 1 đến 14 (1 = ngày nào cũng đăng)');
      if (c.gapMax < c.gapMin) throw httpError(400, 'Số ngày cách nhau: "đến" phải ≥ "từ"');
    }
    if (b.jitter !== undefined || !cur.id) c.jitter = intIn(b.jitter ?? 0, 0, 120, 'Lệch ngẫu nhiên từ 0 đến 120 phút');
    if (c.timeMode === 'fixed' && (b.slots !== undefined || !cur.slots)) {
      const arr = (Array.isArray(b.slots) ? b.slots : String(b.slots || '').split(/[\s,;]+/)).map((x) => String(x).trim()).filter(Boolean)
        .map((x) => (/^\d:\d\d$/.test(x) ? `0${x}` : x));
      if (!arr.length) throw httpError(400, 'Nhập ít nhất một khung giờ đăng, vd 08:00, 19:30');
      for (const x of arr) if (!TIME_RE.test(x)) throw httpError(400, `Khung giờ "${x}" không đúng dạng HH:MM`);
      if (arr.length > 24) throw httpError(400, 'Tối đa 24 khung giờ mỗi ngày');
      c.slots = [...new Set(arr)].sort();
    }
    if (b.privacy !== undefined || !cur.id) {
      c.privacy = ['public', 'unlisted', 'private'].includes(b.privacy) ? b.privacy : 'public';
    }
    if (b.enabled !== undefined) c.enabled = !!b.enabled;
    return c;
  }
  addChannel(b) {
    const st = this._state();
    if (st.channels.length >= 200) throw httpError(400, 'Tối đa 200 kênh');
    const c = { id: hex(4), enabled: true, createdAt: new Date().toISOString(), ...this._checkChannel(b) };
    st.channels.push(c);
    this._save(st);
    return c;
  }
  updateChannel(cid, b) {
    const st = this._state();
    const i = st.channels.findIndex((c) => c.id === cid);
    if (i < 0) throw httpError(404, 'Không tìm thấy kênh');
    st.channels[i] = this._checkChannel(b, st.channels[i]);
    // việc chưa chạy đi theo profile / chế độ hiển thị mới của kênh
    for (const j of st.jobs) {
      if (j.channelId === cid && ['scheduled', 'failed', 'missed'].includes(j.status)) {
        j.profileId = st.channels[i].profileId; j.platform = st.channels[i].platform; j.privacy = st.channels[i].privacy; j.mode = st.channels[i].mode;
      }
    }
    this._save(st);
    return st.channels[i];
  }
  removeChannel(cid) {
    const st = this._state();
    if (!st.channels.some((c) => c.id === cid)) throw httpError(404, 'Không tìm thấy kênh');
    if (st.jobs.some((j) => j.channelId === cid && j.status === 'running')) throw httpError(409, 'Kênh đang có video đang đăng — chờ xong rồi xoá');
    st.channels = st.channels.filter((c) => c.id !== cid);
    st.jobs = st.jobs.filter((j) => j.channelId !== cid || j.status === 'done');
    this._save(st);
  }

  // ---------- quét thư mục ----------
  static fileKey(file, stat) { return `${path.resolve(file).toLowerCase()}|${stat.size}`; }
  scan(cid) {
    const st = this._state();
    const c = st.channels.find((x) => x.id === cid);
    if (!c) throw httpError(404, 'Không tìm thấy kênh');
    let names;
    try { names = fs.readdirSync(c.folder); } catch { throw httpError(400, `Không đọc được thư mục ${c.folder}`); }
    const vids = names.filter((n) => VIDEO_EXT.has(path.extname(n).toLowerCase())).sort((a, b) => a.localeCompare(b, 'vi', { numeric: true })).slice(0, 500);
    const used = new Map(st.jobs.filter((j) => j.channelId === cid && j.status !== 'cancelled').map((j) => [j.fileKey, j]));
    const busy = st.jobs.filter((j) => j.channelId === cid && (['scheduled', 'running', 'failed', 'missed'].includes(j.status) || (j.status === 'done' && Date.parse(j.at) > Date.now())));
    const taken = new Set(busy.map((j) => j.at));
    const slotIter = c.timeMode === 'random' ? this._randomTimes(c, busy.map((j) => Date.parse(j.at))) : this._slots(c, taken);
    const items = [];
    for (const n of vids) {
      const file = path.join(c.folder, n);
      let stat;
      try { stat = fs.statSync(file); } catch { continue; }
      if (!stat.isFile()) continue;
      const base = n.slice(0, -path.extname(n).length);
      const txtFile = [`${base}.txt`, `${base}.TXT`].map((x) => path.join(c.folder, x)).find((x) => fs.existsSync(x));
      let meta = { title: '', at: null, description: '' };
      let warn = '';
      if (txtFile) {
        try { meta = parseDescription(fs.readFileSync(txtFile, 'utf8')); } catch (e) { warn = `File mô tả: ${e.message}`; }
      } else warn = 'Không có file mô tả cùng tên (.txt) — dùng tiêu đề video làm mô tả';
      const key = PostingManager.fileKey(file, stat);
      const prev = used.get(key);
      const item = {
        file, fileName: n, size: stat.size, hasTxt: !!txtFile, title: (meta.title || base).slice(0, 100),
        // không có file mô tả / mô tả trống => dùng tiêu đề video làm mô tả
        description: meta.description || (meta.title || base).slice(0, 100), descFromTitle: !meta.description,
        fixedTime: !!meta.at, warn, existing: prev ? { id: prev.id, status: prev.status, at: prev.at } : null,
      };
      if (!prev) {
        const nat = c.mode === 'native' ? PLATFORMS[c.platform].native : null;
        const fileAt = meta.at && meta.at.getTime() > Date.now() + (nat ? nat.minLead + 10 * 60000 : 0)
          ? new Date(nat ? roundStep(meta.at.getTime(), nat.step) : meta.at.getTime()).toISOString() : null;
        const at = fileAt || slotIter.next().value;
        if (meta.at && !fileAt) item.warn = `Giờ đăng trong file đã qua (hoặc quá sát để hẹn giờ) — xếp vào khung giờ kế tiếp${item.warn ? `; ${item.warn}` : ''}`;
        item.at = at;
        if (!meta.at) taken.add(at);
      }
      if (PLATFORMS[c.platform].needsTitle && !meta.title && !item.existing) item.warn = item.warn || 'Chưa có "Tiêu đề:" trong file mô tả — dùng tên file làm tiêu đề';
      items.push(item);
    }
    return { channel: c, items };
  }
  // Mốc sớm nhất được xếp: hẹn giờ trên nền tảng cần thời gian tải lên + khoảng tối thiểu của nền tảng.
  _startMs(c) {
    const nat = c.mode === 'native' ? PLATFORMS[c.platform].native : null;
    return Date.now() + (nat ? nat.minLead + 20 * 60000 : 10 * 60000);
  }
  // Các mốc giờ trống kế tiếp theo khung giờ cố định của kênh (± lệch ngẫu nhiên nếu có).
  * _slots(c, taken) {
    const start = this._startMs(c);
    const step = c.mode === 'native' ? (PLATFORMS[c.platform].native || {}).step || 1 : 1;
    const jit = c.jitter || 0;
    const day = new Date(start);
    day.setHours(0, 0, 0, 0);
    for (let d = 0; d < 3650; d++) {
      for (const s of c.slots) {
        const [h, m] = s.split(':').map(Number);
        let ms = new Date(day.getFullYear(), day.getMonth(), day.getDate() + d, h, m).getTime();
        if (jit) ms += randInt(-jit, jit) * 60000;
        ms = roundStep(ms, Math.max(step, jit ? 5 : 1));
        const iso = new Date(ms).toISOString();
        if (ms < start || taken.has(iso)) continue;
        taken.add(iso);
        yield iso;
      }
    }
  }
  // Giờ + ngày ngẫu nhiên: mỗi ngày đăng chọn ngẫu nhiên perMin..perMax video, giờ ngẫu nhiên trong khoảng winFrom–winTo
  // (bước 5 phút, cách nhau ít nhất 60 phút nếu đủ chỗ); ngày đăng kế tiếp cách gapMin..gapMax ngày.
  * _randomTimes(c, existing) {
    const start = this._startMs(c);
    const ex = existing.filter((x) => !Number.isNaN(x)).sort((a, b) => a - b);
    const day0 = (ms) => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d; };
    const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
    const last = ex.length ? ex[ex.length - 1] : null;
    // tiếp nối sau video cuối đã có lịch, nếu không thì bắt đầu từ hôm nay
    let day = last && last >= start ? addDays(day0(last), randInt(c.gapMin, c.gapMax)) : day0(start);
    const a = toMin(c.winFrom); const b = toMin(c.winTo);
    const slots = []; for (let m = Math.ceil(a / 5) * 5; m <= b; m += 5) slots.push(m);
    for (let i = 0; i < 3650; i++) {
      const want = randInt(c.perMin, c.perMax);
      const spacing = Math.min(60, Math.floor((b - a) / Math.max(1, want)));
      const mins = [];
      for (let tries = 0; mins.length < want && tries < 300; tries++) {
        const m = slots[crypto.randomInt(slots.length)];
        if (mins.every((x) => Math.abs(x - m) >= spacing)) mins.push(m);
      }
      const out = mins.sort((x, y) => x - y)
        .map((m) => new Date(day.getFullYear(), day.getMonth(), day.getDate(), Math.floor(m / 60), m % 60).getTime())
        .filter((ms) => ms >= start && ex.every((e) => Math.abs(e - ms) >= 30 * 60000));
      for (const ms of out) { ex.push(ms); yield new Date(ms).toISOString(); }
      // hôm nay hết chỗ (đã qua giờ) => thử ngày mai, không tính là một ngày đăng
      day = addDays(day, out.length ? randInt(c.gapMin, c.gapMax) : 1);
    }
  }

  // ---------- lên lịch ----------
  schedule(cid, items) {
    const st = this._state();
    const c = st.channels.find((x) => x.id === cid);
    if (!c) throw httpError(404, 'Không tìm thấy kênh');
    if (!Array.isArray(items) || !items.length) throw httpError(400, 'Chọn ít nhất một video');
    if (items.length > 500) throw httpError(400, 'Tối đa 500 video mỗi lần');
    const keys = new Set(st.jobs.filter((j) => j.channelId === cid && j.status !== 'cancelled').map((j) => j.fileKey));
    const created = [];
    for (const it of items) {
      const file = path.resolve(String(it.file || ''));
      if (path.dirname(file).toLowerCase() !== c.folder.toLowerCase()) throw httpError(400, `Video phải nằm trong thư mục của kênh: ${it.file}`);
      if (!VIDEO_EXT.has(path.extname(file).toLowerCase())) throw httpError(400, `Không phải file video: ${it.file}`);
      let stat;
      try { stat = fs.statSync(file); } catch { throw httpError(400, `Không thấy file ${path.basename(file)}`); }
      const key = PostingManager.fileKey(file, stat);
      if (keys.has(key)) continue; // đã lên lịch / đã đăng
      const nat = c.mode === 'native' ? PLATFORMS[c.platform].native : null;
      let at = new Date(it.at);
      if (Number.isNaN(at.getTime())) throw httpError(400, `Giờ đăng không hợp lệ cho ${path.basename(file)}`);
      if (nat) at = new Date(roundStep(at.getTime(), nat.step));
      const job = {
        id: hex(6), channelId: cid, profileId: c.profileId, platform: c.platform, privacy: c.privacy, mode: c.mode || 'app',
        file, fileName: path.basename(file), fileKey: key, size: stat.size,
        title: String(it.title || path.basename(file, path.extname(file))).trim().slice(0, 100),
        description: String(it.description || '').trim() ? String(it.description).slice(0, PLATFORMS[c.platform].maxDesc) : '',
        at: at.toISOString(), status: 'scheduled', attempts: 0, log: [], error: '', createdAt: new Date().toISOString(),
      };
      if (!job.description) job.description = job.title; // không có mô tả => lấy tiêu đề video
      keys.add(key);
      st.jobs.push(job);
      created.push(job.id);
    }
    this._save(st);
    return { created: created.length };
  }
  _job(st, jid) {
    const j = st.jobs.find((x) => x.id === jid);
    if (!j) throw httpError(404, 'Không tìm thấy video trong lịch');
    return j;
  }
  updateJob(jid, b) {
    const st = this._state();
    const j = this._job(st, jid);
    if (!['scheduled', 'failed', 'missed'].includes(j.status)) throw httpError(409, 'Chỉ sửa được video chưa đăng');
    if (b.at !== undefined) {
      const at = new Date(b.at);
      if (Number.isNaN(at.getTime())) throw httpError(400, 'Giờ đăng không hợp lệ');
      const nat = nativeOf(j);
      j.at = new Date(nat ? roundStep(at.getTime(), nat.step) : at.getTime()).toISOString();
      j.status = 'scheduled';
      j.error = '';
      delete j.runAfter;
    }
    if (b.title !== undefined) j.title = String(b.title).trim().slice(0, 100);
    if (b.description !== undefined) j.description = String(b.description).slice(0, PLATFORMS[j.platform].maxDesc);
    this._save(st);
    return this._jobOut(j, st);
  }
  cancelJob(jid) {
    const st = this._state();
    const j = this._job(st, jid);
    if (j.status === 'running') {
      const r = this.running.get(jid);
      if (r && r.job.clicked) throw httpError(409, 'Đã bấm Đăng — không huỷ được nữa');
      if (r) { r.cancel = true; if (r.page) r.page.close().catch(() => {}); }
    }
    if (j.status !== 'done') { j.status = 'cancelled'; j.doneAt = new Date().toISOString(); }
    this._save(st);
  }
  removeJob(jid) {
    const st = this._state();
    const j = this._job(st, jid);
    if (j.status === 'running') throw httpError(409, 'Video đang đăng — chờ xong hoặc bấm Huỷ');
    st.jobs = st.jobs.filter((x) => x.id !== jid);
    this._save(st);
    fs.rm(this._shotPath(jid), { force: true }, () => {});
  }
  runNow(jid, { dryRun = false } = {}) {
    const st = this._state();
    const j = this._job(st, jid);
    if (j.status === 'running') throw httpError(409, 'Video này đang đăng');
    if (j.status === 'done' && !dryRun) throw httpError(409, 'Video này đã đăng rồi');
    if (j.status === 'cancelled' && !dryRun) throw httpError(409, 'Video đã huỷ — xoá đi rồi quét thư mục lên lịch lại');
    if ([...this.running.values()].some((r) => r.profileId === j.profileId)) throw httpError(409, 'Profile này đang đăng video khác — chờ xong');
    // hẹn giờ trên nền tảng: còn đủ thời gian thì tải lên + hẹn giờ; quá sát giờ thì đăng luôn
    const nat = nativeOf(j);
    let native = false;
    if (nat) {
      const left = Date.parse(j.at) - Date.now();
      if (left > nat.maxAhead && !dryRun) {
        throw httpError(409, `${PLATFORMS[j.platform].label} chỉ cho hẹn trước tối đa ${nat.days} ngày — phần mềm sẽ tự tải lên từ ${new Date(Date.parse(j.at) - nat.maxAhead).toLocaleString('vi-VN')}`);
      }
      native = left >= nat.minLead;
    }
    // chạy thử video còn xa hơn giới hạn hẹn giờ: thử bộ chọn ngày/giờ với một mốc trong giới hạn (2 ngày nữa, cùng giờ)
    let atOverride = null;
    if (dryRun && nat && Date.parse(j.at) - Date.now() > nat.maxAhead) {
      const d = new Date(j.at); const n = new Date(Date.now() + 2 * 86400000);
      n.setHours(d.getHours(), d.getMinutes(), 0, 0);
      atOverride = n.toISOString();
    }
    this._run(j.id, { dryRun, manual: true, native, atOverride });
    return this._jobOut(this._job(this._state(), jid), this._state());
  }
  _shotPath(jid) { return path.join(this.shotDir, `${jid}.jpg`); }
  shot(jid) {
    const f = this._shotPath(jid);
    if (!/^[a-f0-9]{12}$/.test(jid) || !fs.existsSync(f)) throw httpError(404, 'Chưa có ảnh chụp');
    return f;
  }

  // ---------- chạy ----------
  tick() {
    const st = this._state();
    const now = Date.now();
    let changed = false;
    const busyProfiles = new Set([...this.running.values()].map((r) => r.profileId));
    const enabledCh = new Set(st.channels.filter((c) => c.enabled !== false).map((c) => c.id));
    for (const j of st.jobs.filter((x) => x.status === 'scheduled').sort((a, b) => a.at.localeCompare(b.at))) {
      if (!enabledCh.has(j.channelId)) continue;
      const plan = PostingManager.plan(j, now, st.settings.lateMinutes);
      if (plan.missed) {
        j.status = 'missed';
        j.error = `Lỡ giờ đăng (phần mềm không chạy lúc ${new Date(j.at).toLocaleString('vi-VN')}${nativeOf(j) ? ', cũng không kịp tải lên để hẹn giờ trước đó' : ''}) — bấm "Đăng ngay" hoặc đổi giờ`;
        changed = true;
        continue;
      }
      if (!plan.due) continue;
      if (this.running.size >= st.settings.concurrency) break;
      if (busyProfiles.has(j.profileId)) continue;
      busyProfiles.add(j.profileId);
      this._run(j.id, { native: plan.native });
    }
    if (changed) this._save(st);
  }

  // Việc đã tới lúc chạy chưa, và chạy kiểu nào:
  //  - hẹn giờ trên nền tảng: tải lên khi giờ đăng còn ≤ maxAhead và ≥ minLead;
  //    lỡ mất khoảng đó (máy tắt…) thì phần mềm tự đăng lúc tới giờ như cách thường;
  //  - phần mềm tự đăng: chạy khi tới giờ, trễ quá lateMinutes thì "Lỡ giờ".
  static plan(j, now, lateMinutes) {
    const at = Date.parse(j.at);
    if (j.runAfter && now < Date.parse(j.runAfter)) return { due: false };
    const nat = nativeOf(j);
    if (nat) {
      if (at - now > nat.maxAhead) return { due: false };
      if (at - now >= nat.minLead) return { due: true, native: true };
    }
    if (now < at) return { due: false };
    if (now - at > lateMinutes * 60000) return { missed: true };
    return { due: true, native: false };
  }

  _update(jid, fn) {
    const st = this._state();
    const j = st.jobs.find((x) => x.id === jid);
    if (!j) return null;
    fn(j);
    this._save(st);
    return j;
  }
  _log(jid, text) {
    this._update(jid, (j) => {
      j.log.push({ at: new Date().toISOString(), text: String(text).slice(0, /^Chẩn đoán/.test(text) ? 2000 : 500) });
      if (j.log.length > 60) j.log = j.log.slice(-60);
    });
  }

  async _context(profileId) {
    let info = this.launcher.status(profileId);
    let opened = false;
    if (!info) { info = await this.launcher.start(profileId); opened = true; }
    const r = this.launcher.running.get(profileId);
    if (!r) throw new Error('Profile chưa mở được');
    if (info.engine === 'shardx') {
      const { chromium } = require('playwright-core');
      const cdp = await chromium.connectOverCDP(info.wsEndpoint);
      return { context: cdp.contexts()[0], opened, cdp };
    }
    return { context: r.context, opened, cdp: null };
  }

  async _run(jid, { dryRun = false, native = false, atOverride = null }) {
    const st = this._state();
    const j = st.jobs.find((x) => x.id === jid);
    const prevStatus = j.status;
    const ctl = { profileId: j.profileId, job: { ...j, at: atOverride || j.at, clicked: false, native }, cancel: false };
    this.running.set(jid, ctl);
    j.status = 'running';
    j.startedAt = new Date().toISOString();
    j.error = '';
    j.dryRun = !!dryRun;
    if (!dryRun) j.attempts = (j.attempts || 0) + 1;
    const what = native ? `tải lên + hẹn giờ trên ${PLATFORMS[j.platform].label} lúc ${new Date(j.at).toLocaleString('vi-VN')}` : 'đăng';
    j.log = [...(j.log || []).slice(-20), { at: j.startedAt, text: dryRun ? `— Chạy thử ${what} (không bấm nút cuối) —` : `— Bắt đầu ${what} (lần ${j.attempts}) —` }];
    if (!dryRun) delete j.runAfter;
    if (atOverride) j.log.push({ at: j.startedAt, text: `Giờ đăng còn xa hơn giới hạn hẹn giờ — chạy thử với mốc ${new Date(atOverride).toLocaleString('vi-VN')}` });
    this._save(st);
    const log = (t) => this._log(jid, t);
    let page = null;
    let handle = null;
    let result = null;
    let error = null;
    try {
      if (!fs.existsSync(j.file)) throw new Error(`Không còn file ${j.file} (đã xoá hoặc đổi tên?)`);
      log('Mở profile…');
      handle = await this._context(j.profileId);
      if (ctl.cancel) throw new Error('Đã huỷ');
      page = await handle.context.newPage();
      ctl.page = page;
      const settings = this._state().settings;
      result = await PLATFORMS[j.platform].run(page, ctl.job, { log, dryRun, uploadTimeout: settings.uploadMinutes * 60000 });
    } catch (e) {
      error = e;
    }
    if (page && !page.isClosed()) {
      fs.mkdirSync(this.shotDir, { recursive: true });
      await page.screenshot({ path: this._shotPath(jid), type: 'jpeg', quality: 60, timeout: 10000 }).catch(() => {});
      // giữ tab khi lỗi để người dùng xem / làm tiếp bằng tay; xong thì đóng tab
      if (!error) await page.close().catch(() => {});
    }
    if (handle && handle.cdp) await handle.cdp.close().catch(() => {});
    if (handle && handle.opened && !error) {
      const st2 = this._state();
      const more = st2.jobs.some((x) => x.profileId === j.profileId && x.id !== jid && x.status === 'scheduled'
        && PostingManager.plan(x, Date.now() + 10 * 60000, st2.settings.lateMinutes).due);
      if (!more) await this.launcher.stop(j.profileId).catch(() => {});
    }
    this.running.delete(jid);
    const now = new Date().toISOString();
    this._update(jid, (x) => {
      if (error) {
        const msg = String(error.message || error).split('\n')[0].slice(0, 400);
        x.log.push({ at: now, text: `Lỗi: ${msg}` });
        if (dryRun) { x.status = prevStatus === 'running' ? 'scheduled' : prevStatus; x.error = `Chạy thử lỗi: ${msg}`; return; }
        x.status = ctl.cancel ? 'cancelled' : 'failed';
        x.error = ctl.job.clicked ? `${msg} — ĐÃ bấm Đăng, kiểm tra trên nền tảng trước khi đăng lại` : msg;
        // Lỗi trước khi bấm Đăng (mạng, tải lên chậm…): tự thử lại một lần sau 10 phút.
        if (!ctl.cancel && !ctl.job.clicked && x.attempts < 2) {
          // giữ nguyên giờ đăng; chỉ hẹn lần chạy lại
          x.status = 'scheduled';
          x.runAfter = new Date(Date.now() + 10 * 60000).toISOString();
          x.error = `${msg} — sẽ tự thử lại lúc ${new Date(x.runAfter).toLocaleTimeString('vi-VN')}`;
        }
        return;
      }
      if (dryRun) {
        x.status = prevStatus === 'running' ? 'scheduled' : prevStatus;
        x.log.push({ at: now, text: 'Chạy thử xong: mọi bước đều tìm thấy, chưa đăng gì' });
        x.lastDryRun = now;
        return;
      }
      x.status = 'done';
      x.doneAt = now;
      x.native = !!native;
      x.url = (result && result.url) || '';
      x.confirmed = !!(result && result.confirmed);
      const pf = PLATFORMS[x.platform].label;
      x.log.push({ at: now, text: native
        ? (x.confirmed ? `Đã hẹn giờ trên ${pf} ✔ — ${pf} sẽ tự đăng lúc ${new Date(x.at).toLocaleString('vi-VN')}, không cần mở máy` : `Đã bấm Lên lịch nhưng chưa thấy ${pf} xác nhận — kiểm tra mục bài đã lên lịch trên ${pf}`)
        : (x.confirmed ? 'Đã đăng ✔' : 'Đã bấm Đăng nhưng chưa thấy nền tảng xác nhận — kiểm tra lại trên nền tảng') });
    });
  }
}

module.exports = { PostingManager, parseDescription, parseLocal, VIDEO_EXT };
