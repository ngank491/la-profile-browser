'use strict';
// Proxy cục bộ + tra cứu IP/quốc gia/múi giờ.
//
// Chromium không hỗ trợ SOCKS5 có mật khẩu, và proxy HTTP có mật khẩu sẽ bật hộp
// thoại đăng nhập. Vì vậy mỗi profile đang mở có một proxy HTTP cục bộ (127.0.0.1,
// không mật khẩu) chuyển tiếp sang proxy thật (http/https/socks4/socks5 có mật khẩu).
const http = require('http');
const https = require('https');
const tls = require('tls');
const net = require('net');
const ProxyChain = require('proxy-chain');

function upstreamUrl(proxy) {
  const auth = proxy.username
    ? `${encodeURIComponent(proxy.username)}:${encodeURIComponent(proxy.password || '')}@`
    : '';
  const host = proxy.host.includes(':') ? `[${proxy.host}]` : proxy.host;
  return `${proxy.type}://${auth}${host}:${proxy.port}`;
}

async function startLocalProxy(proxy) {
  const upstream = upstreamUrl(proxy);
  const server = new ProxyChain.Server({
    host: '127.0.0.1',
    port: 0,
    verbose: false,
    prepareRequestFunction: () => ({ upstreamProxyUrl: upstream }),
  });
  // Lỗi kết nối tới upstream được proxy-chain trả về cho trình duyệt (502); chỉ cần không làm sập app.
  server.on('requestFailed', () => {});
  await server.listen();
  const port = server.server.address().port;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    close: () => server.close(true).catch(() => {}),
  };
}

// Mở đường hầm CONNECT qua proxy HTTP cục bộ (để gọi được dịch vụ HTTPS qua proxy).
function tunnel(proxyPort, host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxyPort, method: 'CONNECT', path: `${host}:${port}`, headers: { Host: `${host}:${port}` } });
    req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error('Hết thời gian chờ khi kiểm tra IP'), { code: 'GEO_TIMEOUT' })));
    req.on('connect', (res, socket) => {
      req.setTimeout(0);
      if (res.statusCode === 200) return resolve(socket);
      socket.destroy();
      reject(new Error(`HTTP ${res.statusCode} khi kiểm tra IP (proxy có thể sai hoặc không hoạt động)`));
    });
    req.on('error', reject);
    req.end();
  });
}

