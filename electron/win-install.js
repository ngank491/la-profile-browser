'use strict';
// Cài bản cập nhật trên Windows (bản zip "portable").
// 1) giải nén gói .tar.gz đã kiểm tra chữ ký vào thư mục staging (trong %LOCALAPPDATA%)
// 2) khởi động exe CỦA BẢN MỚI trong staging ở chế độ --lapb-apply-update (xem apply-update.js)
// 3) thoát app; bản mới chờ app thoát, chép đè vào thư mục app rồi mở lại.
// (Bản 0.4.0 dùng script PowerShell — bị chính sách máy công ty / Defender chặn âm thầm, nên đã bỏ.)
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const tar = require('tar');
const { EXE } = require('./apply-update');

// Tắt hỗ trợ asar tạm thời: để fs coi app.asar là file thường khi giải nén / xoá staging.
function withNoAsar(fn) {
  const prev = process.noAsar;
  process.noAsar = true;
  try { return fn(); } finally { process.noAsar = prev; }
}

// Thông tin thư mục app đang chạy: có tự cập nhật được không, và vì sao.
function installInfo(app) {
  const installDir = path.dirname(process.execPath);
  const info = { installDir, ok: false, reason: null };
  if (process.platform !== 'win32') { info.reason = 'Tự cập nhật chỉ hỗ trợ Windows'; return info; }
  if (!app.isPackaged) { info.reason = 'Bản chạy từ mã nguồn không tự cập nhật'; return info; }
  const low = installDir.toLowerCase();
  const tmp = path.resolve(os.tmpdir()).toLowerCase();
  if (low.startsWith(tmp + path.sep) || /\.zip[\\/]/i.test(installDir) || /[\\/]temp\d*_/i.test(installDir)) {
    info.reason = 'Ứng dụng đang chạy thẳng từ trong file zip / thư mục tạm (Temp). Hãy giải nén file zip ra một thư mục riêng (vd D:\\LA Profile Browser) rồi mở app từ thư mục đó — nếu không, mỗi lần mở lại vẫn là bản cũ.';
    info.temp = true;
    return info;
  }
  if (path.basename(process.execPath) !== EXE || !fs.existsSync(path.join(installDir, 'resources', 'app.asar'))) {
    info.reason = `Không nhận ra thư mục cài đặt: ${installDir}`;
    return info;
  }
  try { fs.accessSync(installDir, fs.constants.W_OK); } catch {
    info.reason = `Không có quyền ghi vào ${installDir}. Hãy để app ở thư mục của bạn (vd D:\\LA Profile Browser) thay vì Program Files.`;
    return info;
  }
  info.ok = true;
  return info;
}

function cleanupStaging(workDir) {
  try { withNoAsar(() => fs.rmSync(path.join(workDir, 'staging'), { recursive: true, force: true, maxRetries: 3 })); } catch { /* lần sau */ }
}

// Trả về hàm installer cho Updater. quit(): đóng app gọn gàng (đóng profile, chờ đồng bộ) rồi thoát.
function makeWindowsInstaller({ app, quit, workDir }) {
  const installer = async (file) => {
    const info = installInfo(app);
    if (!info.ok) throw Object.assign(new Error(info.reason), { status: 400 });
    if (!/\.(tar\.gz|tgz)$/i.test(file)) throw Object.assign(new Error('Định dạng gói cập nhật không hỗ trợ'), { status: 400 });
    fs.mkdirSync(workDir, { recursive: true });
    const staging = path.join(workDir, 'staging');
    const log = path.join(workDir, 'update.log');
    fs.appendFileSync(log, `[${new Date().toISOString()}] Bắt đầu cập nhật từ ${app.getVersion()}; thư mục app: ${info.installDir}\n`);
    withNoAsar(() => {
      fs.rmSync(staging, { recursive: true, force: true, maxRetries: 3 });
      fs.mkdirSync(staging, { recursive: true });
      tar.x({ file, cwd: staging, sync: true });
    });
    const newExe = path.join(staging, EXE);
    if (!fs.existsSync(newExe) || !withNoAsar(() => fs.statSync(path.join(staging, 'resources', 'app.asar')).isFile())) {
      throw Object.assign(new Error('Gói cập nhật thiếu file chương trình'), { status: 502 });
    }
    fs.appendFileSync(log, `[${new Date().toISOString()}] Đã giải nén; khởi động bản mới để chép đè\n`);
    const child = spawn(newExe, ['--lapb-apply-update', '--target', info.installDir, '--wait-pid', String(process.pid), '--log', log], {
      detached: true, stdio: 'ignore', cwd: staging,
    });
    // Chờ chắc chắn bản mới đã chạy (Windows có thể chặn exe) rồi mới thoát; lỗi thì app vẫn mở và báo cho người dùng.
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', (e) => {
        fs.appendFileSync(log, `[${new Date().toISOString()}] Không khởi động được bản mới: ${e.message}\n`);
        reject(Object.assign(new Error(`Windows không cho chạy bản mới (${e.code || e.message}). Có thể phần mềm diệt virus / chính sách công ty đang chặn.`), { status: 500 }));
      });
    });
    child.unref();
    setTimeout(() => quit(), 800); // trả lời API trước, rồi mới thoát
  };
  installer.info = () => installInfo(app);
  return installer;
}

module.exports = { makeWindowsInstaller, installInfo, cleanupStaging, withNoAsar };
