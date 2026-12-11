'use strict';
// Vỏ desktop (chế độ bình thường): chạy lõi (API + giao diện) trong tiến trình chính, mở cửa sổ quản lý.
const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, shell, dialog, Menu } = require('electron');
const { createApp, listen, DEFAULT_PORT } = require('../src/server');
const { makeWindowsInstaller, cleanupStaging } = require('./win-install');

// Dữ liệu profile (hàng chục GB) để ở %LOCALAPPDATA% như Chrome, KHÔNG để ở Roaming
// (Roaming bị đồng bộ theo tài khoản domain / OneDrive => đăng nhập Windows rất chậm).
if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
  const roaming = app.getPath('userData');
  const local = path.join(process.env.LOCALAPPDATA, app.getName());
  try {
    // bản 0.1/0.2 lưu ở Roaming => chuyển sang một lần
    if (!fs.existsSync(path.join(local, 'lapb.sqlite')) && fs.existsSync(path.join(roaming, 'lapb.sqlite'))) {
      fs.mkdirSync(path.dirname(local), { recursive: true });
      try {
        if (fs.existsSync(local)) fs.rmSync(local, { recursive: true, force: true });
        fs.renameSync(roaming, local);
      } catch {
        fs.cpSync(roaming, local, { recursive: true });
      }
    }
  } catch (e) {
    console.error('Không chuyển được dữ liệu sang LocalAppData:', e.message);
  }
  app.setPath('userData', local);
}

let core = null;
let httpServer = null;
let win = null;
let busyWin = null;
let quitting = false;

const isWeb = (url) => /^(https?:\/\/|mailto:|tel:)/i.test(url); // mở bằng trình duyệt / ứng dụng mặc định

function showBusyWindow() {
  if (busyWin) { busyWin.show(); busyWin.focus(); return; }
  busyWin = new BrowserWindow({
    width: 460, height: 170, resizable: false, minimizable: true, maximizable: false, closable: false,
    title: 'LA Profile Browser', autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  const html = `<!doctype html><meta charset="utf-8"><body style="font:15px Segoe UI,sans-serif;padding:22px;margin:0;background:#f6f7f9;color:#1d2330">
    <b>Đang đồng bộ dữ liệu profile lên hub…</b><p style="color:#667085">Ứng dụng sẽ tự thoát khi xong. Đừng tắt máy lúc này.</p></body>`;
  busyWin.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) { if (win.isMinimized()) win.restore(); win.focus(); return; }
    if (quitting) showBusyWindow(); // đang đồng bộ trước khi thoát: cho người dùng biết app chưa treo
  });

  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    try {
      const dataDir = app.getPath('userData');
      cleanupStaging(path.join(dataDir, 'update')); // bản cập nhật đã áp dụng xong => dọn thư mục giải nén
      const installer = process.platform === 'win32' && app.isPackaged
        ? makeWindowsInstaller({ app, quit: () => app.quit(), workDir: path.join(dataDir, 'update') })
        : null;
      // lõi ShardX: màn hình thật của máy (thay cho cách SDK gốc gọi PowerShell)
      try {
        const { screen } = require('electron');
        const { width, height } = screen.getPrimaryDisplay().size;
        require('../src/vendor/shardx-sdk/host').setHostScreenSize(width, height);
      } catch { /* không có màn hình: để lõi dùng màn hình của mẫu */ }
      core = await createApp({ dataDir, version: app.getVersion(), installer });
      httpServer = await listen(core.app, { host: '127.0.0.1', port: DEFAULT_PORT });
    } catch (e) {
      dialog.showErrorBox('Không khởi động được', String((e && e.stack) || e));
      app.exit(1);
      return;
    }
    const port = httpServer.address().port;

    win = new BrowserWindow({
      width: 1280,
      height: 820,
      minWidth: 900,
      minHeight: 560,
      title: `LA Profile Browser ${app.getVersion()}`,
      autoHideMenuBar: true,
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    // Link ngoài mở bằng trình duyệt mặc định (chỉ http/https), không mở trong cửa sổ quản lý.
    win.webContents.setWindowOpenHandler(({ url }) => { if (isWeb(url)) shell.openExternal(url); return { action: 'deny' }; });
    win.webContents.on('will-navigate', (e, url) => {
      if (!url.startsWith(`http://127.0.0.1:${port}/`)) { e.preventDefault(); if (isWeb(url)) shell.openExternal(url); }
    });
    win.loadURL(`http://127.0.0.1:${port}/#token=${core.token}`);
    win.on('close', (e) => {
      const n = core.launcher.listRunning().length;
      if (!n || quitting) return;
      const choice = dialog.showMessageBoxSync(win, {
        type: 'question', buttons: ['Đóng tất cả và thoát', 'Huỷ'], defaultId: 1, cancelId: 1,
        message: `Đang có ${n} profile mở. Thoát ứng dụng sẽ đóng toàn bộ các profile này.`,
      });
      if (choice !== 0) e.preventDefault();
    });
    win.on('closed', () => { win = null; });
  });

  app.on('before-quit', async (e) => {
    if (quitting || !core) return;
    e.preventDefault();
    quitting = true;
    // Đóng gọn các profile (kể cả đang mở dở) để Chrome kịp ghi cookie/phiên đăng nhập xuống đĩa.
    await core.launcher.stopAll().catch(() => {});
    // Chờ tải dữ liệu profile lên sync hub xong rồi mới thoát (mất mạng thì tối đa 10 phút).
    if (core.sync.hasPendingWork()) {
      showBusyWindow();
      await core.sync.drain().catch(() => {});
    }
    core.sync.stop();
    core.updater.stop();
    if (httpServer) httpServer.close();
    if (busyWin) busyWin.destroy();
    app.exit(0);
  });

  app.on('window-all-closed', () => { if (!quitting) app.quit(); });
}
