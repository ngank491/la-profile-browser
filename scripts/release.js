#!/usr/bin/env node
'use strict';
// Phát hành bản mới lên trang tải (máy chủ cập nhật), chạy trên CT 192.168.1.8:
//   1) tăng "version" trong package.json (vd 0.3.0 -> 0.4.0) và commit
//   2) npm run release -- --notes "Thêm nút cập nhật; sửa lỗi ..."
// Script build bản Windows, ký release.json bằng khoá bí mật Ed25519, chép lên /srv/lapb-download,
// cập nhật trang tải và gắn tag git v<version>. Mọi máy đang chạy app sẽ thấy nút "Có bản mới".
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { verifyManifest, cmpVersion } = require('../src/core/updater');

const ROOT = path.join(__dirname, '..');
const PUBLISH_DIR = process.env.LAPB_PUBLISH_DIR || '/srv/lapb-download';
const KEY = process.env.LAPB_SIGNING_KEY || '/home/claude/.config/lapb-release/update-signing-key.pem';

const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i === -1 ? undefined : (process.argv[i + 1] ?? true); };
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { cwd: ROOT, stdio: 'inherit', ...opts });
const out = (cmd, args) => execFileSync(cmd, args, { cwd: ROOT, encoding: 'utf8' }).trim();
const die = (m) => { console.error(`\n✗ ${m}`); process.exit(1); };

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const version = pkg.version;
const zipName = `LA-Profile-Browser-${version}-win-x64.zip`;   // tải tay từ trang tải
const tgzName = `LA-Profile-Browser-${version}-win-x64.tar.gz`; // gói cho nút cập nhật trong app

// 1) kiểm tra trước
if (!fs.existsSync(KEY)) die(`Không thấy khoá ký ${KEY}`);
const published = path.join(PUBLISH_DIR, 'release.json');
if (fs.existsSync(published)) {
  const cur = JSON.parse(fs.readFileSync(published, 'utf8')).version;
  if (cmpVersion(version, cur) <= 0 && !arg('force')) die(`Phiên bản ${version} không mới hơn bản đang phát hành ${cur}. Tăng "version" trong package.json trước.`);
}
if (out('git', ['status', '--porcelain']) && !arg('allow-dirty')) die('Còn thay đổi chưa commit (git status). Commit trước, hoặc thêm --allow-dirty.');

// 2) build
if (!arg('skip-build')) {
  fs.rmSync(path.join(ROOT, 'dist'), { recursive: true, force: true });
  run('npx', ['electron-builder', '--win', 'zip', '--x64']);
}
const zipPath = path.join(ROOT, 'dist', zipName);
if (!fs.existsSync(zipPath)) die(`Không thấy ${zipPath}`);
const unpacked = path.join(ROOT, 'dist', 'win-unpacked');
if (!fs.existsSync(path.join(unpacked, 'LA Profile Browser.exe'))) die(`Không thấy ${unpacked}`);
const tgzPath = path.join(ROOT, 'dist', tgzName);
require('tar').c({ gzip: { level: 9 }, cwd: unpacked, portable: true, sync: true, file: tgzPath }, fs.readdirSync(unpacked));

// 3) manifest + chữ ký
let notes = typeof arg('notes') === 'string' ? arg('notes') : '';
if (!notes) {
  let prevTag = '';
  try { prevTag = out('git', ['describe', '--tags', '--abbrev=0', '--match', 'v*']); } catch { /* chưa có tag */ }
  const log = out('git', ['log', '--pretty=format:%s', ...(prevTag ? [`${prevTag}..HEAD`] : ['-n', '10'])]);
  notes = log.split('\n').filter(Boolean).map((l) => `• ${l}`).join('\n');
}
const sha512 = crypto.createHash('sha512').update(fs.readFileSync(tgzPath)).digest('base64');
const manifest = {
  version, file: tgzName, size: fs.statSync(tgzPath).size, sha512,
  date: new Date().toISOString(), notes,
};
const raw = `${JSON.stringify(manifest, null, 2)}\n`;
const sig = crypto.sign(null, Buffer.from(raw), crypto.createPrivateKey(fs.readFileSync(KEY))).toString('base64');
if (!verifyManifest(raw, sig)) die('Chữ ký không khớp khoá công khai nhúng trong app (src/core/update-pubkey.js)');

// 4) chép lên trang tải: zip trước, rồi tới release.json + chữ ký (đổi tên cùng lúc)
const stage = fs.mkdtempSync(path.join(require('os').tmpdir(), 'lapb-release-'));
fs.writeFileSync(path.join(stage, 'release.json'), raw);
fs.writeFileSync(path.join(stage, 'release.json.sig'), `${sig}\n`);
const sudo = process.getuid && process.getuid() !== 0 ? ['sudo'] : [];
const sh = (args) => (sudo.length ? run('sudo', args) : run(args[0], args.slice(1)));
sh(['install', '-m', '644', zipPath, path.join(PUBLISH_DIR, zipName)]);
sh(['install', '-m', '644', tgzPath, path.join(PUBLISH_DIR, tgzName)]);
sh(['install', '-m', '644', path.join(stage, 'release.json.sig'), path.join(PUBLISH_DIR, 'release.json.sig.new')]);
sh(['install', '-m', '644', path.join(stage, 'release.json'), path.join(PUBLISH_DIR, 'release.json.new')]);
sh(['mv', '-f', path.join(PUBLISH_DIR, 'release.json.sig.new'), path.join(PUBLISH_DIR, 'release.json.sig')]);
sh(['mv', '-f', path.join(PUBLISH_DIR, 'release.json.new'), path.join(PUBLISH_DIR, 'release.json')]);
fs.rmSync(stage, { recursive: true, force: true });

// trang tải: đổi số phiên bản + tên file; xoá các bản zip cũ
const indexPath = path.join(PUBLISH_DIR, 'index.html');
if (fs.existsSync(indexPath)) {
  const html = fs.readFileSync(indexPath, 'utf8')
    .replace(/LA-Profile-Browser-\d+\.\d+\.\d+-win-x64\.zip/g, zipName)
    .replace(/LA Profile Browser \d+\.\d+\.\d+/g, `LA Profile Browser ${version}`);
  const tmpIndex = path.join(require('os').tmpdir(), `lapb-index-${process.pid}.html`);
  fs.writeFileSync(tmpIndex, html);
  sh(['install', '-m', '644', tmpIndex, indexPath]);
  fs.rmSync(tmpIndex, { force: true });
}
for (const f of fs.readdirSync(PUBLISH_DIR)) {
  if (/^LA-Profile-Browser-.*-win-x64\.(zip|tar\.gz)$/.test(f) && f !== zipName && f !== tgzName) sh(['rm', '-f', path.join(PUBLISH_DIR, f)]);
}

// 5) tag git
try { run('git', ['tag', '-f', `v${version}`]); } catch { console.warn('(không gắn được tag git)'); }
console.log(`\n✓ Đã phát hành ${version} (${(manifest.size / 1048576).toFixed(1)} MB). Các máy sẽ thấy nút "Có bản ${version}".`);
