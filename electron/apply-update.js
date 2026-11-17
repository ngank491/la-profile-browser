'use strict';
// Bước "áp dụng cập nhật": chạy bên trong BẢN MỚI (đã giải nén ra thư mục staging), khởi động bằng
//   "LA Profile Browser.exe" --lapb-apply-update --target <thư mục app> --wait-pid <pid bản cũ> --log <file log>
// Chờ bản cũ thoát hẳn => chép toàn bộ staging đè vào thư mục app (thử lại khi file còn bị giữ)
// => mở lại app từ thư mục app. Không dùng PowerShell/script ngoài (máy công ty hay chặn).
//
// Chỉ dùng module lõi của Node: file này được require TRƯỚC khi tắt hỗ trợ asar (process.noAsar),
// để có thể chép nguyên file app.asar như file thường.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const EXE = 'LA Profile Browser.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv) {
  const get = (name) => { const i = argv.indexOf(`--${name}`); return i === -1 ? null : argv[i + 1]; };
  return { target: get('target'), waitPid: Number(get('wait-pid')) || 0, log: get('log') };
}

function isAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    if (ent.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

// Trả về true nếu chép xong. Ném lỗi (đã ghi log) nếu không được.
async function applyUpdate({ source, target, waitPid, log, exe = EXE, waitMs = 120000, retries = 20, retryDelayMs = 1500 }) {
  const L = (m) => { try { fs.appendFileSync(log, `[${new Date().toISOString()}] ${m}\n`); } catch { /* bỏ qua */ } };
  L(`Áp dụng cập nhật: ${source} -> ${target}; chờ bản cũ (PID ${waitPid}) thoát`);
  // An toàn: chỉ ghi vào đúng thư mục app, và chỉ chép từ gói đầy đủ
  if (!target || !fs.existsSync(path.join(target, exe)) || !fs.existsSync(path.join(target, 'resources', 'app.asar'))) {
    throw new Error(`Thư mục đích không phải thư mục app: ${target}`);
  }
  if (!fs.existsSync(path.join(source, exe)) || !fs.existsSync(path.join(source, 'resources', 'app.asar'))) {
    throw new Error(`Gói cập nhật thiếu file: ${source}`);
  }
  const end = Date.now() + waitMs;
  while (isAlive(waitPid) && Date.now() < end) await sleep(250);
  if (isAlive(waitPid)) L('Bản cũ vẫn chưa thoát sau thời gian chờ — vẫn thử chép');
  await sleep(1000); // để Windows nhả file của các tiến trình con (GPU, renderer)

  let lastErr = null;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      copyDir(source, target);
      lastErr = null;
      break;
    } catch (e) {
      lastErr = e;
      L(`Lần ${attempt}: chưa chép được (${e.code || ''} ${e.message})`);
      await sleep(retryDelayMs);
    }
  }
  if (lastErr) throw lastErr;
  L('Đã chép xong bản mới');
  return true;
}

// Điểm vào khi exe được gọi với --lapb-apply-update. app: Electron app (đã sẵn sàng).
async function runApplyMode({ app, dialog, argv = process.argv }) {
  const { target, waitPid, log } = parseArgs(argv);
  const source = path.dirname(process.execPath); // thư mục staging (bản mới đang chạy từ đây)
  let ok = false;
  try {
    ok = await applyUpdate({ source, target, waitPid, log });
  } catch (e) {
    try { fs.appendFileSync(log, `[${new Date().toISOString()}] LỖI: ${e.message}\n`); } catch { /* bỏ qua */ }
    try {
      dialog.showErrorBox('Cập nhật chưa thành công',
        `Không chép được bản mới vào thư mục ứng dụng:\n${e.message}\n\nỨng dụng sẽ mở lại bản cũ. Chi tiết: ${log}`);
    } catch { /* bỏ qua */ }
  }
  const exePath = target ? path.join(target, EXE) : null;
  if (exePath && fs.existsSync(exePath)) {
    const child = spawn(exePath, [], { detached: true, stdio: 'ignore', cwd: target });
    child.on('error', (e) => { try { fs.appendFileSync(log, `[${new Date().toISOString()}] Không mở lại được app: ${e.message}\n`); } catch { /* bỏ qua */ } });
    child.unref();
  }
  setTimeout(() => app.exit(ok ? 0 : 1), 500);
}

module.exports = { applyUpdate, runApplyMode, parseArgs, copyDir, isAlive, EXE };
