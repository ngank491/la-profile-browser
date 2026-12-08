'use strict';
// Viết lại host.js của SDK: bản gốc gọi PowerShell trên Windows để đọc RAM và màn hình
// (máy công ty hay chặn PowerShell). Ở đây: RAM qua os.totalmem(); màn hình do app báo
// (Electron screen API) qua setHostScreenSize().
const os = require('os');

let screenSize = null;
function setHostScreenSize(w, h) { screenSize = w > 0 && h > 0 ? [Math.round(w), Math.round(h)] : null; }
function hostLogicalCores() { const n = os.cpus().length; return n > 0 ? n : 8; }
function hostRamGb() { return Math.floor(os.totalmem() / (1024 ** 3)); }
function hostRamBucketGb() { const gb = hostRamGb(); return gb >= 32 ? 32 : gb >= 16 ? 16 : 8; }
function hostScreenSize() { return screenSize; }

Object.assign(module.exports, { setHostScreenSize, hostLogicalCores, hostRamGb, hostRamBucketGb, hostScreenSize });
