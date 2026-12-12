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
<div>Thời điểm đăng: <label><input type="radio" name="when" value="now" checked id="rNow">Bây giờ</label>
 <label><input type="radio" name="when" value="schedule" id="rSch">Lên lịch</label></div>
<div id="sch" class="css-1q2w3e" hidden>
 <div class="css-dt9" id="dp" role="button"><svg width="12" height="12"><rect width="12" height="12"/></svg><span class="css-ell" id="dv"></span><svg width="8" height="8"><path d="M0 0"/></svg></div>
 <div class="css-tm4" id="tp" role="button"><svg width="12" height="12"><circle r="5"/></svg><span id="tv"></span><svg width="8" height="8"><path d="M0 0"/></svg></div>
 <div class="css-tz7"><span id="tzv"></span></div>
 <div class="css-pop1" id="cal" hidden><div class="css-hd"><button class="css-b1" id="prev"><svg width="10" height="10"><path d="M0 0"/></svg></button><span id="mt"></span><button class="css-b1" id="next"><svg width="10" height="10"><path d="M0 0"/></svg></button></div>
  <div class="css-wk"><span>T2</span><span>T3</span><span>T4</span><span>T5</span><span>T6</span><span>T7</span><span>CN</span></div><div class="css-grid" id="days"></div></div>
 <div class="css-pop2" id="tpc" hidden><div class="css-col" id="hrs" style="height:120px;overflow:auto"></div><div class="css-col" id="mins" style="height:120px;overflow:auto"></div></div>
</div>
<div class="css-dur">00:15</div>
<button data-e2e="post_video_button" id="post" disabled>Đăng</button></div>
<script>
const p2=(n)=>String(n).padStart(2,'0');
let now=new Date(+(new URLSearchParams(location.search).get("now"))||Date.now()), view=new Date(now.getFullYear(),now.getMonth(),1), sel={y:now.getFullYear(),m:now.getMonth()+1,d:now.getDate(),h:now.getHours(),mi:0};
const show=()=>{dv.textContent=sel.d+' tháng '+sel.m+', '+sel.y;tv.textContent=p2(sel.h)+':'+p2(sel.mi)};
{const o=-new Date().getTimezoneOffset();tzv.textContent='(GMT'+(o>=0?'+':'-')+Math.floor(Math.abs(o)/60)+(Math.abs(o)%60?':'+p2(Math.abs(o)%60):'')+') Giờ địa phương'}
rSch.onchange=()=>{sch.hidden=false;post.textContent='Lên lịch';show()}; rNow.onchange=()=>{sch.hidden=true;post.textContent='Đăng'};
const today0=new Date(now.getFullYear(),now.getMonth(),now.getDate()), maxD=new Date(today0.getTime()+10*864e5);
function cell(t,ok,fn){const sp=document.createElement('div');sp.className='css-c'+(ok?'':' css-x');if(!ok)sp.setAttribute('aria-disabled','true');const i=document.createElement('span');i.textContent=t;sp.append(i);sp.onclick=()=>{if(ok)fn()};days.append(sp)}
function drawCal(){mt.textContent='Tháng '+(view.getMonth()+1)+' '+view.getFullYear();days.innerHTML='';
 const lead=(new Date(view.getFullYear(),view.getMonth(),1).getDay()+6)%7, prevN=new Date(view.getFullYear(),view.getMonth(),0).getDate();
 for(let i=lead;i>0;i--)cell(prevN-i+1,false);
 const n=new Date(view.getFullYear(),view.getMonth()+1,0).getDate();
 for(let d=1;d<=n;d++){const dt=new Date(view.getFullYear(),view.getMonth(),d);const ok=dt>=today0&&dt<=maxD;cell(d,ok,()=>{sel.y=dt.getFullYear();sel.m=dt.getMonth()+1;sel.d=d;cal.hidden=true;show()})}
 for(let d=1;(lead+n+d-1)%7;d++)cell(d,false)}