// GET JSON qua HTTP/HTTPS, tuỳ chọn qua proxy HTTP cục bộ (HTTP: gửi absolute URL; HTTPS: CONNECT).
async function getJson(url, { proxyPort = null, timeoutMs = 12000 } = {}) {
  const u = new URL(url);
  const secure = u.protocol === 'https:';
  const port = Number(u.port) || (secure ? 443 : 80);
  const opts = { host: u.hostname, port, path: u.pathname + u.search, headers: { Host: u.host, 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' } };
  if (proxyPort && secure) {
    const socket = await tunnel(proxyPort, u.hostname, port, timeoutMs);
    opts.createConnection = () => tls.connect({ socket, servername: u.hostname });
    opts.agent = false;
  } else if (proxyPort) {
    Object.assign(opts, { host: '127.0.0.1', port: proxyPort, path: url });
  }
  return new Promise((resolve, reject) => {
    const req = (secure ? https : http).get(opts, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; if (body.length > 1e6) req.destroy(new Error('Phản hồi quá lớn')); });
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode} khi kiểm tra IP (proxy có thể sai hoặc không hoạt động)`));
        try { resolve(JSON.parse(body)); } catch { reject(new Error('Phản hồi kiểm tra IP không phải JSON')); }
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error('Hết thời gian chờ khi kiểm tra IP'), { code: 'GEO_TIMEOUT' })));
    req.on('error', reject);
  });
}

const num = (v) => (v === undefined || v === null || v === '' || Number.isNaN(Number(v)) ? undefined : Number(v));

// Các dịch vụ tra IP, thử lần lượt. ip-api.com chỉ có IPv4 => proxy chỉ ra được IPv6
// (vd proxy sinh từ dải IPv6 như ProxyV6) sẽ báo lỗi ở đó và chuyển sang dịch vụ có IPv6.
const GEO_PROVIDERS = [
  {
    name: 'ip-api.com',
    url: 'http://ip-api.com/json/?fields=status,message,country,countryCode,timezone,lat,lon,query',
    parse: (j) => {
      if (j.status !== 'success') throw new Error(j.message || 'lỗi không rõ');
      return { ip: j.query, country: j.country, countryCode: j.countryCode, timezone: j.timezone, lat: j.lat, lon: j.lon };
    },
  },
  {
    name: 'ipwho.is',
    url: 'http://ipwho.is/',
    parse: (j) => {
      if (j.success !== true) throw new Error(j.message || 'lỗi không rõ');
      return { ip: j.ip, country: j.country, countryCode: j.country_code, timezone: j.timezone && j.timezone.id, lat: num(j.latitude), lon: num(j.longitude) };
    },
  },
  {
    name: 'geojs.io',
    url: 'https://get.geojs.io/v1/ip/geo.json',
    parse: (j) => ({ ip: j.ip, country: j.country, countryCode: j.country_code, timezone: j.timezone, lat: num(j.latitude), lon: num(j.longitude) }),
  },
];

// Tra IP công khai + quốc gia + múi giờ + toạ độ. Dịch vụ đầu lỗi thì thử dịch vụ sau;
// hết thời gian chờ thì dừng luôn (proxy chết/quá chậm, thử tiếp chỉ làm người dùng chờ thêm).
async function lookupGeo(proxyPort = null, { providers = GEO_PROVIDERS, timeoutMs = 12000 } = {}) {
  const started = Date.now();
  const errors = [];
  for (const p of providers) {
    try {
      const r = p.parse(await getJson(p.url, { proxyPort, timeoutMs }));
      if (!r.ip || !r.countryCode) throw new Error('thiếu IP/quốc gia trong phản hồi');
      if (!r.timezone) r.timezone = undefined;
      return { ...r, source: p.name, ms: Date.now() - started };
    } catch (e) {
      errors.push(`${p.name}: ${e.message}`);
      if (e.code === 'GEO_TIMEOUT') break;
    }
  }
  throw new Error(`Không tra được IP — ${errors.join('; ')}`);
}

async function checkProxy(proxy) {
  const local = await startLocalProxy(proxy);
  try {
    const geo = await lookupGeo(local.port);
    return { ok: true, ...geo, checkedAt: new Date().toISOString() };
  } catch (e) {
    return { ok: false, error: e.message, checkedAt: new Date().toISOString() };
  } finally {
    await local.close();
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

// Phân tích danh sách proxy dán vào (mỗi dòng một proxy):
//   socks5://user:pass@1.2.3.4:1080   |   1.2.3.4:8080:user:pass   |   1.2.3.4:8080
function parseProxyLines(text, defaultType = 'http') {
  const out = [];
  const errors = [];
  String(text || '').split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    try {
      if (line.includes('://')) {
        const u = new URL(line);
        const type = u.protocol.replace(':', '').replace(/^socks$/, 'socks5').replace(/^socks5h$/, 'socks5');
        // URL bỏ cổng mặc định (http:80, https:443) => tự điền lại
        const port = Number(u.port) || ({ http: 80, https: 443, socks5: 1080, socks4: 1080 }[type] || 0);
        out.push({
          type,
          host: u.hostname.replace(/^\[|\]$/g, ''), port,
          username: decodeURIComponent(u.username), password: decodeURIComponent(u.password),
        });
      } else {
        const [host, port, username = '', ...pw] = line.split(':');
        out.push({ type: defaultType, host, port: Number(port), username, password: pw.join(':') });
      }
    } catch {
      errors.push(`Dòng ${i + 1}: không đọc được`);
    }
  });
  return { proxies: out, errors };
}

module.exports = { startLocalProxy, lookupGeo, getJson, GEO_PROVIDERS, checkProxy, freePort, parseProxyLines, upstreamUrl };
