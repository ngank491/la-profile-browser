'use strict';
// Kiểm thử tra IP qua proxy: dự phòng sang dịch vụ có IPv6 khi ip-api.com (chỉ IPv4) không vào được.
//   node test/geo.js            (không cần Internet: dùng proxy giả lập)
const http = require('http');
const assert = require('assert');
const { lookupGeo, checkProxy, startLocalProxy } = require('../src/core/net');

const results = [];
const step = async (name, fn) => {
  try { await fn(); results.push(true); console.log('OK   ', name); }
  catch (e) { results.push(false); console.log('FAIL ', name, '\n     ', e.message); }
};

// Proxy giả lập. mode:
//   'v6only' : như proxy ProxyV6 — web không có IPv6 (ip-api.com) => 502; ipwho.is => trả JSON với IP IPv6
//   'v4'     : proxy bình thường — ip-api.com trả JSON
//   'hang'   : ip-api.com không bao giờ trả lời (proxy chết/chậm)
//   'dead'   : mọi thứ 502
function fakeProxy() {
  const state = { mode: 'v6only', hits: [] };
  const srv = http.createServer((req, res) => {
    const host = new URL(req.url).hostname;
    state.hits.push(host);
    const json = (o) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(o)); };
    if (state.mode === 'hang' && host === 'ip-api.com') return; // để client tự hết giờ
    if (state.mode === 'dead') { res.statusCode = 502; return res.end(); }
    if (host === 'ip-api.com') {
      if (state.mode === 'v6only') { res.statusCode = 502; return res.end('Khong co ban ghi IPv6'); }
      return json({ status: 'success', country: 'Viet Nam', countryCode: 'VN', timezone: 'Asia/Ho_Chi_Minh', lat: 21.03, lon: 105.85, query: '203.0.113.7' });
    }
    if (host === 'ipwho.is') {
      return json({ ip: '2001:db8:abcd:12::a1', success: true, country: 'Viet Nam', country_code: 'VN', latitude: 21.0278, longitude: 105.8342, timezone: { id: 'Asia/Bangkok', utc: '+07:00' } });
    }
    res.statusCode = 404; res.end();
  });
  srv.on('connect', (req, socket) => { state.hits.push(req.url.split(':')[0]); socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); });
  return { srv, state };
}

(async () => {
  const { srv, state } = fakeProxy();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  await step('Proxy thường: dùng ip-api.com như cũ', async () => {
    state.mode = 'v4'; state.hits = [];
    const g = await lookupGeo(port);
    assert.strictEqual(g.source, 'ip-api.com');
    assert.strictEqual(g.ip, '203.0.113.7');
    assert.strictEqual(g.timezone, 'Asia/Ho_Chi_Minh');
    assert.deepStrictEqual(state.hits, ['ip-api.com']);
  });

  await step('Proxy chỉ IPv6: ip-api.com lỗi => tự chuyển sang ipwho.is, ra đúng IP/múi giờ/toạ độ', async () => {
    state.mode = 'v6only'; state.hits = [];
    const g = await lookupGeo(port);
    assert.strictEqual(g.source, 'ipwho.is');
    assert.strictEqual(g.ip, '2001:db8:abcd:12::a1');
    assert.strictEqual(g.countryCode, 'VN');
    assert.strictEqual(g.timezone, 'Asia/Bangkok');
    assert.strictEqual(typeof g.lat, 'number');
    assert.deepStrictEqual(state.hits, ['ip-api.com', 'ipwho.is']);
  });

  await step('Qua proxy cục bộ của app (proxy-chain) => "Kiểm tra proxy" báo sống với IP IPv6', async () => {
    state.mode = 'v6only';
    const r = await checkProxy({ type: 'http', host: '127.0.0.1', port, username: '', password: '' });
    assert.strictEqual(r.ok, true, r.error);
    assert.strictEqual(r.ip, '2001:db8:abcd:12::a1');
    assert.strictEqual(r.source, 'ipwho.is');
  });

  await step('Proxy chết: thử hết các dịch vụ rồi báo lỗi gộp, ghi rõ từng dịch vụ', async () => {
    state.mode = 'dead'; state.hits = [];
    const local = await startLocalProxy({ type: 'http', host: '127.0.0.1', port, username: '', password: '' });
    try {
      await assert.rejects(lookupGeo(local.port), (e) => /ip-api\.com/.test(e.message) && /ipwho\.is/.test(e.message) && /geojs\.io/.test(e.message));
    } finally { await local.close(); }
    assert.ok(state.hits.includes('get.geojs.io'), 'phải thử cả dịch vụ HTTPS (CONNECT)');
  });

  await step('Hết thời gian chờ: dừng ngay, không bắt người dùng chờ thêm các dịch vụ khác', async () => {
    state.mode = 'hang'; state.hits = [];
    const t0 = Date.now();
    await assert.rejects(lookupGeo(port, { timeoutMs: 600 }), /Hết thời gian chờ/);
    assert.ok(Date.now() - t0 < 2000);
    assert.deepStrictEqual(state.hits, ['ip-api.com']);
  });

  srv.close();
  const ok = results.filter(Boolean).length;
  console.log(`\n${ok}/${results.length} bước đạt`);
  process.exit(ok === results.length ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
