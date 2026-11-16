// Ví dụ tự động hoá: mở một profile qua API, nối Playwright vào, làm việc rồi đóng.
//   npm i playwright-core
//   set LAPB_TOKEN=<token trong tab Cài đặt & API>
//   node automation.js <profile-id>
const { chromium } = require('playwright-core');

const API = process.env.LAPB_API || 'http://127.0.0.1:47800/api';
const TOKEN = process.env.LAPB_TOKEN;
const id = process.argv[2];

async function call(method, path) {
  const r = await fetch(API + path, { method, headers: { Authorization: `Bearer ${TOKEN}` } });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || r.status);
  return j;
}

(async () => {
  if (!TOKEN || !id) throw new Error('Cần LAPB_TOKEN và profile id');
  const info = await call('POST', `/profiles/${id}/start`); // đã mở thì trả về phiên đang chạy
  console.log(`Profile "${info.name}" — IP ${info.ip || 'của máy'}, múi giờ ${info.timezone}`);

  const browser = await chromium.connectOverCDP(info.wsEndpoint);
  const context = browser.contexts()[0]; // context của profile: cookie/đăng nhập sẵn có
  const page = await context.newPage();
  await page.goto('https://example.com');
  console.log('Tiêu đề:', await page.title());
  await page.close();

  await browser.close(); // chỉ ngắt kết nối script, profile vẫn mở
  // await call('POST', `/profiles/${id}/stop`); // bỏ comment để đóng hẳn profile
})().catch((e) => { console.error(e.message); process.exit(1); });