dp.onclick=()=>{cal.hidden=false;drawCal()}; next.onclick=()=>{view=new Date(view.getFullYear(),view.getMonth()+1,1);drawCal()}; prev.onclick=()=>{view=new Date(view.getFullYear(),view.getMonth()-1,1);drawCal()};
for(let h=0;h<24;h++){const e=document.createElement('div');e.className='css-o';e.textContent=p2(h);e.onclick=()=>{sel.h=h;show()};hrs.append(e)}
for(let m=0;m<60;m+=5){const e=document.createElement('div');e.className='css-o';e.textContent=p2(m);e.onclick=()=>{sel.mi=m;show()};mins.append(e)}
tp.onclick=()=>{tpc.hidden=!tpc.hidden}; document.addEventListener('keydown',e=>{if(e.key==='Escape')tpc.hidden=true});
f.onchange=()=>{ed.hidden=false;pop.hidden=false;cap.textContent=f.files[0].name.replace(/\\.[^.]+$/,'');setTimeout(()=>post.disabled=false,900)};
pc.onclick=()=>{pop.hidden=true};
let kd=0; cap.addEventListener('keydown',()=>{kd=Date.now()}); cap.addEventListener('beforeinput',(e)=>{ if(e.inputType==='insertText'&&Date.now()-kd>50) e.preventDefault(); });
window.__rec=()=>({caption:cap.innerText,file:f.files[0].name,scheduled:rSch.checked?new Date(sel.y,sel.m-1,sel.d,sel.h,sel.mi).toISOString():null});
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
<div role="button" tabindex="0" id="opts">Tùy chọn lên lịch</div>
<div role="button" tabindex="0" id="pub" aria-disabled="true">Đăng</div></div>
<div role="dialog" id="dlg" hidden>
 <div role="radio" aria-checked="true" tabindex="0" id="rn">Đăng ngay</div><div role="radio" aria-checked="false" tabindex="0" id="rs">Lên lịch</div>
 <div id="fwhen" hidden><input id="fd" placeholder="dd/mm/yyyy" aria-label="Ngày">
  <div role="spinbutton" tabindex="0" aria-label="giờ" id="sh">12</div>:<div role="spinbutton" tabindex="0" aria-label="phút" id="sm">00</div>
  <div role="spinbutton" tabindex="0" aria-label="buổi SA/CH" id="sp">SA</div></div>
 <div role="button" tabindex="0" id="dok">Lên lịch</div>
