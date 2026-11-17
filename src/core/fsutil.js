'use strict';
// Tiện ích file dùng chung: rename có thử lại (Windows: antivirus/indexer hay giữ file vừa tạo),
// thùng rác cho thư mục profile (xoá mềm, dọn sau N ngày).
const fs = require('fs');
const path = require('path');

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function renameRetry(from, to, tries = 12) {
  for (let i = 0; ; i++) {
    try { fs.renameSync(from, to); return; } catch (e) {
      if (i >= tries || !['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'].includes(e.code)) throw e;
      sleepSync(Math.min(1000, 50 * 2 ** i));
    }
  }
}

function trashDir(dataDir) { return path.join(dataDir, 'trash'); }

// Chuyển thư mục vào thùng rác thay vì xoá ngay. Không ném lỗi (cố gắng hết mức).
function moveToTrash(dataDir, dir) {
  if (!fs.existsSync(dir)) return null;
  const dest = path.join(trashDir(dataDir), `${path.basename(dir)}-${Date.now()}`);
  try {
    fs.mkdirSync(trashDir(dataDir), { recursive: true });
    renameRetry(dir, dest);
    return dest;
  } catch {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* bỏ qua */ }
    return null;
  }
}

function purgeTrash(dataDir, days = 7) {
  const d = trashDir(dataDir);
  if (!fs.existsSync(d)) return;
  const cutoff = Date.now() - days * 86400 * 1000;
  for (const name of fs.readdirSync(d)) {
    const ts = Number(name.split('-').pop());
    if (Number.isFinite(ts) && ts < cutoff) {
      try { fs.rmSync(path.join(d, name), { recursive: true, force: true, maxRetries: 5 }); } catch { /* lần sau */ }
    }
  }
}

function cleanDir(dir) {
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) {
    try { fs.rmSync(path.join(dir, name), { recursive: true, force: true, maxRetries: 3 }); } catch { /* bỏ qua */ }
  }
}

module.exports = { renameRetry, moveToTrash, purgeTrash, cleanDir };
