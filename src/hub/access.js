'use strict';
// Quyền vào hub: token riêng cho từng máy (tạo / thu hồi trên trang quản trị) + token gốc (file hub-token),
// và danh sách các máy đã kết nối. Hub chỉ lưu mã băm SHA-256 của token, không lưu token dạng rõ.
const crypto = require('crypto');

const ONLINE_MS = 150 * 1000; // máy đang bật đồng bộ gọi hub mỗi phút
const TOKEN_ID_RE = /^[a-f0-9]{12}$/;
const DEVICE_ID_RE = /^[a-z0-9_-]{1,64}$/i;
const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const clean = (s, max = 80) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
const decodeHeader = (v) => { try { return decodeURIComponent(String(v || '')); } catch { return String(v || ''); } };

class HubAccess {
  constructor(st, legacyToken) {
    this.st = st;
    this.legacy = legacyToken ? Buffer.from(legacyToken) : null;
    const s = st.s;
    s.tokens = s.tokens || {};
    s.devices = s.devices || {};
    this.byHash = new Map(Object.values(s.tokens).map((t) => [t.hash, t.id]));
    this.legacyUse = { lastUsedAt: s.legacyLastUsedAt || null, lastIp: null };
    this.dirty = false;
    this.timer = setInterval(() => this.flush(), 60 * 1000);
    this.timer.unref();
  }

  flush() { if (this.dirty) { this.dirty = false; this.st.save(); } }

  // Trả về id token ('legacy' cho token gốc) hoặc null.
  authenticate(given) {
    if (!given) return null;
    const id = this.byHash.get(sha256(given));
    if (id) {
      const t = this.st.s.tokens[id];
      return t && !t.revokedAt ? id : null;
    }
    if (this.legacy && !this.st.s.legacyRevokedAt) {
      const g = Buffer.from(given);
      if (g.length === this.legacy.length && crypto.timingSafeEqual(g, this.legacy)) return 'legacy';
    }
    return null;
  }

  // Ghi nhận lần dùng token + thông tin máy (header x-lapb-device-*; máy LA cũ chỉ có deviceId trong lệnh khoá).
  seen(tokenId, req, fallback = null) {
    const now = new Date().toISOString();
    const ip = clean(req.ip || req.socket?.remoteAddress || '', 64).replace(/^::ffff:/, '');
    if (tokenId === 'legacy') {
      this.legacyUse = { lastUsedAt: now, lastIp: ip };
      this.st.s.legacyLastUsedAt = now;
    } else if (this.st.s.tokens[tokenId]) {
      Object.assign(this.st.s.tokens[tokenId], { lastUsedAt: now, lastIp: ip });
    }
    this.dirty = true;
    const id = clean(req.get('x-lapb-device-id') || fallback?.id || '', 64);
    if (!DEVICE_ID_RE.test(id)) return;
    const name = clean(decodeHeader(req.get('x-lapb-device-name')) || fallback?.name || '');
    const version = clean(req.get('x-lapb-version') || '', 20);
    const platform = clean(req.get('x-lapb-platform') || '', 20);
    const devs = this.st.s.devices;
    const d = devs[id];
    if (!d) {
      devs[id] = { id, name: name || id, version, platform, ip, tokenId, firstSeen: now, lastSeen: now };
      this.st.save();
      return;
    }
    const changed = (name && name !== d.name) || (version && version !== d.version) || ip !== d.ip || tokenId !== d.tokenId;
    Object.assign(d, { lastSeen: now, ip, tokenId, ...(name ? { name } : {}), ...(version ? { version } : {}), ...(platform ? { platform } : {}) });
    if (changed) { this.dirty = false; this.st.save(); }
  }

  createToken(label) {
    const token = crypto.randomBytes(24).toString('hex');
    let id;
    do { id = crypto.randomBytes(6).toString('hex'); } while (this.st.s.tokens[id]);
    const t = { id, label: clean(label) || 'Token mới', hash: sha256(token), createdAt: new Date().toISOString(), lastUsedAt: null, lastIp: null, revokedAt: null };
    this.st.s.tokens[id] = t;
    this.byHash.set(t.hash, id);
    this.st.save();
    return { token, ...this.publicToken(t) };
  }

  revokeToken(id) {
    if (id === 'legacy') { this.st.s.legacyRevokedAt = this.st.s.legacyRevokedAt || new Date().toISOString(); this.st.save(); return true; }
    const t = TOKEN_ID_RE.test(id) && this.st.s.tokens[id];
    if (!t) return false;
    t.revokedAt = t.revokedAt || new Date().toISOString();
    this.st.save();
    return true;
  }

  renameToken(id, label) {
    const t = TOKEN_ID_RE.test(id) && this.st.s.tokens[id];
    if (!t) return false;
    t.label = clean(label) || t.label;
    this.st.save();
    return true;
  }

  // Xoá hẳn token đã thu hồi khỏi danh sách.
  deleteToken(id) {
    const t = TOKEN_ID_RE.test(id) && this.st.s.tokens[id];
    if (!t || !t.revokedAt) return false;
    this.byHash.delete(t.hash);
    delete this.st.s.tokens[id];
    this.st.save();
    return true;
  }

  forgetDevice(id) {
    if (!this.st.s.devices[id]) return false;
    delete this.st.s.devices[id];
    this.st.save();
    return true;
  }

  publicToken(t) {
    const users = Object.values(this.st.s.devices).filter((d) => d.tokenId === t.id).map((d) => d.name);
    const { hash, ...rest } = t; // eslint-disable-line no-unused-vars
    return { ...rest, devices: users };
  }

  tokens() {
    const list = Object.values(this.st.s.tokens).map((t) => this.publicToken(t)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    if (this.legacy) {
      list.push({
        id: 'legacy', label: 'Token gốc (file hub-token)', legacy: true, createdAt: null,
        lastUsedAt: this.legacyUse.lastUsedAt, lastIp: this.legacyUse.lastIp, revokedAt: this.st.s.legacyRevokedAt || null,
        devices: Object.values(this.st.s.devices).filter((d) => d.tokenId === 'legacy').map((d) => d.name),
      });
    }
    return list;
  }

  devices() {
    const now = Date.now();
    const locks = this.st.publicLocks();
    return Object.values(this.st.s.devices).map((d) => {
      const t = d.tokenId === 'legacy' ? { label: 'Token gốc', revokedAt: this.st.s.legacyRevokedAt } : this.st.s.tokens[d.tokenId];
      return {
        ...d,
        online: now - Date.parse(d.lastSeen) < ONLINE_MS,
        tokenLabel: t ? t.label : '(token đã xoá)',
        tokenRevoked: !t || !!t.revokedAt,
        openProfiles: Object.values(locks).filter((l) => l.deviceId === d.id).length,
      };
    }).sort((a, b) => b.lastSeen.localeCompare(a.lastSeen));
  }
}

module.exports = { HubAccess, ONLINE_MS, sha256 };