</div>
<script>
let fsch=false;
opts.onclick=()=>{dlg.hidden=false}; rs.onclick=()=>{rs.setAttribute('aria-checked','true');rn.setAttribute('aria-checked','false');document.getElementById('fwhen').hidden=false};
for(const el of [sh,sm]){let buf='';el.addEventListener('focus',()=>{buf=''});el.addEventListener('keydown',e=>{if(/^\\d$/.test(e.key)){buf=(buf+e.key).slice(-2);el.textContent=buf.padStart(2,'0');e.preventDefault()}})}
sp.addEventListener('keydown',e=>{if(e.key==='ArrowUp'||e.key==='ArrowDown'){sp.textContent=sp.textContent==='SA'?'CH':'SA';e.preventDefault()}});
dok.onclick=()=>{fsch=rs.getAttribute('aria-checked')==='true';dlg.hidden=true;if(fsch)pub.textContent='Lên lịch'};
const fsIso=()=>{const [d,m,y]=fd.value.split('/').map(Number);let h=+sh.textContent%12;if(sp.textContent==='CH')h+=12;return new Date(y,m-1,d,h,+sm.textContent).toISOString()};
f.onchange=()=>{s1.hidden=false;setTimeout(()=>pub.setAttribute('aria-disabled','false'),1200)};
n1.onclick=()=>{s1.hidden=true;s2.hidden=false};
n2.onclick=()=>{s2.hidden=true;s3.hidden=false};
window.__rec=()=>({caption:tb.innerText,file:f.files[0].name,scheduled:fsch?fsIso():null});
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
    chT = await call('POST', '/posting/channels', { name: 'TikTok A', profileId: p1.id, platform: 'tiktok', folder: vids, slots: '19:30, 8:00', mode: 'app' });
    assert.strictEqual(chT.mode, 'app');
    assert.deepStrictEqual(chT.slots, ['08:00', '19:30']);
    chY = await call('POST', '/posting/channels', { name: 'YouTube A', profileId: p1.id, platform: 'youtube', folder: vids, slots: ['09:00'], privacy: 'unlisted' });
    chF = await call('POST', '/posting/channels', { name: 'Facebook B', profileId: p2.id, platform: 'facebook', folder: vids, slots: ['10:00'], mode: 'app' });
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
    assert.strictEqual(j.at, b1.at, 'thử lại không đổi giờ đăng');
    assert.ok(Date.parse(j.runAfter) - Date.now() > 9 * 60000, 'hẹn lần chạy lại sau ~10 phút');
    await call('POST', `/posting/jobs/${b1.id}/run`, {});
    j = await waitJob(b1.id, (x) => x.status !== 'running' && x.attempts === 2);
    assert.strictEqual(j.status, 'failed');
    process.env.LAPB_POST_TIKTOK_URL = `${S}/tiktok/upload`;
  });

  const { PostingManager: PM } = require('../src/core/posting');
  await step('Quyết định chạy: hẹn giờ trên nền tảng tải lên trong 10 ngày trước giờ đăng; quá sát => tự đăng lúc tới giờ', async () => {
    const now = Date.now(); const H = 3600e3; const D = 86400e3;
    const n = (dt) => PM.plan({ mode: 'native', platform: 'tiktok', at: new Date(now + dt).toISOString() }, now, 180);
    assert.deepStrictEqual(n(11 * D), { due: false }, 'xa hơn 10 ngày: chờ');
    assert.deepStrictEqual(n(9 * D), { due: true, native: true });
    assert.deepStrictEqual(n(H), { due: true, native: true });
    assert.deepStrictEqual(n(10 * 60e3), { due: false }, 'còn 10 phút: không kịp hẹn, chờ tới giờ');
    assert.deepStrictEqual(n(-60e3), { due: true, native: false }, 'tới giờ mà chưa tải lên: tự đăng luôn');
    assert.deepStrictEqual(n(-5 * H), { missed: true });
    const fb = PM.plan({ mode: 'native', platform: 'facebook', at: new Date(now + 20 * D).toISOString() }, now, 180);
    assert.deepStrictEqual(fb, { due: true, native: true }, 'Facebook hẹn trước được tới 28 ngày');
    assert.deepStrictEqual(PM.plan({ mode: 'app', platform: 'tiktok', at: new Date(now + H).toISOString() }, now, 180), { due: false });
    assert.deepStrictEqual(PM.plan({ mode: 'native', platform: 'tiktok', at: new Date(now + H).toISOString(), runAfter: new Date(now + 60e3).toISOString() }, now, 180), { due: false }, 'đang chờ thử lại');
  });

  const p3 = await call('POST', '/profiles', { name: 'Shop C' });
  const p4 = await call('POST', '/profiles', { name: 'Shop D' });
  const nv = fs.mkdtempSync(path.join(os.tmpdir(), 'lapb-nv-'));
  for (let i = 1; i <= 8; i++) fs.writeFileSync(path.join(nv, `n${i}.mp4`), Buffer.alloc(1000 + i, i));
  let chNT; let chNF;
  await step('Kênh hẹn giờ: TikTok/Facebook mặc định hẹn giờ trên nền tảng, YouTube luôn là phần mềm tự đăng', async () => {
    chNT = await call('POST', '/posting/channels', { name: 'TT hẹn', profileId: p3.id, platform: 'tiktok', folder: nv, slots: '20:00' });
    assert.strictEqual(chNT.mode, 'native');
    chNF = await call('POST', '/posting/channels', { name: 'FB hẹn', profileId: p4.id, platform: 'facebook', folder: nv, slots: '21:00', mode: 'native' });
    assert.strictEqual(chNF.mode, 'native');
    const y = await call('POST', '/posting/channels', { name: 'YT', profileId: p3.id, platform: 'youtube', folder: nv, slots: '09:00', mode: 'native' });
    assert.strictEqual(y.mode, 'app');
    await call('DELETE', `/posting/channels/${y.id}`);
  });

  const at5 = (ms) => new Date(Math.ceil(ms / 300000) * 300000).toISOString();
  await step('TikTok hẹn giờ: tải lên ngay, chọn Lên lịch, chọn ngày + giờ (bước 5 phút), đọc lại đúng rồi mới bấm', async () => {
    const at = at5(Date.now() + 2 * 86400e3 + 3 * 3600e3); // 2 ngày nữa => lịch phải chọn đúng ngày (có thể sang tháng sau)
    await call('POST', `/posting/channels/${chNT.id}/schedule`, { items: [{ file: path.join(nv, 'n1.mp4'), description: 'hẹn TT', at }] });
    const [j0] = await jobsOf(chNT.id);
    assert.strictEqual(j0.mode, 'native');
    posting.tick();
    const j = await waitJob(j0.id, (x) => x.status === 'done' || x.status === 'failed');
    assert.strictEqual(j.status, 'done', JSON.stringify(j.log));
    assert.ok(j.native && j.confirmed);
    const p = posted.find((x) => x.platform === 'tiktok' && x.file === 'n1.mp4');
    assert.strictEqual(p.scheduled, at, 'TikTok nhận đúng giờ hẹn');
    assert.strictEqual(p.caption, 'hẹn TT');
    assert.ok(j.log.some((l) => /không cần mở máy/.test(l.text)));
  });

  await step('TikTok: giờ lệch bước 5 phút được làm tròn; video hẹn xa hơn 10 ngày chờ, "Tải lên ngay" báo rõ', async () => {
    const far = new Date(Date.now() + 15 * 86400e3); far.setMinutes(32, 0, 0);
    await call('POST', `/posting/channels/${chNT.id}/schedule`, { items: [{ file: path.join(nv, 'n2.mp4'), at: far.toISOString() }] });
    const j = (await jobsOf(chNT.id)).find((x) => x.fileName === 'n2.mp4');
    assert.strictEqual(new Date(j.at).getMinutes(), 30, 'làm tròn 32 => 30');
    assert.ok(j.uploadFrom, 'có mốc bắt đầu tải lên');
    posting.tick(); await sleep(300);
    assert.strictEqual((await job(j.id)).status, 'scheduled', 'chưa tới lúc tải lên');
    await assert.rejects(call('POST', `/posting/jobs/${j.id}/run`, {}), /tối đa 10 ngày/);
  });

  await step('Chạy thử video hẹn xa: thử bộ chọn ngày/giờ với mốc trong giới hạn, không bấm Lên lịch', async () => {
    const j = (await jobsOf(chNT.id)).find((x) => x.fileName === 'n2.mp4');
    const before = posted.length;
    await call('POST', `/posting/jobs/${j.id}/run`, { dryRun: true });
    const d = await waitJob(j.id, (x) => x.status !== 'running' && x.lastDryRun);
    assert.strictEqual(d.status, 'scheduled', JSON.stringify(d.log));
    assert.ok(d.log.some((l) => /chạy thử với mốc/.test(l.text)));
    assert.ok(d.log.some((l) => /Đã đặt giờ/.test(l.text)), 'đã đặt được ngày giờ');
    assert.strictEqual(posted.length, before);
    assert.strictEqual(d.at, j.at, 'giờ đăng thật không đổi');
  });

  await step('Facebook hẹn giờ: mở Tùy chọn lên lịch, ngày dd/mm/yyyy, giờ 12h + SA/CH, xác nhận, bấm Lên lịch', async () => {
    const t = new Date(Date.now() + 86400e3); t.setHours(21, 35, 0, 0);
    await call('POST', `/posting/channels/${chNF.id}/schedule`, { items: [{ file: path.join(nv, 'n3.mp4'), description: 'hẹn FB', at: t.toISOString() }] });
    const [j0] = await jobsOf(chNF.id);
    posting.tick();
    const j = await waitJob(j0.id, (x) => x.status === 'done' || x.status === 'failed');
    assert.strictEqual(j.status, 'done', JSON.stringify(j.log));
    assert.ok(j.native);
    const p = posted.find((x) => x.platform === 'facebook' && x.file === 'n3.mp4');
    assert.strictEqual(p.scheduled, t.toISOString(), 'Facebook nhận đúng 21:35 (9:35 CH)');
    assert.strictEqual(p.caption, 'hẹn FB');
  });

  await step('Giờ + ngày ngẫu nhiên: trong khoảng giờ, bước 5 phút, số video/ngày và số ngày cách nhau đúng giới hạn', async () => {
    const c = await call('POST', '/posting/channels', { name: 'Ngẫu nhiên', profileId: p4.id, platform: 'tiktok', folder: nv, mode: 'native',
      timeMode: 'random', winFrom: '09:00', winTo: '11:00', perMin: 1, perMax: 2, gapMin: 2, gapMax: 3 });
    await assert.rejects(call('POST', '/posting/channels', { name: 'x', profileId: p4.id, platform: 'tiktok', folder: nv, timeMode: 'random', winFrom: '22:00', winTo: '02:00' }), /30 phút/);
    await assert.rejects(call('POST', '/posting/channels', { name: 'x', profileId: p4.id, platform: 'tiktok', folder: nv, timeMode: 'random', perMin: 3, perMax: 1 }), /phải ≥/);
    for (let round = 0; round < 5; round++) {
      const sc = await call('POST', `/posting/channels/${c.id}/scan`);
      const times = sc.items.map((x) => new Date(x.at));
      assert.strictEqual(times.length, 8);
      const byDay = new Map();
      for (const t of times) {
        const m = t.getHours() * 60 + t.getMinutes();
        assert.ok(m >= 540 && m <= 660, `trong 09:00–11:00: ${t}`);
        assert.strictEqual(t.getMinutes() % 5, 0);
        assert.ok(t.getTime() > Date.now() + 39 * 60000, 'đủ thời gian tải lên trước khi hẹn');
        const k = new Date(t.getFullYear(), t.getMonth(), t.getDate()).getTime();
        byDay.set(k, (byDay.get(k) || []).concat(t.getTime()));
      }
      const days = [...byDay.keys()].sort((a, b) => a - b);
      for (const k of days) {
        const v = byDay.get(k).sort((a, b) => a - b);
        assert.ok(v.length <= 2, 'tối đa 2 video/ngày');
        for (let i = 1; i < v.length; i++) assert.ok(v[i] - v[i - 1] >= 60 * 60000, 'cách nhau ≥ 60 phút');
      }
      for (let i = 1; i < days.length; i++) {
        const gap = Math.round((days[i] - days[i - 1]) / 86400e3);
        assert.ok(gap >= 2 && gap <= 3, `ngày đăng cách nhau 2–3 ngày, được ${gap}`);
      }
    }
    // lên lịch rồi quét tiếp: nối tiếp sau video cuối, không trùng
    const sc = await call('POST', `/posting/channels/${c.id}/scan`);
    await call('POST', `/posting/channels/${c.id}/schedule`, { items: sc.items.slice(4, 6) });
    const sc2 = await call('POST', `/posting/channels/${c.id}/scan`);
    const last = Math.max(...(await jobsOf(c.id)).map((x) => Date.parse(x.at)));
    const fresh = sc2.items.filter((x) => !x.existing);
    assert.strictEqual(fresh.length, 6);
    const lastDay = new Date(last); lastDay.setHours(0, 0, 0, 0);
    for (const x of fresh) assert.ok(Date.parse(x.at) >= lastDay.getTime() + 2 * 86400e3, 'nối tiếp sau ngày đăng cuối ≥ 2 ngày');
    await call('DELETE', `/posting/channels/${c.id}`);
  });

  await step('Khung giờ cố định ± lệch ngẫu nhiên', async () => {
    const c = await call('POST', '/posting/channels', { name: 'Lệch', profileId: p4.id, platform: 'facebook', folder: nv, mode: 'app', slots: '10:00', jitter: 15 });
    const sc = await call('POST', `/posting/channels/${c.id}/scan`);
    const mins = sc.items.map((x) => { const t = new Date(x.at); return t.getHours() * 60 + t.getMinutes(); });
    assert.ok(mins.every((m) => m >= 585 && m <= 615 && m % 5 === 0), mins.join(','));
    await call('DELETE', `/posting/channels/${c.id}`);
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
  fs.rmSync(nv, { recursive: true, force: true });
  const ok = results.filter((r) => r[0] === 'OK  ').length;
  console.log(`\n${ok}/${results.length} bước đạt`);
  process.exit(process.exitCode || 0);
})().catch((e) => { console.error(e); process.exit(1); });
