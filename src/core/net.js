'use strict';
// Proxy cục bộ + tra cứu IP/quốc gia/múi giờ.
//
// Chromium không hỗ trợ SOCKS5 có mật khẩu, và proxy HTTP có mật khẩu sẽ bật hộp
// thoại đăng nhập. Vì vậy mỗi profile đang mở có một proxy HTTP cục bộ (127.0.0.1,
// không mật khẩu) chuyển tiếp sang proxy thật (http/https/socks4/socks5 có mật khẩu).
const http = require('http');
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

// GET JSON qua HTTP, tuỳ chọn qua proxy HTTP cục bộ (gửi absolute URL tới proxy).
function getJson(url, { proxyPort = null, timeoutMs = 12000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const opts = proxyPort
      ? { host: '127.0.0.1', port: proxyPort, path: url, headers: { Host: u.host } }
      : { host: u.hostname, port: u.port || 80, path: u.pathname + u.search };
    const req = http.get(opts, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; if (body.length > 1e6) req.destroy(new Error('Phản hồi quá lớn')); });
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode} khi kiểm tra IP (proxy có thể sai hoặc không hoạt động)`));
        try { resolve(JSON.parse(body)); } catch { reject(new Error('Phản hồi kiểm tra IP không phải JSON')); }
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('Hết thời gian chờ khi kiểm tra IP')));
    req.on('error', reject);
  });
}

// Tra IP công khai + quốc gia + múi giờ + toạ độ (ip-api.com, miễn phí, 45 lượt/phút).
async function lookupGeo(proxyPort = null) {
  const started = Date.now();
  const j = await getJson('http://ip-api.com/json/?fields=status,message,country,countryCode,timezone,lat,lon,query', { proxyPort });
  if (j.status !== 'success') throw new Error(`Không tra được IP: ${j.message || 'lỗi không rõ'}`);
  return {
    ip: j.query, country: j.country, countryCode: j.countryCode, timezone: j.timezone,
    lat: j.lat, lon: j.lon, ms: Date.now() - started,
  };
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

module.exports = { startLocalProxy, lookupGeo, checkProxy, freePort, parseProxyLines, upstreamUrl };
