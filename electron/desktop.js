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
let quitting = false;

const isWeb = (url) => /^(https?:\/\/|mailto:|tel:)/i.test(url); // mở bằng trình duyệt / ứng dụng mặc định

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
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
      // Hộp chọn thư mục video cho tab "Đăng video theo lịch"
      const pickFolder = async () => {
        const r = await dialog.showOpenDialog(win || undefined, { title: 'Chọn thư mục video', properties: ['openDirectory'] });
        return r.canceled || !r.filePaths.length ? null : r.filePaths[0];
      };
      core = await createApp({ dataDir, version: app.getVersion(), installer, pickFolder });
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
    core.posting.stop();
    core.updater.stop();
    if (httpServer) httpServer.close();
    app.exit(0);
  });

  app.on('window-all-closed', () => { if (!quitting) app.quit(); });
}
