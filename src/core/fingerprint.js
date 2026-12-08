'use strict';
// Sinh fingerprint MỘT LẦN khi tạo profile rồi giữ cố định.
// Nguyên tắc: nhất quán hơn ngẫu nhiên. Không đổi hệ điều hành / user-agent / GPU
// (giữ đúng máy thật, nên Client Hints, font, WebGL tự khớp); chỉ đổi những tín hiệu
// dùng để phân biệt profile với nhau và những gì phải khớp với IP proxy.
const crypto = require('crypto');

// Độ phân giải phổ biến trên desktop (trọng số ~ thị phần).
const SCREENS = [
  [1920, 1080, 40], [1366, 768, 14], [1536, 864, 12], [1440, 900, 6],
  [1600, 900, 6], [2560, 1440, 8], [1280, 720, 4], [1680, 1050, 3], [1280, 1024, 3], [1920, 1200, 4],
];
const CORES = [[4, 25], [8, 40], [12, 15], [16, 15], [6, 5]];
const MEMORY = [[4, 20], [8, 80]]; // navigator.deviceMemory chỉ trả 0.25..8

function weighted(list) {
  const total = list.reduce((s, x) => s + x[x.length - 1], 0);
  let r = crypto.randomInt(total);
  for (const x of list) { r -= x[x.length - 1]; if (r < 0) return x; }
  return list[0];
}

function generate() {
  const [width, height] = weighted(SCREENS);
  return {
    version: 1,
    seed: crypto.randomInt(1, 2 ** 31 - 1),
    screen: { width, height },
    hardwareConcurrency: weighted(CORES)[0],
    deviceMemory: weighted(MEMORY)[0],
    timezone: 'auto', // 'auto' = theo IP proxy; hoặc IANA, vd 'Asia/Ho_Chi_Minh'
    locale: 'auto',   // 'auto' = theo quốc gia của IP proxy; hoặc vd 'vi-VN'
    geolocation: 'auto', // 'auto' | 'off'
    noise: { canvas: true, audio: true },
    webrtc: 'proxy_only', // chặn WebRTC đi đường ngoài proxy (lộ IP thật)
  };
}

const TZ_RE = /^[A-Za-z_]+(\/[A-Za-z0-9_+\-]+){0,2}$|^UTC$/;
const LOCALE_RE = /^[a-z]{2,3}(-[A-Z]{2})?$/;

// Gộp các trường người dùng sửa vào fingerprint hiện có, kiểm tra hợp lệ.
function merge(base, patch = {}) {
  const fp = JSON.parse(JSON.stringify(base));
  if (patch.screen) {
    const w = Number(patch.screen.width), h = Number(patch.screen.height);
    if (!(w >= 800 && w <= 7680 && h >= 600 && h <= 4320)) throw badReq('Độ phân giải không hợp lệ');
    fp.screen = { width: Math.round(w), height: Math.round(h) };
  }
  if (patch.hardwareConcurrency !== undefined) {
    const n = Number(patch.hardwareConcurrency);
    if (![2, 4, 6, 8, 10, 12, 16, 20, 24, 32].includes(n)) throw badReq('Số nhân CPU không hợp lệ');
    fp.hardwareConcurrency = n;
  }
  if (patch.deviceMemory !== undefined) {
    const n = Number(patch.deviceMemory);
    if (![2, 4, 8].includes(n)) throw badReq('RAM (deviceMemory) chỉ nhận 2, 4, 8');
    fp.deviceMemory = n;
  }
  if (patch.timezone !== undefined) {
    const tz = String(patch.timezone).trim() || 'auto';
    if (tz !== 'auto' && tz !== 'system' && !TZ_RE.test(tz)) throw badReq('Múi giờ không hợp lệ (dùng dạng Asia/Ho_Chi_Minh)');
    fp.timezone = tz;
  }
  if (patch.locale !== undefined) {
    const lc = String(patch.locale).trim() || 'auto';
    if (lc !== 'auto' && lc !== 'system' && !LOCALE_RE.test(lc)) throw badReq('Ngôn ngữ không hợp lệ (dùng dạng vi-VN)');
    fp.locale = lc;
  }
  if (patch.geolocation !== undefined) fp.geolocation = patch.geolocation === 'off' ? 'off' : 'auto';
  if (patch.noise) {
    fp.noise = { canvas: !!patch.noise.canvas, audio: !!patch.noise.audio };
  }
  if (patch.webrtc !== undefined) fp.webrtc = patch.webrtc === 'default' ? 'default' : 'proxy_only';
  // Lõi trình duyệt: 'chrome' (Chrome/Edge thật + chèn JS, mặc định) | 'shardx' (lõi ShardX, thử nghiệm).
  // fp.shardx (mẫu + cấu hình cố định) do server dựng — không nhận từ người dùng.
  if (patch.engine !== undefined) {
    if (!['chrome', 'shardx'].includes(patch.engine)) throw badReq('Lõi trình duyệt chỉ nhận chrome hoặc shardx');
    fp.engine = patch.engine;
  }
  return fp;
}

function badReq(msg) { const e = new Error(msg); e.status = 400; return e; }

// Ngôn ngữ theo quốc gia (mã ISO) — dùng khi locale = 'auto'.
const COUNTRY_LOCALE = {
  VN: 'vi-VN', US: 'en-US', GB: 'en-GB', CA: 'en-CA', AU: 'en-AU', NZ: 'en-NZ', IE: 'en-IE',
  SG: 'en-SG', PH: 'en-PH', IN: 'en-IN', ZA: 'en-ZA', DE: 'de-DE', AT: 'de-AT', CH: 'de-CH',
  FR: 'fr-FR', BE: 'fr-BE', JP: 'ja-JP', KR: 'ko-KR', CN: 'zh-CN', TW: 'zh-TW', HK: 'zh-HK',
  TH: 'th-TH', ID: 'id-ID', MY: 'ms-MY', KH: 'km-KH', LA: 'lo-LA', BR: 'pt-BR', PT: 'pt-PT',
  ES: 'es-ES', MX: 'es-MX', AR: 'es-AR', CO: 'es-CO', IT: 'it-IT', NL: 'nl-NL', RU: 'ru-RU',
  UA: 'uk-UA', PL: 'pl-PL', TR: 'tr-TR', SA: 'ar-SA', AE: 'ar-AE', EG: 'ar-EG', SE: 'sv-SE',
  NO: 'nb-NO', DK: 'da-DK', FI: 'fi-FI', CZ: 'cs-CZ', RO: 'ro-RO', HU: 'hu-HU', GR: 'el-GR', IL: 'he-IL',
};
function localeForCountry(cc) { return COUNTRY_LOCALE[String(cc || '').toUpperCase()] || 'en-US'; }

module.exports = { generate, merge, localeForCountry };
