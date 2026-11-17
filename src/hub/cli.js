#!/usr/bin/env node
'use strict';
// Chạy sync hub:  node src/hub/cli.js --data /var/lib/lapb-hub --host 0.0.0.0 --port 8094
// Token lấy từ biến LAPB_HUB_TOKEN, hoặc tự sinh và lưu ở <data>/hub-token lần đầu chạy.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createHubApp } = require('./server');

function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? def : process.argv[i + 1];
}

const dataDir = path.resolve(arg('data', process.env.LAPB_HUB_DATA || './hub-data'));
const host = arg('host', process.env.LAPB_HUB_HOST || '127.0.0.1');
const port = Number(arg('port', process.env.LAPB_HUB_PORT || 8094));
fs.mkdirSync(dataDir, { recursive: true });

let token = process.env.LAPB_HUB_TOKEN;
const tokenFromEnv = !!token;
if (!token) {
  const f = path.join(dataDir, 'hub-token');
  if (!fs.existsSync(f)) fs.writeFileSync(f, crypto.randomBytes(24).toString('hex'), { mode: 0o600 });
  token = fs.readFileSync(f, 'utf8').trim();
}

const { app } = createHubApp({ dataDir, token });
app.listen(port, host, () => {
  console.log(`LA Profile Browser sync hub: http://${host}:${port}  (dữ liệu: ${dataDir})`);
  console.log(tokenFromEnv ? 'Token: lấy từ biến LAPB_HUB_TOKEN' : `Token: xem ${path.join(dataDir, 'hub-token')}`);
});
