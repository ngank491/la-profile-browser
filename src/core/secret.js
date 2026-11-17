'use strict';
// Mã hoá AES-256-GCM cho dữ liệu nhạy cảm (mật khẩu proxy). Khoá nằm trong
// <dataDir>/secret.key — tách khỏi file DB để DB/bản sync bị lộ không lộ mật khẩu.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function loadKey(dataDir) {
  const file = path.join(dataDir, 'secret.key');
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, crypto.randomBytes(32).toString('base64'), { mode: 0o600 });
  }
  const key = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'base64');
  if (key.length !== 32) throw new Error(`secret.key không hợp lệ: ${file}`);
  return key;
}

function encrypt(key, text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return 'v1:' + Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}

function decrypt(key, blob) {
  if (!blob.startsWith('v1:')) throw new Error('Định dạng mã hoá không hỗ trợ');
  const buf = Buffer.from(blob.slice(3), 'base64');
  if (buf.length < 12 + 16) throw new Error('Dữ liệu mã hoá bị cắt cụt');
  // authTagLength cố định 16 byte: không chấp nhận tag bị cắt ngắn (dễ giả mạo hơn)
  const d = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12), { authTagLength: 16 });
  d.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8');
}

module.exports = { loadKey, encrypt, decrypt };
