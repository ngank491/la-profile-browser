'use strict';
// Kịch bản đăng video cố định (không dùng AI) cho từng nền tảng, chạy trong tab của profile đã đăng nhập sẵn.
// Giao diện các trang này hay đổi => mỗi bước thử nhiều cách tìm (thuộc tính ổn định trước, chữ Việt/Anh sau)
// và báo rõ bước nào hỏng, kèm ảnh chụp màn hình, để sửa nhanh.
// URL đổi được bằng biến môi trường (test chạy với trang giả lập).

const URLS = {
  tiktok: () => process.env.LAPB_POST_TIKTOK_URL || 'https://www.tiktok.com/tiktokstudio/upload?from=webapp',
  youtube: () => process.env.LAPB_POST_YOUTUBE_URL || 'https://www.youtube.com/upload',
  facebook: () => process.env.LAPB_POST_FACEBOOK_URL || 'https://www.facebook.com/reels/create/',
};

class StepError extends Error {
  constructor(step, message) { super(`${step}: ${message}`); this.step = step; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Trang chính trước, rồi các khung con (TikTok Studio có lúc đặt trình soạn bài trong iframe).
const scopes = (page) => { try { return page.frames(); } catch { return [page]; } };

// Chờ tới khi một trong các locator hiện ra (ở trang chính hoặc khung con); trả về locator đó.
async function firstVisible(page, candidates, timeout, step) {
  const end = Date.now() + timeout;
  for (;;) {
    for (const make of candidates) {
      for (const sc of scopes(page)) {
        const loc = make(sc).first();
        try { if (await loc.isVisible()) return loc; } catch { /* trang đang chuyển */ }
      }
    }
    if (Date.now() > end) throw new StepError(step, 'không tìm thấy trên trang (nền tảng có thể đã đổi giao diện)');
    await sleep(500);
  }
}
async function firstAttached(page, candidates, timeout, step) {
  const end = Date.now() + timeout;
  for (;;) {
    for (const make of candidates) {
      for (const sc of scopes(page)) {
        const loc = make(sc).first();
        try { if (await loc.count()) return loc; } catch { /* trang đang chuyển */ }
      }
    }
    if (Date.now() > end) throw new StepError(step, 'không tìm thấy ô chọn file');
    await sleep(500);
  }
}
async function enabled(loc) {
  try {
    return await loc.evaluate((el) => !el.disabled && el.getAttribute('aria-disabled') !== 'true' && el.getAttribute('data-disabled') !== 'true');
  } catch { return false; }
}
// Chờ nút bấm được (video tải lên xong mới bấm được nút Đăng).
async function waitEnabled(page, candidates, timeout, step, onWait) {
  const end = Date.now() + timeout;
  let last = 0;
  for (;;) {
    for (const make of candidates) {
      for (const sc of scopes(page)) {
        const loc = make(sc).first();
        try { if (await loc.isVisible() && await enabled(loc)) return loc; } catch { /* bỏ qua */ }
      }
    }
    if (Date.now() > end) throw new StepError(step, `nút vẫn chưa bấm được sau ${Math.round(timeout / 60000)} phút (video tải lên quá lâu hoặc bị nền tảng từ chối)`);
    if (onWait && Date.now() - last > 30000) { last = Date.now(); onWait(); }
    await sleep(1000);
  }
}
// Ô soạn thảo dạng contenteditable: xoá chữ cũ (tên file) rồi dán chữ mới.
async function fillEditable(page, loc, text) {
  const clear = async () => {
    await loc.click();
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.press('Backspace');
  };
  await clear();
  if (!text) return;
  await page.keyboard.insertText(text);
  const norm = (x) => String(x || '').replace(/\s+/g, ' ').trim();
  const got = await loc.innerText().catch(() => '');
  if (norm(got).includes(norm(text).slice(0, 40))) return;
  // chưa vào ô => gõ từng phím (chậm hơn nhưng trình soạn thảo nào cũng nhận)
  await clear();
  await page.keyboard.type(text, { delay: 5 });
}
// Đóng các hộp thoại hay chen ngang (bật kiểm tra nội dung tự động, giới thiệu tính năng mới…). Không bấm nút xác nhận đăng.
async function dismissPopups(page) {
  for (const sc of scopes(page)) {
    for (const name of [/^(Cancel|Huỷ|Hủy|Not now|Để sau|Got it|Đã hiểu|OK|Close|Đóng)$/i]) {
      const b = sc.locator('[role="dialog"], .TUXModal, [class*="modal" i]').getByRole('button', { name }).first();
      try { if (await b.isVisible()) { await b.click(); await sleep(400); } } catch { /* bỏ qua */ }
    }
  }
}
// Mô tả ngắn tình trạng trang để ghi vào lỗi (giúp sửa kịch bản khi nền tảng đổi giao diện).
async function diagnose(page) {
  const parts = [];
  for (const sc of scopes(page)) {
    try {
      const d = await sc.evaluate(() => ({
        url: location.href.slice(0, 90),
        files: document.querySelectorAll('input[type=file]').length,
        editors: document.querySelectorAll('[contenteditable="true"]').length,
        dialogs: document.querySelectorAll('[role=dialog]').length,
        text: (document.body ? document.body.innerText : '').replace(/\s+/g, ' ').slice(0, 160),
      }));
      parts.push(`[${d.url} | file:${d.files} ô soạn:${d.editors} hộp thoại:${d.dialogs} | "${d.text}"]`);
    } catch { /* khung đã đóng */ }
  }
  return parts.join(' ');
}
async function notLoggedIn(page, extra = []) {
  const u = page.url();
  if (/\/login|accounts\.google\.com|\/signin|ServiceLogin/i.test(u)) return true;
  for (const sel of ['input[name="email"][type="text"], input[name="email"][type="email"]', ...extra]) {
    try { if (await page.locator(sel).first().isVisible()) return true; } catch { /* bỏ qua */ }
  }
  return false;
}
async function clickIfVisible(page, candidates, ms = 4000) {
  try { const loc = await firstVisible(page, candidates, ms, ''); await loc.click(); return true; } catch { return false; }
}


// ---------- hẹn giờ trên nền tảng ----------
// Giờ hẹn tính theo múi giờ CỦA PROFILE (trang dùng múi giờ giả lập của profile để hiển thị lịch),
// nên đổi mốc thời gian ra ngày/giờ ngay trong trang.
async function targetParts(page, iso) {
  return page.evaluate((x) => {
    const d = new Date(x); const n = new Date();
    return { y: d.getFullYear(), mo: d.getMonth() + 1, d: d.getDate(), h: d.getHours(), mi: d.getMinutes(),
      curY: n.getFullYear(), curMo: n.getMonth() + 1, lang: navigator.language || '' };
  }, iso);
}
const pad2 = (n) => String(n).padStart(2, '0');
const fmtParts = (t) => `${pad2(t.d)}/${pad2(t.mo)}/${t.y} ${pad2(t.h)}:${pad2(t.mi)}`;
const nums = (s) => (String(s || '').match(/\d+/g) || []).map(Number);
async function readValue(loc) {
  return loc.evaluate((el) => {
    const i = el.matches('input') ? el : el.querySelector('input');
    return (i && i.value) || el.getAttribute('aria-valuetext') || el.getAttribute('aria-valuenow') || el.innerText || el.textContent || '';
  }).catch(() => '');
}
// Ngày đọc lại từ ô phải chứa đủ ngày, tháng, năm (định dạng nào cũng được).
function dateMatches(text, t) {
  const c = parseDateText(text);
  if (c.length) return c.some((x) => x.y === t.y && x.mo === t.mo && x.d === t.d);
  const n = nums(text);
  return n.includes(t.y) && n.includes(t.mo) && n.includes(t.d);
}
function checkLead(iso, minMs, name) {
  if (Date.parse(iso) - Date.now() < minMs) throw new StepError('Hẹn giờ', `đã quá sát giờ đăng — ${name} cần hẹn trước ít nhất ${Math.round(minMs / 60000)} phút`);
}

// TikTok Studio: mục "Lên lịch" → ô ngày ("12 tháng 12, 2026", "Dec 12, 2026", "2026-12-12"…) + ô giờ ("17:35")
// + ô múi giờ. Tên lớp của TikTok bị mã hoá và đổi liên tục => nhận diện theo NỘI DUNG và VỊ TRÍ:
// ô ngày = ô ngắn có năm 20xx, ô giờ = ô chỉ có HH:MM, lấy cặp nằm gần nhau nhất (cùng hàng).
// Lịch = khối chứa ≥ 28 ô số 1–31; bộ chọn giờ = hai cột số 2 chữ số (giờ 00–23, phút).
const MONTH_NAMES = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
// Đọc ngày từ chữ hiển thị => danh sách cách hiểu có thể {y, mo, d} (d có thể thiếu với tiêu đề tháng của lịch).
function parseDateText(text) {
  return parseDateRaw(text).filter((x) => x.mo >= 1 && x.mo <= 12 && (x.d === null || (x.d >= 1 && x.d <= 31)))
    .filter((x, i, a) => a.findIndex((o) => o.mo === x.mo && o.d === x.d) === i);
}
function parseDateRaw(text) {
  const s = String(text || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const ym = s.match(/(?:^|\D)(20\d\d)(?:\D|$)/);
  if (!ym) return [];
  const y = Number(ym[1]);
  let m;
  if ((m = s.match(/(20\d\d)\s*年\s*(\d{1,2})\s*月(?:\s*(\d{1,2})\s*日)?/))) return [{ y, mo: +m[2], d: m[3] ? +m[3] : null }];
  if ((m = s.match(/(\d{1,2})\s*(?:tháng|thg)\s*(\d{1,2})/))) return [{ y, mo: +m[2], d: +m[1] }];
  if ((m = s.match(/(?:tháng|thg)\s*(\d{1,2})/))) return [{ y, mo: +m[1], d: null }];
  const r = (s.replace(ym[1], ' ').match(/\d{1,2}/g) || []).map(Number);
  const mi = MONTH_NAMES.findIndex((n) => new RegExp(`(^|[^a-z])${n}`).test(s));
  if (mi >= 0) return [{ y, mo: mi + 1, d: r.length ? r[0] : null }];
  if (/^\D*20\d\d\D/.test(s) && r.length >= 2) return [{ y, mo: r[0], d: r[1] }]; // 2026-12-14
  if (r.length >= 2) return [{ y, mo: r[1], d: r[0] }, { y, mo: r[0], d: r[1] }]; // 14/12/2026 hoặc 12/14/2026
  if (r.length === 1) return [{ y, mo: r[0], d: null }];
  return [];
}
// Chạy TRONG TRANG: tìm cặp ô ngày + ô giờ gần nhau nhất, đánh dấu data-lapb-pk.
function pickerScanInPage() {
  const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
  const txt = (e) => (e.matches('input, textarea') ? e.value : (e.innerText || '')).replace(/\s+/g, ' ').trim();
  const isTime = (s) => /^\d{1,2}:\d{2}$/.test(s);
  const isDate = (s) => s.length >= 6 && s.length <= 40 && !s.includes(':') && /(^|\D)20\d\d(\D|$)/.test(s)
    && ((s.match(/\d+/g) || []).length >= 3 || /jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|tháng|thg|月/i.test(s));
  document.querySelectorAll('[data-lapb-pk]').forEach((e) => e.removeAttribute('data-lapb-pk'));
  const dates = new Set(); const times = new Set(); let tz = '';
  for (const e of document.querySelectorAll('body *')) {
    if (/^(SCRIPT|STYLE|SVG|PATH|NOSCRIPT|OPTION)$/i.test(e.tagName)) continue;
    const tc = e.matches('input') ? (e.value || '') : (e.textContent || '');
    if (tc.length > 80 || !/\d/.test(tc)) continue;
    if (!vis(e)) continue;
    const t = txt(e);
    const kind = isTime(t) ? 'time' : isDate(t) ? 'date' : '';
    if (!kind) { if (!tz && /^\(?(GMT|UTC)\s*[+-]/i.test(t) && t.length < 60) tz = t; continue; }
    let box = e; // nâng lên khung ô (cùng chữ, có thêm biểu tượng)
    while (box.parentElement && box.parentElement !== document.body && txt(box.parentElement) === t) box = box.parentElement;
    (kind === 'time' ? times : dates).add(box);
  }
  let best = null;
  for (const d of dates) for (const t of times) {
    if (d.contains(t) || t.contains(d)) continue;
    const a = d.getBoundingClientRect(); const b = t.getBoundingClientRect();
    const dist = Math.abs((a.top + a.bottom) / 2 - (b.top + b.bottom) / 2) * 3 + Math.abs((a.left + a.right) / 2 - (b.left + b.right) / 2);
    if (!best || dist < best.dist) best = { d, t, dist };
  }
  if (!best) return { found: false, dates: [...dates].map(txt).slice(0, 5), times: [...times].map(txt).slice(0, 5), tz };
  best.d.setAttribute('data-lapb-pk', 'date'); best.t.setAttribute('data-lapb-pk', 'time');
  return { found: true, date: txt(best.d), time: txt(best.t), tz };
}
// Chạy TRONG TRANG: tìm lịch đang mở, đọc tiêu đề tháng, đánh dấu nút tháng trước/sau và ô ngày cần chọn.
function calScanInPage(day) {
  const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
  const txt = (e) => (e.innerText || e.textContent || '').replace(/\s+/g, ' ').trim();
  document.querySelectorAll('[data-lapb-cal]').forEach((e) => e.removeAttribute('data-lapb-cal'));
  const box = document.querySelector('[data-lapb-pk="date"]');
  const cells = [...document.querySelectorAll('body *')].filter((e) => {
    if (box && box.contains(e)) return false;
    if ([...e.children].some((c) => !/^svg$/i.test(c.tagName))) return false;
    const t = (e.textContent || '').trim();
    return /^\d{1,2}$/.test(t) && +t >= 1 && +t <= 31 && vis(e);
  });
  // khối lịch = tổ tiên nhỏ nhất chứa ≥ 28 ô số
  const count = new Map();
  for (const c of cells) { let a = c.parentElement; for (let i = 0; a && i < 6; i++, a = a.parentElement) count.set(a, (count.get(a) || 0) + 1); }
  let grid = null;
  for (const [a, n] of count) if (n >= 28 && (!grid || grid.contains(a))) grid = a;
  if (!grid) return { open: false };
  const gcells = cells.filter((c) => grid.contains(c));
  // mở rộng lên tới khối có tiêu đề tháng (chứa năm 20xx)
  let root = grid;
  for (let i = 0; i < 5 && root.parentElement && !/(^|\D)20\d\d(\D|$)/.test(txt(root)); i++) root = root.parentElement;
  let header = '';
  for (const e of root.querySelectorAll('*')) {
    if (grid.contains(e)) continue;
    const t = txt(e);
    if (t.length <= 30 && /(^|\D)20\d\d(\D|$)/.test(t) && vis(e)) { header = t; break; }
  }
  // nút chuyển tháng: phần tử bấm được, không có chữ (hoặc ‹ › < >), nằm trên lưới ngày
  const gTop = grid.getBoundingClientRect().top;
  const arrows = [...root.querySelectorAll('button, [role="button"], [class*="arrow" i], [class*="prev" i], [class*="next" i], span, div, i')].filter((e) => {
    if (grid.contains(e) || !vis(e)) return false;
    const t = txt(e);
    if (t && !/^[‹›<>«»←→]$/.test(t)) return false;
    if (!t && !e.querySelector('svg') && !/arrow|prev|next|icon/i.test(e.className && e.className.baseVal !== undefined ? e.className.baseVal : e.className || '')) return false;
    const r = e.getBoundingClientRect();
    return r.bottom <= gTop + 4 && r.width < 80;
  }).filter((e, _i, all) => !all.some((o) => o !== e && e.contains(o))); // chỉ lấy phần tử trong cùng
  arrows.sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
  if (arrows.length) {
    const next = arrows.length >= 4 ? arrows[arrows.length - 2] : arrows[arrows.length - 1];
    const prev = arrows.length >= 4 ? arrows[1] : arrows[0];
    if (prev !== next) prev.setAttribute('data-lapb-cal', 'prev');
    next.setAttribute('data-lapb-cal', 'next');
  }
  // ô ngày: tính từ ô "1" đầu tiên (đầu tháng đang xem) tới ô "1" kế tiếp (đầu tháng sau)
  let picked = false; let disabled = false;
  if (day) {
    const i1 = gcells.findIndex((c) => c.textContent.trim() === '1');
    const i2 = gcells.findIndex((c, i) => i > i1 && c.textContent.trim() === '1');
    const cand = gcells.slice(Math.max(0, i1), i2 > i1 ? i2 : undefined).find((c) => +c.textContent.trim() === day);
    if (cand) {
      cand.setAttribute('data-lapb-cal', 'day'); picked = true;
      for (let a = cand; a && a !== grid; a = a.parentElement) {
        const cls = String(a.className && a.className.baseVal !== undefined ? a.className.baseVal : a.className || '');
        if (a.getAttribute('aria-disabled') === 'true' || a.hasAttribute('disabled') || /disabled|invalid/i.test(cls)) disabled = true;
      }
    }
  }
  return { open: true, header, arrows: arrows.length, picked, disabled, cells: gcells.length };
}
// Chạy TRONG TRANG: bộ chọn giờ đang mở => đánh dấu ô giờ + ô phút cần bấm.
function timeScanInPage([h, mi]) {
  const p2 = (n) => String(n).padStart(2, '0');
  const box = document.querySelector('[data-lapb-pk="time"]');
  document.querySelectorAll('[data-lapb-tp]').forEach((e) => e.removeAttribute('data-lapb-tp'));
  const leaf = [...document.querySelectorAll('body *')].filter((e) => {
    if (box && box.contains(e)) return false;
    if ([...e.children].some((c) => !/^svg$/i.test(c.tagName))) return false;
    const r = e.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && /^\d{2}(:\d{2})?$/.test((e.textContent || '').trim());
  });
  // kiểu 1 danh sách "HH:MM"
  const one = leaf.find((e) => e.textContent.trim() === `${p2(h)}:${p2(mi)}`);
  // kiểu 2 cột: nhóm theo cột (khối cha gần nhất chứa nhiều ô số)
  const groups = new Map();
  for (const e of leaf) {
    if (e.textContent.includes(':')) continue;
    let col = e.parentElement;
    for (let i = 0; col && i < 3 && col.querySelectorAll('*').length < 6; i++) col = col.parentElement;
    if (!groups.has(col)) groups.set(col, []);
    groups.get(col).push(e);
  }
  let hourCol = null; let minCol = null;
  for (const [, items] of groups) {
    const v = items.map((e) => +e.textContent.trim());
    const max = Math.max(...v);
    if (!hourCol && max === 23 && items.length >= 24) hourCol = items;
    else if (!minCol && max >= 45 && max <= 59 && items.length >= 12) minCol = items;
  }
  if (hourCol && minCol) {
    const he = hourCol.find((e) => +e.textContent.trim() === h); const me = minCol.find((e) => +e.textContent.trim() === mi);
    if (he) he.setAttribute('data-lapb-tp', 'h');
    if (me) me.setAttribute('data-lapb-tp', 'm');
    return { kind: 'cols', h: !!he, m: !!me };
  }
  if (one) { one.setAttribute('data-lapb-tp', 'hm'); return { kind: 'list', h: true, m: true }; }
  return { kind: 'none', groups: groups.size, leaves: leaf.length };
}
// Chạy trong khung nào trả về kết quả hợp lệ đầu tiên.
async function inFrames(page, fn, arg, ok) {
  for (const sc of scopes(page)) {
    try { const r = await sc.evaluate(fn, arg); if (ok(r)) return { sc, r }; } catch { /* khung đang chuyển */ }
  }
  return null;
}
async function findPickers(page, timeout) {
  const end = Date.now() + timeout; let last = null;
  for (;;) {
    const hit = await inFrames(page, pickerScanInPage, null, (r) => { if (r && !r.found) last = r; return r && r.found; });
    if (hit) return { sc: hit.sc, ...hit.r, dateBox: hit.sc.locator('[data-lapb-pk="date"]'), timeBox: hit.sc.locator('[data-lapb-pk="time"]') };
    if (Date.now() > end) return { found: false, last };
    await sleep(700);
  }
}
// Ghi cấu trúc khu vực hẹn giờ vào nhật ký (để sửa kịch bản khi TikTok đổi giao diện).
async function scheduleDiag(page) {
  const out = [];
  for (const sc of scopes(page)) {
    try {
      out.push(await sc.evaluate(() => {
        const r = document.querySelector('input[type="radio"][value="schedule"], [class*="schedule" i]');
        let box = r;
        for (let i = 0; box && i < 4; i++) box = box.parentElement;
        const html = (box || document.body).outerHTML.replace(/<svg[\s\S]*?<\/svg>/g, '<svg/>').replace(/\s+/g, ' ');
        const vals = [...document.querySelectorAll('input')].filter((x) => x.offsetParent).map((x) => `${x.type}:${x.value}`.slice(0, 40)).slice(0, 12);
        return `${location.pathname} inputs=[${vals.join(' | ')}] html=${html.slice(0, 1300)}`;
      }));
    } catch { /* bỏ qua */ }
  }
  return out.join(' || ');
}
async function tiktokSchedule(page, iso, log) {
  checkLead(iso, 16 * 60000, 'TikTok');
  const t = await targetParts(page, iso);
  if (t.mi % 5) throw new StepError('Hẹn giờ', 'TikTok chỉ hẹn theo bước 5 phút');
  log(`Hẹn giờ trên TikTok: ${fmtParts(t)} (giờ của profile)`);
  const NAME = /^(Schedule|Lên lịch|Hẹn giờ|Lên lịch đăng)$/i;
  const sw = await firstVisible(page, [
    (p) => p.locator('label').filter({ has: p.locator('input[type="radio"][value="schedule"]') }),
    (p) => p.getByRole('radio', { name: NAME }),
    (p) => p.locator('label, span, div[role="radio"]').filter({ hasText: NAME }),
    (p) => p.getByRole('switch', { name: /schedule|lên lịch|hẹn giờ/i }),
  ], 30000, 'Mục Lên lịch').catch(async () => { throw new StepError('Mục Lên lịch', `không tìm thấy. Tình trạng trang: ${await diagnose(page)}`); });
  await sw.click();
  await sleep(1000);
  // lần đầu TikTok có thể hiện hộp giới thiệu: chỉ bấm "Đã hiểu"/"OK", KHÔNG bấm Huỷ (sẽ tắt lên lịch)
  for (const sc of scopes(page)) {
    const b = sc.locator('[role="dialog"], .TUXModal, [class*="modal" i]').getByRole('button', { name: /^(Got it|Đã hiểu|OK|Allow|Cho phép|Continue|Tiếp tục)$/i }).first();
    try { if (await b.isVisible()) { await b.click(); await sleep(500); } } catch { /* bỏ qua */ }
  }
  const pk = await findPickers(page, 20000);
  if (!pk.found) {
    log(`Chẩn đoán khu vực hẹn giờ: thấy ô ngày ${JSON.stringify(pk.last && pk.last.dates)} ô giờ ${JSON.stringify(pk.last && pk.last.times)} — ${await scheduleDiag(page)}`);
    throw new StepError('Ô chọn ngày', 'không tìm thấy ô ngày/giờ sau khi bật Lên lịch (chi tiết trang đã ghi ở dòng "Chẩn đoán" trong nhật ký)');
  }
  log(`Ô ngày: "${pk.date}", ô giờ: "${pk.time}"${pk.tz ? `, múi giờ: "${pk.tz}"` : ''}`);
  // múi giờ TikTok hiển thị phải khớp múi giờ của profile (giờ hẹn tính theo profile)
  const tzm = String(pk.tz || '').match(/(?:GMT|UTC)\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?/i);
  if (tzm) {
    const want = await pk.sc.evaluate((x) => -new Date(x).getTimezoneOffset(), iso).catch(() => null);
    const got = (tzm[1] === '-' ? -1 : 1) * (Number(tzm[2]) * 60 + Number(tzm[3] || 0));
    if (want !== null && want !== got) throw new StepError('Múi giờ', `TikTok đang hẹn theo "${pk.tz}" nhưng profile dùng GMT${want >= 0 ? '+' : '-'}${pad2(Math.floor(Math.abs(want) / 60))}:${pad2(Math.abs(want) % 60)} — đã dừng để không hẹn sai giờ, chưa đăng. Hãy kiểm tra ô múi giờ trên TikTok (nên là "Giờ địa phương") và múi giờ của profile`);
  }
  const { sc } = pk;
  // --- ngày ---
  await pk.dateBox.click();
  await sleep(700);
  let cs = null;
  for (let i = 0; i < 15 && !(cs && cs.open); i++) { cs = await sc.evaluate(calScanInPage, 0).catch(() => null); if (!(cs && cs.open)) await sleep(400); }
  if (!(cs && cs.open)) {
    log(`Chẩn đoán lịch: ${await scheduleDiag(page)}`);
    throw new StepError('Lịch chọn ngày', 'bấm ô ngày nhưng không thấy bảng lịch mở ra');
  }
  // sang đúng tháng: ưu tiên đọc tiêu đề lịch; không đọc được thì tính từ ngày đang hiện trong ô
  const boxD = parseDateText(pk.date);
  let viewYm = null;
  for (let step = 0; step < 14; step++) {
    const hd = parseDateText(cs.header);
    const cur = hd.length === 1 ? hd[0] : null;
    let diff;
    if (cur) diff = (t.y * 12 + t.mo) - (cur.y * 12 + cur.mo);
    else {
      if (!viewYm) viewYm = boxD.length === 1 ? boxD[0].y * 12 + boxD[0].mo : t.curY * 12 + t.curMo;
      diff = (t.y * 12 + t.mo) - viewYm;
    }
    if (!diff) break;
    if (!cs.arrows) { log(`Chẩn đoán lịch: tiêu đề "${cs.header}" — ${await scheduleDiag(page)}`); throw new StepError('Lịch chọn ngày', 'không thấy nút sang tháng'); }
    await sc.locator(`[data-lapb-cal="${diff > 0 ? 'next' : 'prev'}"]`).first().click();
    if (!cur) viewYm += diff > 0 ? 1 : -1;
    await sleep(400);
    cs = await sc.evaluate(calScanInPage, 0);
    if (!cur && step > 12) break;
  }
  cs = await sc.evaluate(calScanInPage, t.d);
  if (!cs.picked) throw new StepError('Lịch chọn ngày', `không thấy ngày ${t.d} trên lịch (tiêu đề "${cs.header}")`);
  if (cs.disabled) throw new StepError('Lịch chọn ngày', `TikTok không cho chọn ngày ${t.d}/${t.mo} (chỉ hẹn được trong khoảng 10 ngày tới)`);
  await sc.locator('[data-lapb-cal="day"]').first().click();
  await sleep(500);
  // --- giờ ---
  await pk.timeBox.click();
  await sleep(700);
  let ts = null;
  for (let i = 0; i < 10 && !(ts && ts.kind !== 'none'); i++) { ts = await sc.evaluate(timeScanInPage, [t.h, t.mi]).catch(() => null); if (!(ts && ts.kind !== 'none')) await sleep(400); }
  if (!ts || ts.kind === 'none') {
    log(`Chẩn đoán bộ chọn giờ: ${JSON.stringify(ts)} — ${await scheduleDiag(page)}`);
    throw new StepError('Ô chọn giờ', 'bấm ô giờ nhưng không thấy danh sách giờ/phút');
  }
  const clickMark = async (v, what) => {
    const loc = sc.locator(`[data-lapb-tp="${v}"]`).first();
    if (!(await loc.count())) throw new StepError('Ô chọn giờ', `không chọn được ${what}`);
    await loc.scrollIntoViewIfNeeded().catch(() => {});
    await loc.click();
    await sleep(300);
  };
  if (ts.kind === 'list') await clickMark('hm', `${pad2(t.h)}:${pad2(t.mi)}`);
  else {
    await clickMark('h', `giờ ${pad2(t.h)}`);
    await sc.evaluate(timeScanInPage, [t.h, t.mi]).catch(() => null); // cột phút có thể vẽ lại sau khi chọn giờ
    await clickMark('m', `phút ${pad2(t.mi)}`);
  }
  await page.keyboard.press('Escape').catch(() => {});
  await sleep(400);
  // --- đọc lại: sai thì dừng, KHÔNG bấm Lên lịch ---
  let dv = await readValue(pk.dateBox); let tv = await readValue(pk.timeBox);
  if (!dv || !tv) { const p2 = await findPickers(page, 3000); if (p2.found) { dv = p2.date; tv = p2.time; } }
  const [hh, mm] = nums(tv);
  if (!dateMatches(dv, t) || hh !== t.h || mm !== t.mi) {
    throw new StepError('Hẹn giờ', `TikTok hiển thị "${String(dv).trim()} ${String(tv).trim()}" khác giờ cần hẹn ${fmtParts(t)} — đã dừng, chưa đăng`);
  }
  log(`Đã đặt giờ: ${String(dv).trim()} ${String(tv).trim()}`);
}

// Facebook (Trang / chế độ chuyên nghiệp): "Tuỳ chọn lên lịch" → Lên lịch → ô ngày + giờ.
async function facebookSchedule(page, iso, log) {
  checkLead(iso, 21 * 60000, 'Facebook');
  const t = await targetParts(page, iso);
  log(`Hẹn giờ trên Facebook: ${fmtParts(t)} (giờ của profile)`);
  const SCHED = /^(Schedule|Lên lịch|Lên lịch đăng|Schedule for later|Lên lịch cho sau)$/i;
  // Một số giao diện có sẵn lựa chọn "Lên lịch"; số khác phải mở "Tuỳ chọn lên lịch" trước.
  let opt = await firstVisible(page, [(p) => p.getByRole('radio', { name: SCHED })], 4000, '').catch(() => null);
  if (!opt) {
    const open = await firstVisible(page, [
      (p) => p.getByRole('button', { name: /(Scheduling options|Tùy chọn lên lịch|Tuỳ chọn lên lịch|Post settings|Cài đặt bài viết)/i }),
      (p) => p.getByText(/^(Scheduling options|Tùy chọn lên lịch|Tuỳ chọn lên lịch)$/i),
    ], 20000, 'Tuỳ chọn lên lịch').catch(async () => {
      throw new StepError('Tuỳ chọn lên lịch', `không tìm thấy — thường do đăng bằng trang cá nhân (chỉ Trang hoặc chế độ chuyên nghiệp mới hẹn giờ được thước phim; trang cá nhân hãy chọn cách "Phần mềm tự đăng lúc tới giờ"). Tình trạng trang: ${await diagnose(page)}`);
    });
    await open.click();
    await sleep(800);
    opt = await firstVisible(page, [
      (p) => p.getByRole('radio', { name: SCHED }),
      (p) => p.getByRole('switch', { name: /schedule|lên lịch/i }),
      (p) => p.locator('[role="dialog"] label, [role="dialog"] [role="button"]').filter({ hasText: SCHED }),
    ], 10000, 'Mục Lên lịch');
  }
  await opt.click();
  await sleep(600);
  // --- ngày ---
  const dateIn = await firstVisible(page, [
    (p) => p.locator('input[placeholder*="dd" i][placeholder*="yy" i]'),
    (p) => p.locator('input[aria-label*="date" i], input[aria-label*="ngày" i]'),
    (p) => p.locator('input[type="date"]'),
  ], 10000, 'Ô ngày');
  const ph = (await dateIn.getAttribute('placeholder').catch(() => '')) || '';
  const type = (await dateIn.getAttribute('type').catch(() => '')) || '';
  let dateStr;
  if (type === 'date') dateStr = `${t.y}-${pad2(t.mo)}-${pad2(t.d)}`;
  else if (/^\s*d/i.test(ph) || (!ph && /^vi|^fr|^de|^es|^en-GB/i.test(t.lang))) dateStr = `${pad2(t.d)}/${pad2(t.mo)}/${t.y}`;
  else dateStr = `${pad2(t.mo)}/${pad2(t.d)}/${t.y}`;
  if (type === 'date') await dateIn.fill(dateStr);
  else { await dateIn.click(); await page.keyboard.press('ControlOrMeta+A'); await page.keyboard.type(dateStr, { delay: 20 }); await page.keyboard.press('Tab'); }
  await sleep(400);
  // --- giờ: 3 ô quay số (giờ / phút / SA-CH) hoặc 1 ô giờ ---
  const hourBox = await firstVisible(page, [
    (p) => p.locator('[role="spinbutton"][aria-label*="hour" i], [role="spinbutton"][aria-label*="giờ" i]'),
    (p) => p.locator('input[aria-label*="time" i], input[aria-label*="thời gian" i], input[type="time"]'),
  ], 10000, 'Ô giờ');
  const isSpin = (await hourBox.getAttribute('role').catch(() => '')) === 'spinbutton';
  if (isSpin) {
    const minBox = await firstVisible(page, [(p) => p.locator('[role="spinbutton"][aria-label*="minute" i], [role="spinbutton"][aria-label*="phút" i]')], 5000, 'Ô phút');
    const ampm = await firstVisible(page, [(p) => p.locator('[role="spinbutton"][aria-label*="meridiem" i], [role="spinbutton"][aria-label*="AM" i], [role="spinbutton"][aria-label*="SA" i], [role="spinbutton"][aria-label*="buổi" i]')], 1500, '').catch(() => null);
    const h12 = ((t.h + 11) % 12) + 1;
    await hourBox.click(); await page.keyboard.type(pad2(ampm ? h12 : t.h), { delay: 30 });
    await minBox.click(); await page.keyboard.type(pad2(t.mi), { delay: 30 });
    if (ampm) {
      const cur = String(await readValue(ampm));
      const wantPM = t.h >= 12;
      const isPM = /PM|CH|chiều/i.test(cur);
      if (isPM !== wantPM) { await ampm.click(); await page.keyboard.press('ArrowUp'); await sleep(200); }
    }
    await page.keyboard.press('Tab');
    await sleep(300);
    const hv = nums(await readValue(hourBox))[0]; const mv = nums(await readValue(minBox))[0];
    const pv = ampm ? /PM|CH|chiều/i.test(String(await readValue(ampm))) : null;
    const h24 = ampm ? (hv % 12) + (pv ? 12 : 0) : hv;
    const dv = await readValue(dateIn);
    if (!dateMatches(dv, t) || h24 !== t.h || mv !== t.mi) {
      throw new StepError('Hẹn giờ', `Facebook hiển thị "${String(dv).trim()} ${hv}:${pad2(mv)}${ampm ? (pv ? ' CH' : ' SA') : ''}" khác giờ cần hẹn ${fmtParts(t)} — đã dừng, chưa đăng`);
    }
  } else {
    const typ = (await hourBox.getAttribute('type').catch(() => '')) || '';
    if (typ === 'time') await hourBox.fill(`${pad2(t.h)}:${pad2(t.mi)}`);
    else { await hourBox.click(); await page.keyboard.press('ControlOrMeta+A'); await page.keyboard.type(`${pad2(t.h)}:${pad2(t.mi)}`, { delay: 20 }); await page.keyboard.press('Tab'); }
    await sleep(300);
    const dv = await readValue(dateIn); const [hv, mv] = nums(await readValue(hourBox));
    if (!dateMatches(dv, t) || hv !== t.h || mv !== t.mi) throw new StepError('Hẹn giờ', `Facebook hiển thị "${String(dv).trim()} ${hv}:${pad2(mv)}" khác giờ cần hẹn ${fmtParts(t)} — đã dừng, chưa đăng`);
  }
  // hộp thoại tuỳ chọn (nếu có): bấm xác nhận để quay lại màn đăng
  for (const sc of scopes(page)) {
    const ok = sc.locator('[role="dialog"]').getByRole('button', { name: /^(Schedule|Lên lịch|Save|Lưu|Done|Xong|Set|Đặt)$/i }).last();
    try { if (await ok.isVisible() && await enabled(ok)) { await ok.click(); await sleep(600); break; } } catch { /* bỏ qua */ }
  }
  log(`Đã đặt giờ: ${fmtParts(t)}`);
}

// ======================= TikTok (TikTok Studio) =======================
async function tiktok(page, job, { log, dryRun, uploadTimeout }) {
  log('Mở TikTok Studio → Tải lên');
  await page.goto(URLS.tiktok(), { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(1500);
  if (await notLoggedIn(page)) throw new StepError('Đăng nhập', 'profile chưa đăng nhập TikTok — mở profile, đăng nhập rồi thử lại');
  const input = await firstAttached(page, [(p) => p.locator('input[type="file"][accept*="video"]'), (p) => p.locator('input[type="file"]')], 60000, 'Chọn video');
  log(`Tải video lên: ${job.fileName}`);
  await input.setInputFiles(job.file);
  let editor;
  try {
    editor = await firstVisible(page, [
      (p) => p.locator('[data-e2e="caption-editor"] [contenteditable="true"]'),
      (p) => p.locator('.caption-editor [contenteditable="true"], [class*="caption" i] [contenteditable="true"]'),
      (p) => p.locator('.public-DraftEditor-content'),
      (p) => p.locator('[contenteditable="true"][role="combobox"], [contenteditable="true"][role="textbox"]'),
      (p) => p.locator('[contenteditable="true"]'),
    ], 5 * 60000, 'Ô mô tả');
  } catch (e) {
    throw new StepError('Ô mô tả', `không tìm thấy sau 5 phút (video có thể chưa tải lên, hoặc TikTok đổi giao diện). Tình trạng trang: ${await diagnose(page)}`);
  }
  await dismissPopups(page);
  log('Điền mô tả');
  await fillEditable(page, editor, (job.description || job.title || '').slice(0, 4000));
  await page.keyboard.press('Escape').catch(() => {}); // đóng gợi ý hashtag
  if (job.native) await tiktokSchedule(page, job.at, log);
  log('Chờ video tải lên xong…');
  const post = await waitEnabled(page, [
    (p) => p.locator('button[data-e2e="post_video_button"]'),
    (p) => p.getByRole('button', { name: job.native ? /^(Schedule|Lên lịch|Hẹn giờ|Post|Đăng)$/i : /^(Post|Đăng)$/i }),
  ], uploadTimeout, 'Nút Đăng', () => log('…vẫn đang tải lên'));
  await dismissPopups(page);
  if (job.native) checkLead(job.at, 15 * 60000, 'TikTok'); // tải lên lâu quá => không bấm, để phần mềm tự đăng lúc tới giờ
  if (dryRun) { log(`Chạy thử: dừng trước khi bấm ${job.native ? 'Lên lịch' : 'Đăng'}`); return { dryRun: true }; }
  log(job.native ? 'Bấm Lên lịch' : 'Bấm Đăng');
  job.clicked = true;
  await post.click();
  // TikTok đôi khi hỏi lại (kiểm tra nội dung chưa xong, bản quyền nhạc…)
  await clickIfVisible(page, [(p) => p.getByRole('button', { name: /^(Post now|Đăng ngay|Continue|Tiếp tục)$/i })], 5000);
  const ok = await Promise.race([
    page.waitForURL(/tiktokstudio\/content|\/manage|creator-center\/content/i, { timeout: 180000 }).then(() => true).catch(() => false),
    page.getByText(/(video has been uploaded|has been posted|has been scheduled|đã được tải lên|đã được đăng|đã được lên lịch|Manage your posts|Quản lý bài đăng)/i).first()
      .waitFor({ timeout: 180000 }).then(() => true).catch(() => false),
  ]);
  return { confirmed: ok };
}

// ======================= YouTube (YouTube Studio) =======================
async function youtube(page, job, { log, dryRun, uploadTimeout }) {
  log('Mở YouTube Studio → Tải video lên');
  await page.goto(URLS.youtube(), { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(1500);
  if (await notLoggedIn(page, ['input[type="email"]'])) throw new StepError('Đăng nhập', 'profile chưa đăng nhập YouTube — mở profile, đăng nhập rồi thử lại');
  const input = await firstAttached(page, [(p) => p.locator('input[type="file"][name="Filedata"]'), (p) => p.locator('input[type="file"]')], 60000, 'Chọn video');
  log(`Tải video lên: ${job.fileName}`);
  await input.setInputFiles(job.file);
  const title = await firstVisible(page, [(p) => p.locator('#title-textarea #textbox'), (p) => p.locator('ytcp-social-suggestions-textbox#title-textarea [contenteditable="true"]')], 3 * 60000, 'Ô tiêu đề');
  log('Điền tiêu đề + mô tả');
  await fillEditable(page, title, job.title.slice(0, 100));
  const desc = await firstVisible(page, [(p) => p.locator('#description-textarea #textbox'), (p) => p.locator('#description-container [contenteditable="true"]')], 30000, 'Ô mô tả');
  await fillEditable(page, desc, (job.description || job.title || '').slice(0, 5000));
  const kids = await firstVisible(page, [
    (p) => p.locator('tp-yt-paper-radio-button[name="VIDEO_MADE_FOR_KIDS_NOT_MFK"]'),
    (p) => p.locator('[name="VIDEO_MADE_FOR_KIDS_NOT_MFK"]'),
  ], 30000, 'Mục "không dành cho trẻ em"');
  await kids.click();
  for (let i = 0; i < 3; i++) {
    const next = await waitEnabled(page, [(p) => p.locator('#next-button'), (p) => p.getByRole('button', { name: /^(Next|Tiếp)$/i })], 60000, 'Nút Tiếp');
    await next.click();
    await sleep(1200);
  }
  const vis = { public: 'PUBLIC', unlisted: 'UNLISTED', private: 'PRIVATE' }[job.privacy || 'public'] || 'PUBLIC';
  log(`Chế độ hiển thị: ${{ PUBLIC: 'Công khai', UNLISTED: 'Không công khai', PRIVATE: 'Riêng tư' }[vis]}`);
  const radio = await firstVisible(page, [(p) => p.locator(`tp-yt-paper-radio-button[name="${vis}"]`), (p) => p.locator(`[name="${vis}"]`)], 30000, 'Mục chế độ hiển thị');
  await radio.click();
  log('Chờ video tải lên xong…');
  const end = Date.now() + uploadTimeout;
  let lastLog = 0;
  for (;;) {
    const label = await page.locator('ytcp-video-upload-progress .progress-label, .ytcp-video-upload-progress .progress-label').first().textContent({ timeout: 2000 }).catch(() => '');
    if (!/(uploading|đang tải lên)/i.test(label || '')) break;
    if (Date.now() > end) throw new StepError('Tải lên', 'quá thời gian chờ video tải lên');
    if (Date.now() - lastLog > 30000) { lastLog = Date.now(); log(`…${String(label).trim().slice(0, 80)}`); }
    await sleep(2000);
  }
  const done = await waitEnabled(page, [(p) => p.locator('#done-button'), (p) => p.getByRole('button', { name: /^(Publish|Xuất bản|Save|Lưu)$/i })], 5 * 60000, 'Nút Xuất bản');
  if (dryRun) { log('Chạy thử: dừng trước khi bấm Xuất bản (video đã thành bản nháp trong YouTube Studio — xoá tay nếu không cần)'); return { dryRun: true }; }
  log('Bấm Xuất bản');
  job.clicked = true;
  await done.click();
  let url = '';
  const ok = await page.locator('ytcp-video-share-dialog, #share-url, a[href*="youtu.be/"], a[href*="/shorts/"]').first()
    .waitFor({ timeout: 180000 }).then(() => true).catch(() => false);
  if (ok) {
    url = await page.locator('a[href*="youtu.be/"], a[href*="/shorts/"], #share-url').first().evaluate((el) => el.href || el.textContent || '').catch(() => '');
    await clickIfVisible(page, [(p) => p.locator('ytcp-video-share-dialog #close-button'), (p) => p.getByRole('button', { name: /^(Close|Đóng)$/i })], 3000);
  }
  return { confirmed: ok, url: String(url || '').trim() };
}

// ======================= Facebook (Thước phim / Reels) =======================
async function facebook(page, job, { log, dryRun, uploadTimeout }) {
  log('Mở Facebook → Tạo thước phim');
  await page.goto(URLS.facebook(), { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(2000);
  if (await notLoggedIn(page, ['input[name="pass"]'])) throw new StepError('Đăng nhập', 'profile chưa đăng nhập Facebook — mở profile, đăng nhập rồi thử lại');
  const input = await firstAttached(page, [(p) => p.locator('input[type="file"][accept*="video"]'), (p) => p.locator('input[type="file"]')], 60000, 'Chọn video');
  log(`Tải video lên: ${job.fileName}`);
  await input.setInputFiles(job.file);
  const textboxes = [
    (p) => p.locator('div[role="textbox"][contenteditable="true"]'),
    (p) => p.locator('div[contenteditable="true"][aria-label]'),
  ];
  // Qua các bước "Tiếp" (cắt, chỉnh sửa) tới khi thấy ô mô tả.
  let box = null;
  for (let i = 0; i < 4 && !box; i++) {
    try { box = await firstVisible(page, textboxes, i === 0 ? 8000 : 5000, ''); } catch { /* chưa tới bước mô tả */ }
    if (box) break;
    const next = await waitEnabled(page, [(p) => p.getByRole('button', { name: /^(Next|Tiếp|Tiếp tục)$/i })], 3 * 60000, 'Nút Tiếp');
    await next.click();
    await sleep(1500);
  }
  if (!box) box = await firstVisible(page, textboxes, 30000, 'Ô mô tả');
  log('Điền mô tả');
  await fillEditable(page, box, (job.description || job.title || '').slice(0, 5000));
  if (job.native) await facebookSchedule(page, job.at, log);
  log('Chờ video tải lên xong…');
  const NAMES = job.native ? /^(Schedule|Lên lịch|Publish|Đăng|Share|Chia sẻ|Post)$/i : /^(Publish|Đăng|Share|Chia sẻ|Post)$/i;
  // nút Đăng/Lên lịch của màn đăng (không lấy nút trùng tên trong hộp thoại tuỳ chọn)
  const pub = await waitEnabled(page, [
    (p) => p.locator('xpath=//*[@role="button" or self::button][not(ancestor::*[@role="dialog"])]').filter({ hasText: NAMES }),
    (p) => p.getByRole('button', { name: NAMES }),
  ], uploadTimeout, 'Nút Đăng', () => log('…vẫn đang tải lên'));
  if (job.native) checkLead(job.at, 20 * 60000, 'Facebook');
  if (dryRun) { log(`Chạy thử: dừng trước khi bấm ${job.native ? 'Lên lịch' : 'Đăng'}`); return { dryRun: true }; }
  log(job.native ? 'Bấm Lên lịch' : 'Bấm Đăng');
  job.clicked = true;
  await pub.click();
  const ok = await Promise.race([
    page.getByText(/(reel is being|reel has been|reel (was|is) scheduled|thước phim (của bạn )?(đang|đã được lên lịch)|đã lên lịch|đã đăng thước phim|đã chia sẻ|is now live|đang được xử lý)/i).first()
      .waitFor({ timeout: 180000 }).then(() => true).catch(() => false),
    pub.waitFor({ state: 'detached', timeout: 180000 }).then(() => true).catch(() => false),
  ]);
  return { confirmed: ok };
}

// native: hẹn giờ ngay trên nền tảng — tải lên trước tối đa maxAhead, chậm nhất minLead trước giờ đăng; step = bước phút.
const PLATFORMS = {
  tiktok: { label: 'TikTok', run: tiktok, maxDesc: 4000, needsTitle: false, native: { minLead: 20 * 60000, maxAhead: 9.5 * 86400000, step: 5, days: 10 } },
  youtube: { label: 'YouTube', run: youtube, maxDesc: 5000, needsTitle: true, native: null },
  facebook: { label: 'Facebook', run: facebook, maxDesc: 5000, needsTitle: false, native: { minLead: 25 * 60000, maxAhead: 28 * 86400000, step: 5, days: 29 } },
};

module.exports = { PLATFORMS, StepError };
