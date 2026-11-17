'use strict';
// Cài bản cập nhật trên Windows (bản zip "portable"): app không tự ghi đè được file đang chạy,
// nên sinh một script PowerShell chạy tách rời: chờ app thoát => giải nén => chép đè vào thư mục app
// => mở lại app. Lỗi thì hiện hộp thoại + ghi log và vẫn mở lại bản cũ.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const EXE = 'LA Profile Browser.exe';

// Chuỗi PowerShell trong nháy đơn: chỉ cần nhân đôi dấu nháy đơn.
const psq = (s) => `'${String(s).replace(/'/g, "''")}'`;

function buildScript({ pid, zip, installDir, workDir, log, version }) {
  const exe = path.win32.join(installDir, EXE); // luôn là đường dẫn Windows (kể cả khi test trên Linux)
  const tmp = path.win32.join(workDir, `x-${version}`);
  return `$ErrorActionPreference = 'Stop'
$log = ${psq(log)}
function Log($m) { Add-Content -LiteralPath $log -Encoding UTF8 -Value ("[{0}] {1}" -f (Get-Date -Format s), $m) }
try {
  Log 'Bắt đầu cập nhật lên ${version}; chờ app (PID ${pid}) thoát'
  try { Wait-Process -Id ${pid} -Timeout 900 -ErrorAction SilentlyContinue } catch {}
  Start-Sleep -Seconds 2
  $tmp = ${psq(tmp)}
  if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Recurse -Force }
  New-Item -ItemType Directory -Path $tmp | Out-Null
  Log 'Giải nén'
  $tarOk = $false
  try { & tar.exe -xf ${psq(zip)} -C $tmp; $tarOk = ($LASTEXITCODE -eq 0) } catch {}
  if (-not $tarOk) { Expand-Archive -LiteralPath ${psq(zip)} -DestinationPath $tmp -Force }
  if (-not (Test-Path -LiteralPath (Join-Path $tmp ${psq(EXE)}))) { throw 'Gói cập nhật thiếu file chương trình' }
  Log 'Chép đè vào ${installDir.replace(/'/g, "''")}'
  & robocopy.exe $tmp ${psq(installDir)} /E /R:15 /W:2 /NFL /NDL /NJH /NJS /NP | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "robocopy lỗi (mã $LASTEXITCODE) — có thể thư mục app đang bị chương trình khác giữ" }
  Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath ${psq(zip)} -Force -ErrorAction SilentlyContinue
  Log 'Xong, mở lại app'
  Start-Process -FilePath ${psq(exe)}
} catch {
  Log ("LỖI: " + $_)
  try {
    Add-Type -AssemblyName PresentationFramework
    [System.Windows.MessageBox]::Show("Cập nhật LA Profile Browser không thành công:\`n$_\`n\`nỨng dụng sẽ mở lại bản cũ. Log: $log", 'LA Profile Browser') | Out-Null
  } catch {}
  Start-Process -FilePath ${psq(exe)}
}
`;
}

// Trả về hàm installer cho Updater. quit(): đóng app gọn gàng (đóng profile, chờ đồng bộ) rồi thoát.
function makeWindowsInstaller({ app, quit, workDir }) {
  return async (zipPath, manifest = {}) => {
    if (process.platform !== 'win32') throw Object.assign(new Error('Tự cập nhật chỉ hỗ trợ Windows'), { status: 400 });
    if (!app.isPackaged) throw Object.assign(new Error('Bản chạy từ mã nguồn không tự cập nhật'), { status: 400 });
    const installDir = path.dirname(process.execPath);
    // Chỉ ghi vào đúng thư mục app (có file chương trình + resources\app.asar) — không bao giờ ghi lung tung.
    if (path.basename(process.execPath) !== EXE || !fs.existsSync(path.join(installDir, 'resources', 'app.asar'))) {
      throw Object.assign(new Error(`Không nhận ra thư mục cài đặt: ${installDir}`), { status: 400 });
    }
    try { fs.accessSync(installDir, fs.constants.W_OK); } catch {
      throw Object.assign(new Error(`Không có quyền ghi vào ${installDir}. Hãy để app ở thư mục của bạn (vd D:\\LA Profile Browser) thay vì Program Files.`), { status: 400 });
    }
    fs.mkdirSync(workDir, { recursive: true });
    const version = String(manifest.version || 'moi').replace(/[^0-9A-Za-z.-]/g, '_');
    const script = path.join(workDir, 'apply-update.ps1');
    // UTF-8 có BOM để Windows PowerShell 5 đọc đúng tiếng Việt
    fs.writeFileSync(script, '\ufeff' + buildScript({
      pid: process.pid, zip: zipPath, installDir, workDir, log: path.join(workDir, 'update.log'), version,
    }), 'utf8');
    const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', script], {
      detached: true, stdio: 'ignore', windowsHide: true,
    });
    child.unref();
    // trả lời API trước, rồi mới thoát
    setTimeout(() => quit(), 800);
  };
}

module.exports = { makeWindowsInstaller, buildScript };
