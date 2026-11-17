#!/usr/bin/env node
'use strict';
// Chạy không cần Electron (chế độ server / phát triển):
//   node src/cli.js [--data ./data] [--host 127.0.0.1] [--port 47800] [--headless]
// Trên server Linux không màn hình: chạy trong Xvfb (xvfb-run) hoặc dùng --headless.
const path = require('path');
const { createApp, listen, DEFAULT_PORT } = require('./server');

function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return def;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
}

(async () => {
  const dataDir = path.resolve(arg('data', process.env.LAPB_DATA || path.join(__dirname, '..', 'data')));
  const host = arg('host', process.env.LAPB_HOST || '127.0.0.1');
  const port = Number(arg('port', process.env.LAPB_PORT || DEFAULT_PORT));
  const headless = !!arg('headless', process.env.LAPB_HEADLESS === '1');

  const { app, launcher, sync, updater, token } = await createApp({ dataDir, headless });
  const srv = await listen(app, { host, port });
  const addr = srv.address();
  console.log(`LA Profile Browser đang chạy: http://${host}:${addr.port}/#token=${token}`);
  console.log(`Dữ liệu: ${dataDir}`);
  if (host !== '127.0.0.1' && host !== 'localhost') {
    console.warn('CẢNH BÁO: đang mở API ra ngoài máy. Chỉ làm vậy sau tường lửa / reverse proxy có xác thực.');
  }

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    console.log('Đang đóng các profile...');
    await launcher.stopAll();
    console.log('Đang đồng bộ lên hub (nếu có)...');
    await sync.drain();
    updater.stop();
    srv.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
