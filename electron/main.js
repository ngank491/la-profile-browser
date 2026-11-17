'use strict';
// Điểm vào Electron.
//  - Bình thường: mở ứng dụng (desktop.js).
//  - "--lapb-apply-update": exe của BẢN MỚI (đã giải nén vào thư mục staging) được bản cũ gọi để
//    chép đè chính nó vào thư mục app rồi mở lại app (apply-update.js). Không mở cửa sổ nào.
const os = require('os');
const path = require('path');
const { app, dialog } = require('electron');

if (process.argv.includes('--lapb-apply-update')) {
  const { runApplyMode } = require('./apply-update'); // chỉ dùng module lõi => nạp trước khi tắt asar
  process.noAsar = true; // để chép nguyên file app.asar như file thường
  app.setPath('userData', path.join(os.tmpdir(), 'lapb-apply-update')); // không đụng dữ liệu của app chính
  app.whenReady().then(() => runApplyMode({ app, dialog }));
} else {
  require('./desktop');
}
