'use strict';
// Kiểm thử "Đăng video theo lịch" với Chrome thật headless + 3 trang GIẢ LẬP TikTok Studio / YouTube Studio / Facebook Reels
// (cùng cấu trúc phần tử mà kịch bản tìm). Không chạm tới nền tảng thật.
const os = require('os');
const fs = require('fs');
const path = require('path');
const http = require('http');
const assert = require('assert');
const { createApp, listen } = require('../src/server');
const { parseDescription } = require('../src/core/posting');

const results = [];
const step = async (name, fn) => {
  try { await fn(); results.push(['OK  ', name]); console.log('OK   ', name); }
  catch (e) { results.push(['FAIL', name]); console.log('FAIL ', name, '\n     ', e.stack || e.message); process.exitCode = 1; }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ----- trang giả lập -----
const posted = [];
const head = '<!doctype html><html><head><meta charset="utf-8"><title>gia lap</title></head><body>';
const rec = (platform) => `fetch('/posted',{method:'POST',body:JSON.stringify(Object.assign({platform:'${platform}'},window.__rec()))})`;
// TikTok: trình soạn bài trong iframe, có hộp thoại chen ngang, ô mô tả (giống Draft.js) bỏ qua chữ dán không kèm phím
const TIKTOK = `${head}<h1>TikTok Studio</h1><iframe src="/tiktok/frame" style="width:900px;height:600px"></iframe></body></html>`;
const TIKTOK_FRAME = `${head}
<h1>Tải video lên</h1><input type="file" accept="video/*" id="f">
<div role="dialog" id="pop" hidden><p>Bật kiểm tra nội dung tự động?</p><button id="pc">Huỷ</button><button>Bật</button></div>
<div id="ed" hidden><div data-e2e="caption-editor"><div class="public-DraftEditor-content" contenteditable="true" id="cap"></div></div>
<button data-e2e="post_video_button" id="post" disabled>Đăng</button></div>
<script>
f.onchange=()=>{ed.hidden=false;pop.hidden=false;cap.textContent=f.files[0].name.replace(/\\.[^.]+$/,'');setTimeout(()=>post.disabled=false,900)};
pc.onclick=()=>{pop.hidden=true};
let kd=0; cap.addEventListener('keydown',()=>{kd=Date.now()}); cap.addEventListener('beforeinput',(e)=>{ if(e.inputType==='insertText'&&Date.now()-kd>50) e.preventDefault(); });
window.__rec=()=>({caption:cap.innerText,file:f.files[0].name});
post.onclick=()=>{ if(!pop.hidden) return; ${rec('tiktok')}.then(()=>top.location.href='/tiktokstudio/content')};
</script></body></html>`;
const YOUTUBE = `${head}
<input type="file" name="Filedata" id="f">
<div id="dlg" hidden>
 <div id="title-textarea"><div id="textbox" contenteditable="true"></div></div>
 <div id="description-textarea"><div id="textbox" contenteditable="true"></div></div>
 <tp-yt-paper-radio-button name="VIDEO_MADE_FOR_KIDS_MFK" tabindex="0">Có</tp-yt-paper-radio-button>
 <tp-yt-paper-radio-button name="VIDEO_MADE_FOR_KIDS_NOT_MFK" tabindex="0" id="nk">Không, nội dung này không dành cho trẻ em</tp-yt-paper-radio-button>
 <div id="vis" hidden>
  <tp-yt-paper-radio-button name="PRIVATE" tabindex="0">Riêng tư</tp-yt-paper-radio-button>
  <tp-yt-paper-radio-button name="UNLISTED" tabindex="0">Không công khai</tp-yt-paper-radio-button>
  <tp-yt-paper-radio-button name="PUBLIC" tabindex="0">Công khai</tp-yt-paper-radio-button>
 </div>
 <ytcp-video-upload-progress><span class="progress-label" id="prog">Uploading 10%</span></ytcp-video-upload-progress>
 <button id="next-button">Tiếp</button><button id="done-button" hidden>Xuất bản</button>
</div>
<script>
let stepN=0, kids=null, vis=null;
document.querySelectorAll('tp-yt-paper-radio-button').forEach(r=>r.onclick=()=>{ if(r.getAttribute('name').startsWith('VIDEO_'))kids=r.getAttribute('name'); else vis=r.getAttribute('name'); });
f.onchange=()=>{dlg.hidden=false;document.querySelector('#title-textarea #textbox').textContent=f.files[0].name;setTimeout(()=>prog.textContent='Upload complete … Processing',1500)};
document.getElementById('next-button').onclick=()=>{ if(++stepN>=3){document.getElementById('next-button').hidden=true;vis_show();} };
function vis_show(){document.getElementById('vis').hidden=false;document.getElementById('done-button').hidden=false;}
window.__rec=()=>({title:document.querySelector('#title-textarea #textbox').innerText,desc:document.querySelector('#description-textarea #textbox').innerText,kids,vis,steps:stepN,uploaded:!/Uploading/.test(prog.textContent)});
document.getElementById('done-button').onclick=()=>{${rec('youtube')}.then(()=>{const d=document.createElement('ytcp-video-share-dialog');d.innerHTML='<a href="https://youtu.be/abc123">https://youtu.be/abc123</a>';document.body.append(d)})};
</script></body></html>`;
const FACEBOOK = `${head}
<input type="file" accept="video/*,video/mp4" id="f">
<div id="s1" hidden><div role="button" tabindex="0" id="n1">Tiếp</div></div>
<div id="s2" hidden><div role="button" tabindex="0" id="n2">Tiếp</div></div>
<div id="s3" hidden><div role="textbox" contenteditable="true" aria-label="Mô tả thước phim" id="tb"></div>
<div role="button" tabindex="0" id="pub" aria-disabled="true">Đăng</div></div>
<script>
f.onchange=()=>{s1.hidden=false;setTimeout(()=>pub.setAttribute('aria-disabled','false'),1200)};
n1.onclick=()=>{s1.hidden=true;s2.hidden=false};
n2.onclick=()=>{s2.hidden=true;s3.hidden=false};
window.__rec=()=>({caption:tb.innerText,file:f.files[0].name});
pub.onclick=()=>{ if(pub.getAttribute('aria-disabled')==='true')return; ${rec('facebook')}.then(()=>{s3.innerHTML='<p>Thước phim của bạn đang được xử lý</p>'})};
</script></body></html>`;

(async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lapb-post-'));
  const vids = fs.mkdtempSync(path.join(os.tmpdir(), 'lapb-vids-'));
  const site = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      if (req.url === '/posted') { posted.push(JSON.parse(body)); return res.end('{}'); }
      if (req.url.startsWith('/tiktok/upload')) return res.end(TIKTOK);
      if (req.url.startsWith('/tiktok/frame')) return res.end(TIKTOK_FRAME);
      if (req.url.startsWith('/tiktokstudio/content')) return res.end(`${head}<h1>Manage your posts</h1>`);
      if (req.url.startsWith('/youtube')) return res.end(YOUTUBE);
      if (req.url.startsWith('/facebook')) return res.end(FACEBOOK);
      if (req.url.startsWith('/login')) return res.end(`${head}<input type="email" name="email"><input type="password" name="pass">`);
      res.statusCode = 404; res.end('404');
    });
  });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  const S = `http://127.0.0.1:${site.address().port}`;
  process.env.LAPB_POST_TIKTOK_URL = `${S}/tiktok/upload`;
  process.env.LAPB_POST_YOUTUBE_URL = `${S}/youtube`;
  process.env.LAPB_POST_FACEBOOK_URL = `${S}/facebook`;

  const { app, launcher, token, posting } = await createApp({ dataDir, headless: true });
  posting.stop(); // test tự gọi tick()
  const srv = await listen(app, { port: 0 });
  const base = `http://127.0.0.1:${srv.address().port}/api`;
  const call = async (method, p, b) => {
    const r = await fetch(base + p, { method, headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: b ? JSON.stringify(b) : undefined });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { const e = new Error(`${r.status} ${j.error}`); e.status = r.status; throw e; }
    return j;
  };
  const job = async (id) => (await call('GET', '/posting')).jobs.find((j) => j.id === id);
  const waitJob = async (id, cond, ms = 60000) => {
    const end = Date.now() + ms;
    for (;;) {
      const j = await job(id);
      if (j && cond(j)) return j;
      if (Date.now() > end) throw new Error(`Hết giờ chờ, trạng thái ${j && j.status}: ${JSON.stringify(j && j.log.slice(-4))}`);
      await sleep(250);
    }
  };

  await step('Đọc file mô tả: tiêu đề, giờ đăng, dòng ---, BOM, CRLF', async () => {
    const m = parseDescription('﻿Tiêu đề: Video số 1\r\nGiờ đăng: 2030-01-02 19:30\r\n---\r\nDòng 1 #shop\r\nDòng 2\r\n');
    assert.strictEqual(m.title, 'Video số 1');
    assert.strictEqual(m.at.getFullYear(), 2030); assert.strictEqual(m.at.getHours(), 19); assert.strictEqual(m.at.getMinutes(), 30);
    assert.strictEqual(m.description, 'Dòng 1 #shop\nDòng 2');
    assert.strictEqual(parseDescription('Chỉ có mô tả\n#a').description, 'Chỉ có mô tả\n#a');
    assert.strictEqual(parseDescription('Giờ đăng: 02/01/2030 08:05\nabc').at.getMonth(), 0);
    assert.throws(() => parseDescription('Giờ đăng: mai nhé\nabc'), /không đúng dạng/);
  });

  // thư mục video
  fs.writeFileSync(path.join(vids, 'a1.mp4'), Buffer.alloc(2048, 1));
  fs.writeFileSync(path.join(vids, 'a1.txt'), 'Tiêu đề: Clip A1\n---\nMô tả A1 #sale #shop');
  fs.writeFileSync(path.join(vids, 'a2.mp4'), Buffer.alloc(3072, 2));
  fs.writeFileSync(path.join(vids, 'a2.txt'), 'Giờ đăng: 2031-05-06 07:45\nMô tả A2');
  fs.writeFileSync(path.join(vids, 'a3.mov'), Buffer.alloc(1024, 3)); // không có file mô tả
  fs.writeFileSync(path.join(vids, 'ghichu.txt'), 'không phải video');

  let p1; let p2; let chT; let chY; let chF;
  await step('Kênh: kiểm tra dữ liệu (profile, nền tảng, thư mục, khung giờ)', async () => {
    p1 = await call('POST', '/profiles', { name: 'Shop A' });
    p2 = await call('POST', '/profiles', { name: 'Shop B' });
    await assert.rejects(call('POST', '/posting/channels', { name: 'x', profileId: p1.id, platform: 'instagram', folder: vids, slots: '08:00' }), /TikTok, Facebook hoặc YouTube/);
    await assert.rejects(call('POST', '/posting/channels', { name: 'x', profileId: p1.id, platform: 'tiktok', folder: path.join(vids, 'khong-co'), slots: '08:00' }), /Không thấy thư mục/);
    await assert.rejects(call('POST', '/posting/channels', { name: 'x', profileId: p1.id, platform: 'tiktok', folder: 'video', slots: '08:00' }), /đường dẫn đầy đủ/);
    await assert.rejects(call('POST', '/posting/channels', { name: 'x', profileId: p1.id, platform: 'tiktok', folder: vids, slots: '25:00' }), /HH:MM/);
    await assert.rejects(call('POST', '/posting/channels', { name: 'x', profileId: 'ffffffffffff', platform: 'tiktok', folder: vids, slots: '08:00' }), /Chọn profile/);
    chT = await call('POST', '/posting/channels', { name: 'TikTok A', profileId: p1.id, platform: 'tiktok', folder: vids, slots: '19:30, 8:00' });
    assert.deepStrictEqual(chT.slots, ['08:00', '19:30']);
    chY = await call('POST', '/posting/channels', { name: 'YouTube A', profileId: p1.id, platform: 'youtube', folder: vids, slots: ['09:00'], privacy: 'unlisted' });
    chF = await call('POST', '/posting/channels', { name: 'Facebook B', profileId: p2.id, platform: 'facebook', folder: vids, slots: ['10:00'] });
    const o = await call('GET', '/posting');
    assert.strictEqual(o.channels.length, 3);
    assert.strictEqual(o.channels[0].profileName, 'Shop A');
  });

  let scan;
  await step('Quét thư mục: chỉ lấy video, ghép file mô tả, xếp khung giờ trống, giờ trong file', async () => {
    scan = await call('POST', `/posting/channels/${chT.id}/scan`);
    assert.deepStrictEqual(scan.items.map((x) => x.fileName), ['a1.mp4', 'a2.mp4', 'a3.mov']);
    const [a1, a2, a3] = scan.items;
    assert.strictEqual(a1.title, 'Clip A1');
    assert.strictEqual(a1.description, 'Mô tả A1 #sale #shop');
    assert.ok(a2.fixedTime);
    assert.strictEqual(new Date(a2.at).getFullYear(), 2031);
    assert.match(a3.warn, /Không có file mô tả.*dùng tiêu đề/);
    assert.strictEqual(a3.description, 'a3', 'không có mô tả => lấy tiêu đề (tên file)');
    assert.ok(a3.descFromTitle);
    // a1, a3 vào 2 khung giờ trống liên tiếp, đều trong tương lai, đúng giờ khung
    const t1 = new Date(a1.at); const t3 = new Date(a3.at);
    assert.ok(t1 > Date.now() && t3 > t1);
    for (const t of [t1, t3]) assert.ok(['08:00', '19:30'].includes(`${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`));
  });

  await step('Lên lịch: không trùng video, chặn file ngoài thư mục kênh', async () => {
    await assert.rejects(call('POST', `/posting/channels/${chT.id}/schedule`, { items: [{ file: path.join(os.tmpdir(), 'x.mp4'), at: new Date().toISOString() }] }), /thư mục của kênh/);
    await assert.rejects(call('POST', `/posting/channels/${chT.id}/schedule`, { items: [{ file: path.join(vids, 'ghichu.txt'), at: new Date().toISOString() }] }), /Không phải file video/);
    const r = await call('POST', `/posting/channels/${chT.id}/schedule`, { items: scan.items });
    assert.strictEqual(r.created, 3);
    const again = await call('POST', `/posting/channels/${chT.id}/schedule`, { items: scan.items });
    assert.strictEqual(again.created, 0, 'quét + lên lịch lại không tạo trùng');
    const s2 = await call('POST', `/posting/channels/${chT.id}/scan`);
    assert.ok(s2.items.every((x) => x.existing && x.existing.status === 'scheduled'));
  });

  const jobsOf = async (cid) => (await call('GET', '/posting')).jobs.filter((j) => j.channelId === cid);
  await step('Chạy thử TikTok: đủ các bước, dừng trước nút Đăng, không đăng gì', async () => {
    const [a1] = await jobsOf(chT.id);
    await call('POST', `/posting/jobs/${a1.id}/run`, { dryRun: true });
    const j = await waitJob(a1.id, (x) => x.status !== 'running' && x.lastDryRun);
    assert.strictEqual(j.status, 'scheduled', JSON.stringify(j.log));
    assert.strictEqual(posted.length, 0);
    assert.ok(j.log.some((l) => /dừng trước khi bấm Đăng/.test(l.text)));
    assert.ok(j.hasShot, 'có ảnh chụp màn hình');
    const r = await fetch(`${base}/posting/jobs/${a1.id}/shot`, { headers: { Authorization: `Bearer ${token}` } });
    assert.strictEqual(r.headers.get('content-type'), 'image/jpeg');
  });

  await step('Tới giờ: tự đăng TikTok — trình soạn trong iframe, đóng hộp thoại chen ngang, ô mô tả không nhận chữ dán => gõ phím', async () => {
    const [a1] = await jobsOf(chT.id);
    await call('PUT', `/posting/jobs/${a1.id}`, { at: new Date(Date.now() - 1000).toISOString() });
    posting.tick();
    const j = await waitJob(a1.id, (x) => x.status === 'done' || x.status === 'failed');
    assert.strictEqual(j.status, 'done', JSON.stringify(j.log));
    assert.ok(j.confirmed);
    const p = posted.find((x) => x.platform === 'tiktok');
    assert.strictEqual(p.caption, 'Mô tả A1 #sale #shop');
    assert.strictEqual(p.file, 'a1.mp4');
    assert.strictEqual(launcher.status(p1.id), null, 'tự mở profile thì đăng xong tự đóng');
  });

  await step('YouTube: tiêu đề, mô tả, không dành cho trẻ em, 3 lần Tiếp, chờ tải xong, chế độ Không công khai, lấy link', async () => {
    const r = await call('POST', `/posting/channels/${chY.id}/schedule`, { items: [{ file: path.join(vids, 'a1.mp4'), title: 'Clip A1', description: 'Mô tả YT\nDòng 2', at: new Date(Date.now() - 1000).toISOString() }] });
    assert.strictEqual(r.created, 1);
    const [y] = await jobsOf(chY.id);
    posting.tick();
    const j = await waitJob(y.id, (x) => x.status === 'done' || x.status === 'failed');
    assert.strictEqual(j.status, 'done', JSON.stringify(j.log));
    const p = posted.find((x) => x.platform === 'youtube');
    assert.strictEqual(p.title, 'Clip A1');
    assert.strictEqual(p.desc, 'Mô tả YT\nDòng 2');
    assert.strictEqual(p.kids, 'VIDEO_MADE_FOR_KIDS_NOT_MFK');
    assert.strictEqual(p.vis, 'UNLISTED');
    assert.strictEqual(p.steps, 3);
    assert.ok(p.uploaded, 'chờ tải lên xong mới bấm Xuất bản');
    assert.strictEqual(j.url, 'https://youtu.be/abc123');
  });

  await step('Facebook + nhiều profile cùng lúc: 2 profile đăng song song, 1 profile không chạy 2 việc một lúc', async () => {
    await call('PUT', '/posting/settings', { concurrency: 3 });
    const past = new Date(Date.now() - 1000).toISOString();
    await call('POST', `/posting/channels/${chF.id}/schedule`, { items: [{ file: path.join(vids, 'a2.mp4'), description: 'Mô tả FB', at: past }] });
    const t = await jobsOf(chT.id);
    const a2 = t.find((x) => x.fileName === 'a2.mp4'); const a3 = t.find((x) => x.fileName === 'a3.mov');
    await call('PUT', `/posting/jobs/${a2.id}`, { at: past });
    await call('PUT', `/posting/jobs/${a3.id}`, { at: past });
    posting.tick();
    const [f] = await jobsOf(chF.id);
    // cùng lúc: profile B (Facebook) + đúng 1 việc của profile A
    await sleep(300);
    const running = (await call('GET', '/posting')).jobs.filter((x) => x.status === 'running');
    assert.strictEqual(running.length, 2, running.map((x) => x.fileName).join(','));
    assert.deepStrictEqual(new Set(running.map((x) => x.profileId)).size, 2);
    await assert.rejects(call('POST', `/posting/jobs/${running.find((x) => x.profileId === p1.id).id === a2.id ? a3.id : a2.id}/run`, {}), (e) => e.status === 409);
    const jf = await waitJob(f.id, (x) => x.status === 'done' || x.status === 'failed');
    assert.strictEqual(jf.status, 'done', JSON.stringify(jf.log));
    assert.strictEqual(posted.find((x) => x.platform === 'facebook').caption, 'Mô tả FB');
    await waitJob(running.find((x) => x.profileId === p1.id).id, (x) => x.status === 'done');
    posting.tick(); // việc còn lại của profile A
    const rest = (await jobsOf(chT.id)).find((x) => x.status !== 'done');
    const jr = await waitJob(rest.id, (x) => x.status === 'done' || x.status === 'failed');
    assert.strictEqual(jr.status, 'done', JSON.stringify(jr.log));
    assert.strictEqual(posted.filter((x) => x.platform === 'tiktok').length, 3);
    const a3post = posted.find((x) => x.file === 'a3.mov');
    assert.strictEqual(a3post.caption.trim(), 'a3', 'không có file mô tả => dùng tiêu đề video làm mô tả');
  });

  await step('Đã đăng thì không đăng lại; lỡ giờ quá lâu => "Lỡ giờ", không tự đăng', async () => {
    const [done] = await jobsOf(chT.id);
    await assert.rejects(call('POST', `/posting/jobs/${done.id}/run`, {}), /đã đăng rồi/);
    fs.writeFileSync(path.join(vids, 'b1.mp4'), Buffer.alloc(4096, 4));
    await call('POST', `/posting/channels/${chT.id}/schedule`, { items: [{ file: path.join(vids, 'b1.mp4'), description: 'b1', at: new Date(Date.now() - 5 * 3600e3).toISOString() }] });
    posting.tick();
    const b1 = (await jobsOf(chT.id)).find((x) => x.fileName === 'b1.mp4');
    assert.strictEqual(b1.status, 'missed');
    assert.match(b1.error, /Lỡ giờ/);
  });

  await step('Chưa đăng nhập => báo rõ, tự thử lại 1 lần sau 10 phút; lần 2 vẫn lỗi => Lỗi', async () => {
    process.env.LAPB_POST_TIKTOK_URL = `${S}/login`;
    const b1 = (await jobsOf(chT.id)).find((x) => x.fileName === 'b1.mp4');
    await call('POST', `/posting/jobs/${b1.id}/run`, {});
    let j = await waitJob(b1.id, (x) => x.status !== 'running' && x.attempts === 1);
    assert.strictEqual(j.status, 'scheduled');
    assert.match(j.error, /chưa đăng nhập TikTok.*tự thử lại/);
    assert.ok(Date.parse(j.at) - Date.now() > 9 * 60000);
    await call('POST', `/posting/jobs/${b1.id}/run`, {});
    j = await waitJob(b1.id, (x) => x.status !== 'running' && x.attempts === 2);
    assert.strictEqual(j.status, 'failed');
    process.env.LAPB_POST_TIKTOK_URL = `${S}/tiktok/upload`;
  });

  await step('Huỷ, xoá việc; xoá kênh giữ lịch sử đã đăng; tạm dừng kênh thì không chạy', async () => {
    const b1 = (await jobsOf(chT.id)).find((x) => x.fileName === 'b1.mp4');
    await call('POST', `/posting/jobs/${b1.id}/cancel`);
    assert.strictEqual((await job(b1.id)).status, 'cancelled');
    await call('DELETE', `/posting/jobs/${b1.id}`);
    assert.strictEqual(await job(b1.id), undefined);
    fs.writeFileSync(path.join(vids, 'c1.mp4'), Buffer.alloc(5000, 5));
    await call('PUT', `/posting/channels/${chF.id}`, { enabled: false });
    await call('POST', `/posting/channels/${chF.id}/schedule`, { items: [{ file: path.join(vids, 'c1.mp4'), at: new Date(Date.now() - 1000).toISOString() }] });
    posting.tick();
    await sleep(300);
    const c1 = (await jobsOf(chF.id)).find((x) => x.fileName === 'c1.mp4');
    assert.strictEqual(c1.status, 'scheduled', 'kênh tạm dừng không chạy');
    await call('DELETE', `/posting/channels/${chF.id}`);
    const left = (await call('GET', '/posting')).jobs.filter((x) => x.channelId === chF.id);
    assert.deepStrictEqual(left.map((x) => x.status), ['done'], 'chỉ giữ việc đã đăng');
    assert.strictEqual(left[0].channelName, '(đã xoá kênh)');
  });

  await step('Phần mềm tắt giữa lúc đăng => không tự đăng lại (chuyển sang Lỗi)', async () => {
    const { PostingManager } = require('../src/core/posting');
    const st = launcher.store.getSetting('posting');
    const j = st.jobs.find((x) => x.status === 'done');
    j.status = 'running';
    launcher.store.setSetting('posting', st);
    const pm = new PostingManager({ store: launcher.store, launcher, dataDir });
    const after = pm.overview().jobs.find((x) => x.id === j.id);
    assert.strictEqual(after.status, 'failed');
    assert.match(after.error, /bị tắt giữa lúc đang đăng/);
  });

  await step('API: id sai dạng => 400, cần token', async () => {
    await assert.rejects(call('POST', '/posting/jobs/../run', {}), (e) => e.status === 400 || e.status === 404);
    await assert.rejects(call('PUT', '/posting/channels/zz', {}), (e) => e.status === 400);
    const r = await fetch(`${base}/posting`);
    assert.strictEqual(r.status, 401);
    await assert.rejects(call('POST', '/pick-folder'), (e) => e.status === 501);
  });

  await launcher.stopAll();
  srv.close(); site.close();
  fs.rmSync(vids, { recursive: true, force: true });
  const ok = results.filter((r) => r[0] === 'OK  ').length;
  console.log(`\n${ok}/${results.length} bước đạt`);
  process.exit(process.exitCode || 0);
})().catch((e) => { console.error(e); process.exit(1); });
