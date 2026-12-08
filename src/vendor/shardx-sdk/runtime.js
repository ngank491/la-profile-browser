'use strict';
// Thay cho runtime.js của SDK (phần tải lõi): LA tự tải + kiểm SHA-256 (src/core/shardx.js).
// Chỉ giữ hằng số mà profile.js cần.
const RETIRED_TEMPLATES = new Map([['linux-unknown-amdcedardr', 'linux-navi21']]);
Object.assign(module.exports, { RETIRED_TEMPLATES });
