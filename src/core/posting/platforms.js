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
  log('Chờ video tải lên xong…');
  const post = await waitEnabled(page, [
    (p) => p.locator('button[data-e2e="post_video_button"]'),
    (p) => p.getByRole('button', { name: /^(Post|Đăng)$/i }),
  ], uploadTimeout, 'Nút Đăng', () => log('…vẫn đang tải lên'));
  await dismissPopups(page);
  if (dryRun) { log('Chạy thử: dừng trước khi bấm Đăng'); return { dryRun: true }; }
  log('Bấm Đăng');
  job.clicked = true;
  await post.click();
  // TikTok đôi khi hỏi lại (kiểm tra nội dung chưa xong, bản quyền nhạc…)
  await clickIfVisible(page, [(p) => p.getByRole('button', { name: /^(Post now|Đăng ngay|Continue|Tiếp tục)$/i })], 5000);
  const ok = await Promise.race([
    page.waitForURL(/tiktokstudio\/content|\/manage|creator-center\/content/i, { timeout: 180000 }).then(() => true).catch(() => false),
    page.getByText(/(video has been uploaded|has been posted|đã được tải lên|đã được đăng|Manage your posts|Quản lý bài đăng)/i).first()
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
  log('Chờ video tải lên xong…');
  const pub = await waitEnabled(page, [(p) => p.getByRole('button', { name: /^(Publish|Đăng|Share|Chia sẻ|Post)$/i })], uploadTimeout, 'Nút Đăng', () => log('…vẫn đang tải lên'));
  if (dryRun) { log('Chạy thử: dừng trước khi bấm Đăng'); return { dryRun: true }; }
  log('Bấm Đăng');
  job.clicked = true;
  await pub.click();
  const ok = await Promise.race([
    page.getByText(/(reel is being|reel has been|thước phim (của bạn )?đang|đã đăng thước phim|đã chia sẻ|is now live|đang được xử lý)/i).first()
      .waitFor({ timeout: 180000 }).then(() => true).catch(() => false),
    pub.waitFor({ state: 'detached', timeout: 180000 }).then(() => true).catch(() => false),
  ]);
  return { confirmed: ok };
}

const PLATFORMS = {
  tiktok: { label: 'TikTok', run: tiktok, maxDesc: 4000, needsTitle: false },
  youtube: { label: 'YouTube', run: youtube, maxDesc: 5000, needsTitle: true },
  facebook: { label: 'Facebook', run: facebook, maxDesc: 5000, needsTitle: false },
};

module.exports = { PLATFORMS, StepError };
