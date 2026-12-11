#!/usr/bin/env node
'use strict';
// Ký bản phát hành cho GitHub Releases (chạy trong GitHub Actions, sau khi electron-builder đã build xong):
//   LAPB_SIGNING_KEY=<PEM khoá bí mật Ed25519> node scripts/release-github.js
// Tạo trong dist/: gói .tar.gz cho nút cập nhật, release.json + release.json.sig (chữ ký), release-notes.md.
// release.json có "url" trỏ cố định tới file của đúng Release v<version> (không phụ thuộc "latest").
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { verifyManifest } = require('../src/core/updater');

const ROOT = path.join(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const die = (m) => { console.error(`\n✗ ${m}`); process.exit(1); };
const git = (args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();

const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const repo = process.env.GITHUB_REPOSITORY || 'ngank491/la-profile-browser';
const keyPem = process.env.LAPB_SIGNING_KEY;
if (!keyPem || !keyPem.includes('PRIVATE KEY')) die('Thiếu khoá ký: đặt secret LAPB_SIGNING_KEY (PEM Ed25519) cho repo');

const zipName = `LA-Profile-Browser-${version}-win-x64.zip`;
const tgzName = `LA-Profile-Browser-${version}-win-x64.tar.gz`;
const unpacked = path.join(DIST, 'win-unpacked');
if (!fs.existsSync(path.join(DIST, zipName))) die(`Không thấy dist/${zipName} (chạy electron-builder trước)`);
if (!fs.existsSync(path.join(unpacked, 'LA Profile Browser.exe'))) die('Không thấy dist/win-unpacked');
const tgzPath = path.join(DIST, tgzName);
require('tar').c({ gzip: { level: 9 }, cwd: unpacked, portable: true, sync: true, file: tgzPath }, fs.readdirSync(unpacked));

// Ghi chú: các commit từ tag trước tới nay (bỏ commit chỉ đổi phiên bản), hoặc từ file docs/release-notes/<version>.md nếu có.
let notes = '';
const notesFile = path.join(ROOT, 'docs', 'release-notes', `${version}.md`);
if (fs.existsSync(notesFile)) notes = fs.readFileSync(notesFile, 'utf8').trim();
if (!notes) {
  let prev = '';
  try { prev = git(['describe', '--tags', '--abbrev=0', '--match', 'v*', 'HEAD^']); } catch { /* chưa có tag */ }
  const log = git(['log', '--no-merges', '--pretty=format:%s', ...(prev ? [`${prev}..HEAD`] : ['-n', '15'])]);
  notes = log.split('\n').filter((l) => l && !/^(bump|chore: ?release)/i.test(l)).map((l) => `• ${l}`).join('\n');
}

const body = fs.readFileSync(tgzPath);
const manifest = {
  version, file: tgzName, size: body.length,
  sha512: crypto.createHash('sha512').update(body).digest('base64'),
  url: `https://github.com/${repo}/releases/download/v${version}/${tgzName}`,
  date: new Date().toISOString(), notes,
};
const raw = `${JSON.stringify(manifest, null, 2)}\n`;
let sig;
try { sig = crypto.sign(null, Buffer.from(raw), crypto.createPrivateKey(keyPem)).toString('base64'); } catch (e) { die(`Khoá ký hỏng: ${e.message}`); }
if (!verifyManifest(raw, sig)) die('Chữ ký không khớp khoá công khai nhúng trong app (src/core/update-pubkey.js) — sai khoá trong secret?');

fs.writeFileSync(path.join(DIST, 'release.json'), raw);
fs.writeFileSync(path.join(DIST, 'release.json.sig'), `${sig}\n`);
fs.writeFileSync(path.join(DIST, 'release-notes.md'), `${notes || `LA Profile Browser ${version}`}\n\n---\nCài mới: tải **${zipName}**, giải nén rồi chạy *LA Profile Browser.exe*. Máy đã cài: bấm nút cập nhật trong app.\n`);
console.log(`✓ Đã ký ${version}: ${tgzName} (${(body.length / 1048576).toFixed(1)} MB)`);
