'use strict';
// Vỏ desktop: chạy lõi (API + giao diện) trong tiến trình chính, mở cửa sổ quản lý.
const { app, BrowserWindow, shell, dialog, Menu } = require('electron');
const { createApp, listen, DEFAULT_PORT } = require('../src/server');

let core = null;
let httpServer = null;
let win = null;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
  });

  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    try {
      core = await createApp({ dataDir: app.getPath('userData') });
      httpServer = await listen(core.app, { host: '127.0.0.1', port: DEFAULT_PORT });
    } catch (e) {
      dialog.showErrorBox('Không khởi động được', String(e && e.stack || e));
      app.quit();
      return;
    }
    const port = httpServer.address().port;

    win = new BrowserWindow({
      width: 1280,
      height: 820,
      minWidth: 900,
      minHeight: 560,
      title: 'LA Profile Browser',
      autoHideMenuBar: true,
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    // Link ngoài mở bằng trình duyệt mặc định, không mở trong cửa sổ quản lý.
    win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
    win.webContents.on('will-navigate', (e, url) => {
      if (!url.startsWith(`http://127.0.0.1:${port}/`)) { e.preventDefault(); shell.openExternal(url); }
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

  let quitting = false;
  app.on('before-quit', async (e) => {
    if (quitting || !core) return;
    const running = core.launcher.listRunning().length;
    e.preventDefault();
    quitting = true;
    if (running) {
      // Đóng gọn các profile để Chrome kịp ghi cookie/phiên đăng nhập xuống đĩa.
      await core.launcher.stopAll().catch(() => {});
    }
    // Chờ tải dữ liệu profile lên sync hub xong rồi mới thoát (mất mạng thì tối đa 10 phút).
    await core.sync.drain().catch(() => {});
    core.sync.stop();
    if (httpServer) httpServer.close();
    app.quit();
  });

  app.on('window-all-closed', () => app.quit());
}
