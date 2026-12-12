'use strict';
/* Giao diện quản lý LA Profile Browser — JS thuần, không cần build. */
(() => {
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const SCREENS = ['1920x1080', '1366x768', '1536x864', '1440x900', '1600x900', '2560x1440', '1280x720', '1680x1050', '1280x1024', '1920x1200'];
  const CORES = [2, 4, 6, 8, 10, 12, 16, 20, 24, 32];
  const PAGE_SIZE = 50;

  const state = { profiles: [], proxies: [], selected: new Set(), page: 1, editingId: null, editingProxyId: null };

  // ---------------- token & API ----------------
  function readToken() {
    const m = location.hash.match(/token=([a-f0-9]+)/i);
    if (m) {
      try { sessionStorage.setItem('lapb-token', m[1]); } catch { /* bỏ qua */ }
      history.replaceState(null, '', location.pathname); // xoá token khỏi thanh địa chỉ
      return m[1];
    }
    try { return sessionStorage.getItem('lapb-token') || ''; } catch { return ''; }
  }
  let token = readToken();

  async function api(method, path, body) {
    const res = await fetch('/api' + path, {
      method,
      headers: { Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) { askToken(); throw new Error(data.error || 'Cần API token'); }
    if (!res.ok) {
      const e = new Error(data.error || `Lỗi ${res.status}`);
      e.status = res.status;
      e.body = data;
      throw e;
    }
    return data;
  }

  function askToken() {
    const dlg = $('#dlg-token');
    if (dlg.open) return;
    dlg.showModal();
  }
  $('#dlg-token').addEventListener('cancel', (e) => e.preventDefault()); // Esc không được đóng (sẽ kẹt không có token)
  $('#form-token').addEventListener('submit', () => {
    token = $('#form-token').token.value.trim();
    try { sessionStorage.setItem('lapb-token', token); } catch { /* bỏ qua */ }
    refreshAll();
  });

  // Nút Huỷ là type=button (để Enter trong ô nhập không bấm nhầm Huỷ) => tự đóng hộp thoại.
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-close]');
    if (b) b.closest('dialog').close('cancel');
  });

  function toast(msg, kind = '') {
    const el = document.createElement('div');
    el.className = 'toast ' + kind;
    el.textContent = msg;
    $('#toasts').appendChild(el);
    setTimeout(() => el.remove(), kind === 'err' ? 7000 : 3500);
  }

  // ---------------- tabs ----------------
  $$('.tab').forEach((t) => t.addEventListener('click', () => {
    $$('.tab').forEach((x) => x.classList.toggle('active', x === t));
    $$('.panel').forEach((p) => { p.hidden = p.id !== 'tab-' + t.dataset.tab; });
    document.body.dataset.tab = t.dataset.tab;
    if (t.dataset.tab === 'proxies') loadProxies();
    if (t.dataset.tab === 'settings') { loadSettings(); loadUpdate(); loadShardx(); }
    if (t.dataset.tab === 'about') loadAbout();
    if (t.dataset.tab === 'ai') loadAi();
    if (t.dataset.tab === 'post') loadPost();
  }));


  // ---------------- đăng video theo lịch ----------------
  const post = { data: null, sel: null, editing: null, scan: null };
  const PJ_STATUS = {
    scheduled: ['Chờ đăng', 'tag'], running: ['Đang đăng…', 'tag-run'], done: ['Đã đăng', 'tag-ok'],
    failed: ['Lỗi', 'tag-err'], missed: ['Lỡ giờ', 'tag-warn'], cancelled: ['Đã huỷ', 'tag-muted'],
  };
  const fmtWhen = (iso) => { const d = new Date(iso); return d.toLocaleString('vi-VN', { weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }); };
  const fmtSize = (n) => (n >= 1e9 ? (n / 1e9).toFixed(1) + ' GB' : (n / 1e6).toFixed(1) + ' MB');
  // ISO => giá trị cho <input type=datetime-local> theo giờ máy
  const toLocalInput = (iso) => { const d = new Date(iso); const z = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}T${z(d.getHours())}:${z(d.getMinutes())}`; };

  async function loadPost() {
    try { post.data = await api('GET', '/posting'); } catch (e) { toast(e.message, 'err'); return; }
    if (!state.profiles.length) await loadProfiles().catch(() => {});
    renderPostForm();
    renderPostChannels();
    renderPostJobs();
    const s = post.data.settings;
    if (document.activeElement?.closest?.('#tab-post details') == null) {
      $('#post-conc').value = s.concurrency; $('#post-upload').value = s.uploadMinutes; $('#post-late').value = s.lateMinutes;
    }
    if (post.sel && !post.data.channels.some((c) => c.id === post.sel)) { post.sel = null; post.scan = null; }
    renderPostScan();
  }
  function renderPostForm() {
    const f = $('#post-ch-form');
    const sel = f.profileId;
    const cur = sel.value;
    sel.innerHTML = '<option value="">— chọn profile —</option>' + state.profiles.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('');
    sel.value = cur;
    $('.post-yt', f).hidden = f.platform.value !== 'youtube';
    const nat = post.data && post.data.platforms[f.platform.value] && post.data.platforms[f.platform.value].native;
    f.mode.querySelector('[value="native"]').disabled = !nat;
    if (!nat) f.mode.value = 'app';
    const pf = f.platform.selectedOptions[0].textContent.split(' ')[0];
    $('.post-mode-hint', f).innerHTML = !nat
      ? 'YouTube: phần mềm tự đăng lúc tới giờ, máy và phần mềm phải đang mở.'
      : f.mode.value === 'native'
        ? `Tải video lên ${pf} ngay và đặt giờ trên ${pf}; tới giờ ${pf} tự đăng, <b>không cần mở máy</b>. Hẹn trước tối đa ${nat.days} ngày (video xa hơn sẽ được tải lên khi còn ${nat.days} ngày, lúc đó cần mở phần mềm).${f.platform.value === 'facebook' ? ' Facebook: chỉ <b>Trang</b> (hoặc chế độ chuyên nghiệp) mới hẹn giờ được thước phim.' : ''}`
        : 'Tới giờ phần mềm mới mở profile và đăng — máy và phần mềm phải đang mở.';
    $('.post-fixed', f).hidden = f.timeMode.value !== 'fixed';
    $('.post-random', f).hidden = f.timeMode.value !== 'random';
  }
  ['platform', 'mode', 'timeMode'].forEach((n) => $('#post-ch-form')[n].addEventListener('change', renderPostForm));
  function timingText(c) {
    if (c.timeMode === 'random') return `ngẫu nhiên ${c.winFrom}–${c.winTo}, ${c.perMin === c.perMax ? c.perMin : c.perMin + '–' + c.perMax} video/ngày, cách ${c.gapMin === c.gapMax ? c.gapMin : c.gapMin + '–' + c.gapMax} ngày`;
    return (c.slots || []).join(', ') + (c.jitter ? ` (±${c.jitter} phút)` : '');
  }
  function renderPostChannels() {
    const box = $('#post-channels');
    if (!post.data.channels.length) { box.innerHTML = '<p class="muted small">Chưa có kênh nào. Thêm kênh ở ô bên dưới: mỗi kênh = một profile đã đăng nhập + một nền tảng + một thư mục video.</p>'; return; }
    box.innerHTML = post.data.channels.map((c) => `
      <button class="post-ch ${c.id === post.sel ? 'active' : ''} ${c.enabled === false ? 'off' : ''}" data-cid="${c.id}">
        <span class="post-pf pf-${c.platform}">${esc(post.data.platforms[c.platform].label)}</span>
        <span class="post-ch-name">${esc(c.name)}</span>
        <span class="muted small">${esc(c.profileName)} · ${esc(timingText(c))}</span>
        <span class="muted small">${c.mode === 'native' ? '⏰ hẹn giờ trên ' + esc(post.data.platforms[c.platform].label) : '🖥 phần mềm tự đăng'}</span>
        <span class="muted small">${c.scheduled} chờ đăng · ${c.done} đã đăng${c.enabled === false ? ' · <b>đang tạm dừng</b>' : ''}</span>
      </button>`).join('');
  }
  $('#post-channels').addEventListener('click', (e) => {
    const b = e.target.closest('[data-cid]');
    if (!b) return;
    post.sel = b.dataset.cid; post.scan = null;
    renderPostChannels(); renderPostScan(); renderPostJobs();
    scanPost();
  });
  function resetChForm() {
    post.editing = null;
    const f = $('#post-ch-form');
    f.reset(); renderPostForm();
    $('#post-ch-title').textContent = '＋ Thêm kênh';
    $('#btn-post-ch-save').textContent = 'Thêm kênh';
    $('#btn-post-ch-cancel').hidden = true;
  }
  $('#btn-post-ch-cancel').addEventListener('click', resetChForm);
  $('#btn-post-pick').addEventListener('click', async () => {
    try { const r = await api('POST', '/pick-folder'); if (r.folder) $('#post-ch-form').folder.value = r.folder; } catch (e) { toast(e.message, 'err'); }
  });
  $('#post-ch-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    const body = { name: f.name.value, profileId: f.profileId.value, platform: f.platform.value, folder: f.folder.value, privacy: f.privacy.value, mode: f.mode.value, timeMode: f.timeMode.value };
    if (f.timeMode.value === 'random') Object.assign(body, { winFrom: f.winFrom.value, winTo: f.winTo.value, perMin: +f.perMin.value, perMax: +f.perMax.value, gapMin: +f.gapMin.value, gapMax: +f.gapMax.value });
    else Object.assign(body, { slots: f.slots.value, jitter: +f.jitter.value || 0 });
    try {
      if (post.editing) { await api('PUT', '/posting/channels/' + post.editing, body); toast('Đã lưu kênh', 'ok'); }
      else { const c = await api('POST', '/posting/channels', body); post.sel = c.id; toast('Đã thêm kênh — đang quét thư mục', 'ok'); }
      resetChForm();
      await loadPost();
      if (post.sel) scanPost();
    } catch (err) { toast(err.message, 'err'); }
  });
  $('#btn-post-ch-edit').addEventListener('click', () => {
    const c = post.data.channels.find((x) => x.id === post.sel);
    if (!c) return;
    post.editing = c.id;
    const f = $('#post-ch-form');
    f.name.value = c.name; f.profileId.value = c.profileId; f.platform.value = c.platform; f.folder.value = c.folder; f.privacy.value = c.privacy || 'public';
    f.mode.value = c.mode || 'app'; f.timeMode.value = c.timeMode || 'fixed';
    f.slots.value = (c.slots || []).join(', '); f.jitter.value = c.jitter || 0;
    for (const k of ['winFrom', 'winTo', 'perMin', 'perMax', 'gapMin', 'gapMax']) if (c[k] !== undefined) f[k].value = c[k];
    renderPostForm();
    $('#post-ch-title').textContent = '✎ Sửa kênh ' + c.name;
    $('#btn-post-ch-save').textContent = 'Lưu kênh';
    $('#btn-post-ch-cancel').hidden = false;
    f.scrollIntoView({ behavior: 'smooth', block: 'center' });
  });
  $('#btn-post-ch-del').addEventListener('click', async () => {
    const c = post.data.channels.find((x) => x.id === post.sel);
    if (!c || !confirm(`Xoá kênh "${c.name}"? Các video chưa đăng của kênh sẽ bị bỏ khỏi lịch (file video không bị xoá).`)) return;
    try { await api('DELETE', '/posting/channels/' + c.id); post.sel = null; post.scan = null; loadPost(); } catch (e) { toast(e.message, 'err'); }
  });
  $('#btn-post-scan').addEventListener('click', () => scanPost());
  async function scanPost() {
    if (!post.sel) return;
    $('#post-scan').innerHTML = '<p class="muted small">Đang quét thư mục…</p>';
    try { post.scan = await api('POST', `/posting/channels/${post.sel}/scan`); } catch (e) { post.scan = null; $('#post-scan').innerHTML = `<p class="err small">${esc(e.message)}</p>`; return; }
    renderPostScan();
  }
  function renderPostScan() {
    const card = $('#post-scan-card');
    const c = post.data && post.data.channels.find((x) => x.id === post.sel);
    card.hidden = !c;
    if (!c) return;
    $('#post-scan-title').textContent = `${post.data.platforms[c.platform].label} · ${c.name}`;
    $('#post-scan-meta').innerHTML = `Profile <b>${esc(c.profileName)}</b> · thư mục <code>${esc(c.folder)}</code> · ${esc(timingText(c))} · ${c.mode === 'native' ? '⏰ hẹn giờ trên ' + esc(post.data.platforms[c.platform].label) : '🖥 phần mềm tự đăng'}
      · <a href="#" id="post-ch-toggle">${c.enabled === false ? 'Bật lại kênh' : 'Tạm dừng kênh'}</a>`;
    $('#post-ch-toggle').onclick = async (e) => {
      e.preventDefault();
      try { await api('PUT', '/posting/channels/' + c.id, { enabled: c.enabled === false }); loadPost(); } catch (err) { toast(err.message, 'err'); }
    };
    if (!post.scan || post.scan.channel.id !== c.id) return;
    const items = post.scan.items;
    const fresh = items.filter((x) => !x.existing);
    if (!items.length) { $('#post-scan').innerHTML = '<p class="muted small">Thư mục chưa có video (.mp4, .mov, .webm…).</p>'; return; }
    $('#post-scan').innerHTML = `
      <p class="small">${items.length} video · <b>${fresh.length} video mới</b> chưa có trong lịch${fresh.length ? ' — kiểm tra giờ đăng rồi bấm "Lên lịch"' : ''}.</p>
      <div class="tablewrap post-wrap"><table class="grid post-table">
        <thead><tr><th><input type="checkbox" id="post-all" ${fresh.length ? 'checked' : 'disabled'} aria-label="Chọn tất cả"></th><th>Video</th><th>Mô tả</th><th>Giờ đăng</th></tr></thead>
        <tbody>${items.map((x, i) => `
          <tr class="${x.existing ? 'dim' : ''}">
            <td>${x.existing ? '' : `<input type="checkbox" data-i="${i}" checked aria-label="Chọn">`}</td>
            <td><b>${esc(x.fileName)}</b><div class="muted small">${fmtSize(x.size)}${post.data.platforms[c.platform].needsTitle ? ' · ' + esc(x.title) : ''}</div>
              ${x.warn && !x.existing ? `<div class="warn small">⚠ ${esc(x.warn)}</div>` : ''}</td>
            <td class="post-desc small">${x.description ? esc(x.description.slice(0, 160)) + (x.description.length > 160 ? '…' : '') : '<span class="muted">(trống)</span>'}${x.descFromTitle && !x.existing ? '<div class="muted">(lấy từ tiêu đề video)</div>' : ''}</td>
            <td>${x.existing ? `<span class="tag ${PJ_STATUS[x.existing.status][1]}">${PJ_STATUS[x.existing.status][0]}</span><div class="muted small">${fmtWhen(x.existing.at)}</div>`
              : `<input type="datetime-local" data-at="${i}" value="${toLocalInput(x.at)}"${c.mode === 'native' ? ' step="300"' : ''}>${x.fixedTime ? '<div class="muted small">giờ theo file mô tả</div>' : ''}`}</td>
          </tr>`).join('')}</tbody>
      </table></div>
      ${fresh.length ? '<div class="row"><span class="spacer"></span><button class="btn primary" id="btn-post-schedule">📅 Lên lịch các video đã chọn</button></div>' : ''}`;
    const all = $('#post-all');
    if (all) all.onchange = () => $$('#post-scan [data-i]').forEach((x) => { x.checked = all.checked; });
    const b = $('#btn-post-schedule');
    if (b) b.onclick = async () => {
      const picked = $$('#post-scan [data-i]').filter((x) => x.checked).map((x) => {
        const it = items[+x.dataset.i];
        const v = $(`#post-scan [data-at="${x.dataset.i}"]`).value;
        return { file: it.file, title: it.title, description: it.description, at: v ? new Date(v).toISOString() : it.at };
      });
      if (!picked.length) { toast('Chưa chọn video nào', 'err'); return; }
      if (picked.some((x) => Date.parse(x.at) < Date.now() - 60000)) { toast('Có video chọn giờ đăng đã qua — sửa lại giờ', 'err'); return; }
      b.disabled = true;
      try { const r = await api('POST', `/posting/channels/${c.id}/schedule`, { items: picked }); toast(`Đã lên lịch ${r.created} video`, 'ok'); await loadPost(); scanPost(); } catch (e) { toast(e.message, 'err'); b.disabled = false; }
    };
  }
  $('#post-filter').addEventListener('change', renderPostJobs);
  function renderPostJobs() {
    const f = $('#post-filter').value;
    let jobs = post.data.jobs;
    if (post.sel) jobs = jobs.filter((j) => j.channelId === post.sel);
    if (f === 'open') jobs = jobs.filter((j) => !['done', 'cancelled'].includes(j.status));
    if (f === 'done') jobs = jobs.filter((j) => j.status === 'done').reverse();
    const box = $('#post-jobs');
    const ch = post.sel && post.data.channels.find((c) => c.id === post.sel);
    $('#post-jobs-title').textContent = ch ? `Lịch đăng · ${ch.name}` : 'Lịch đăng · tất cả kênh';
    $('#btn-post-all').hidden = !ch;
    if (!jobs.length) { box.innerHTML = `<p class="muted small">${f === 'done' ? 'Chưa có video nào đã đăng.' : 'Không có video nào đang chờ.'}</p>`; return; }
    box.innerHTML = `<div class="tablewrap post-wrap"><table class="grid post-table"><thead><tr><th>Giờ đăng</th><th>Video</th><th>Kênh</th><th>Trạng thái</th><th></th></tr></thead><tbody>${jobs.map((j) => {
      let [label, cls] = PJ_STATUS[j.status];
      const pfl = esc(j.platformLabel);
      if (j.status === 'done' && j.native) [label, cls] = Date.parse(j.at) > Date.now() ? [`Đã hẹn trên ${pfl}`, 'tag-ok'] : [`Đã đăng (hẹn trên ${pfl})`, 'tag-ok'];
      if (j.status === 'scheduled' && j.mode === 'native') label = j.uploadFrom ? 'Chờ tải lên' : 'Chờ tải lên + hẹn giờ';
      const last = j.log && j.log.length ? j.log[j.log.length - 1].text : '';
      return `<tr>
        <td class="nowrap">${fmtWhen(j.status === 'done' && !j.native ? j.doneAt : j.at)}${j.uploadFrom ? `<div class="muted small">tải lên từ ${fmtWhen(j.uploadFrom)}</div>` : ''}${j.runAfter && j.status === 'scheduled' ? `<div class="muted small">thử lại ${fmtWhen(j.runAfter)}</div>` : ''}</td>
        <td><a href="#" data-open="${j.id}"><b>${esc(j.fileName)}</b></a>${j.url ? ` · <a href="${esc(j.url)}" target="_blank" rel="noopener">xem</a>` : ''}</td>
        <td><span class="post-pf pf-${j.platform}">${esc(j.platformLabel)}</span> ${esc(j.channelName)}<div class="muted small">${esc(j.profileName)}</div></td>
        <td><span class="tag ${cls}">${label}</span>${j.error ? `<div class="err small">${esc(j.error)}</div>` : (j.status === 'running' && last ? `<div class="muted small">${esc(last)}</div>` : '')}</td>
        <td class="nowrap post-acts">
          ${['scheduled', 'failed', 'missed'].includes(j.status) ? `<button class="btn small" data-run="${j.id}" title="${j.mode === 'native' ? 'Tải lên và hẹn giờ ngay bây giờ (quá sát giờ thì đăng luôn)' : 'Đăng ngay bây giờ'}">▶ ${j.mode === 'native' && Date.parse(j.at) > Date.now() ? 'Tải lên ngay' : 'Đăng ngay'}</button>
            <button class="btn small ghost" data-dry="${j.id}" title="Chạy hết các bước nhưng không bấm Đăng — để kiểm tra profile đã đăng nhập và kịch bản còn khớp giao diện">Chạy thử</button>` : ''}
          ${j.status === 'running' ? `<button class="btn small danger" data-cancel="${j.id}">Huỷ</button>` : ''}
          ${['scheduled', 'failed', 'missed'].includes(j.status) ? `<button class="btn small ghost danger" data-cancel="${j.id}" title="Bỏ khỏi lịch">✕</button>` : ''}
          ${['done', 'cancelled'].includes(j.status) ? `<button class="btn small ghost" data-del="${j.id}" title="Xoá khỏi lịch sử">🗑</button>` : ''}
        </td></tr>`;
    }).join('')}</tbody></table></div>`;
  }
  $('#post-jobs').addEventListener('click', async (e) => {
    const t = e.target.closest('[data-open],[data-run],[data-dry],[data-cancel],[data-del]');
    if (!t) return;
    e.preventDefault();
    try {
      if (t.dataset.open) return openPostJob(t.dataset.open);
      if (t.dataset.run) {
        const jj = post.data.jobs.find((x) => x.id === t.dataset.run);
        if (!confirm(jj && jj.mode === 'native' && Date.parse(jj.at) > Date.now() ? `Tải video lên và hẹn giờ trên ${jj.platformLabel} ngay bây giờ?` : 'Đăng video này ngay bây giờ?')) return;
        await api('POST', `/posting/jobs/${t.dataset.run}/run`, {}); toast('Bắt đầu đăng', 'ok');
      }
      if (t.dataset.dry) { await api('POST', `/posting/jobs/${t.dataset.dry}/run`, { dryRun: true }); toast('Đang chạy thử — sẽ dừng trước nút Đăng', 'ok'); }
      if (t.dataset.cancel) { if (!confirm('Huỷ video này khỏi lịch đăng?')) return; await api('POST', `/posting/jobs/${t.dataset.cancel}/cancel`); }
      if (t.dataset.del) await api('DELETE', `/posting/jobs/${t.dataset.del}`);
      loadPost();
    } catch (err) { toast(err.message, 'err'); }
  });
  function openPostJob(id) {
    const j = post.data.jobs.find((x) => x.id === id);
    if (!j) return;
    const d = $('#dlg-post-job');
    d.dataset.id = id;
    const editable = ['scheduled', 'failed', 'missed'].includes(j.status);
    $('#pj-title').textContent = j.fileName;
    $('#pj-meta').textContent = `${j.platformLabel} · ${j.channelName} · ${j.profileName} · ${PJ_STATUS[j.status][0]}${j.attempts ? ` · đã thử ${j.attempts} lần` : ''}`;
    $('#pj-at').value = toLocalInput(j.at);
    $('#pj-name').value = j.title || '';
    $('#pj-desc').value = j.description || '';
    $('.pj-yt', d).hidden = j.platform !== 'youtube';
    ['#pj-at', '#pj-name', '#pj-desc'].forEach((s) => { $(s).disabled = !editable; });
    $('#btn-pj-save').hidden = !editable;
    $('#pj-log').innerHTML = (j.log || []).map((l) => `<div><span class="muted">${new Date(l.at).toLocaleTimeString('vi-VN')}</span> ${esc(l.text)}</div>`).join('') || '<span class="muted">Chưa chạy lần nào.</span>';
    const img = $('#pj-shot');
    img.hidden = !j.hasShot;
    if (j.hasShot) {
      fetch(`/api/posting/jobs/${id}/shot`, { headers: { Authorization: 'Bearer ' + token } }).then((r) => r.blob()).then((b) => { img.src = URL.createObjectURL(b); }).catch(() => { img.hidden = true; });
    }
    d.showModal();
  }
  $('#btn-pj-save').addEventListener('click', async () => {
    const d = $('#dlg-post-job');
    const v = $('#pj-at').value;
    if (!v) { toast('Chọn giờ đăng', 'err'); return; }
    try {
      await api('PUT', '/posting/jobs/' + d.dataset.id, { at: new Date(v).toISOString(), title: $('#pj-name').value, description: $('#pj-desc').value });
      d.close(); toast('Đã lưu', 'ok'); loadPost();
    } catch (e) { toast(e.message, 'err'); }
  });
  $('#btn-post-settings').addEventListener('click', async () => {
    try {
      await api('PUT', '/posting/settings', { concurrency: +$('#post-conc').value, uploadMinutes: +$('#post-upload').value, lateMinutes: +$('#post-late').value });
      toast('Đã lưu cài đặt đăng', 'ok'); loadPost();
    } catch (e) { toast(e.message, 'err'); }
  });
  $('#btn-post-all').addEventListener('click', () => { post.sel = null; post.scan = null; renderPostChannels(); renderPostScan(); renderPostJobs(); });
  setInterval(() => { if (!document.hidden && token && !$('#tab-post').hidden && !$('#dlg-post-job').open) loadPost(); }, 5000);

  // ---------------- giới thiệu ----------------
  async function loadAbout() {
    try { if (!upd) upd = await api('GET', '/update'); } catch { /* bỏ qua */ }
    $('#about-version').textContent = `Phiên bản ${upd ? upd.current : '—'} · Windows 10/11 · Phát triển bởi Linh Anh Digital`;
    let sx = null;
    try { sx = await api('GET', '/shardx'); } catch { /* bỏ qua */ }
    if (!state.proxies.length) await loadProxies().catch(() => {});
    const running = state.profiles.filter((p) => p.running).length;
    const stats = [
      [state.profiles.length, 'profile'], [running, 'đang mở'], [state.proxies.length, 'proxy'],
      [sx && sx.installed ? 'Đã tải' : 'Chưa tải', 'lõi ShardX'],
    ];
    $('#about-stats').innerHTML = stats.map(([v, l]) => `<div><b>${esc(v)}</b><span>${esc(l)}</span></div>`).join('');
  }
  $('#btn-about-update').addEventListener('click', async () => {
    try {
      await api('POST', '/update/dismiss');
      upd = await api('POST', '/update/check');
      renderUpdate();
      loadAbout();
      if (upd.available) { toast(`Có bản mới ${upd.latest} — bấm "Cập nhật ngay"`, 'ok'); $$('.tab').find((t) => t.dataset.tab === 'settings').click(); }
      else toast('Đang dùng bản mới nhất', 'ok');
    } catch (e) { toast(e.message, 'err'); }
  });
  $('#link-about').addEventListener('click', (e) => { e.preventDefault(); $$('.tab').find((t) => t.dataset.tab === 'about').click(); });

  // ---------------- data ----------------
  async function loadProfiles() {
    state.profiles = await api('GET', '/profiles');
    const ids = new Set(state.profiles.map((p) => p.id));
    for (const id of state.selected) if (!ids.has(id)) state.selected.delete(id);
    renderProfiles();
  }
  async function loadProxies() {
    state.proxies = await api('GET', '/proxies');
    renderProxies();
  }
  async function refreshAll() {
    try { await Promise.all([loadProfiles(), loadProxies()]); } catch (e) { toast(e.message, 'err'); }
  }

  const proxyById = (id) => state.proxies.find((p) => p.id === id);
  const proxyLabel = (p) => p ? (p.name ? `${p.name}` : `${p.host}:${p.port}`) : '';
  const fmtTime = (iso) => {
    if (!iso) return '—';
    const d = new Date(iso);
    const z = (n) => String(n).padStart(2, '0');
    return `${z(d.getDate())}/${z(d.getMonth() + 1)} ${z(d.getHours())}:${z(d.getMinutes())}`;
  };

  // ---------------- profiles ----------------
  function filteredProfiles() {
    const q = $('#q').value.trim().toLowerCase();
    const g = $('#filter-group').value;
    const st = $('#filter-status').value;
    return state.profiles.filter((p) => {
      if (g && p.group !== g) return false;
      if (st === 'running' && !p.running) return false;
      if (st === 'stopped' && p.running) return false;
      if (!q) return true;
      return [p.name, p.group, p.notes, ...(p.tags || [])].some((x) => String(x || '').toLowerCase().includes(q));
    });
  }

  function renderGroups() {
    const groups = [...new Set(state.profiles.map((p) => p.group).filter(Boolean))].sort();
    const sel = $('#filter-group');
    const key = groups.join('\u0001');
    if (sel.dataset.groups === key) return; // không dựng lại (tránh đóng dropdown đang mở)
    sel.dataset.groups = key;
    const cur = sel.value;
    sel.innerHTML = '<option value="">Mọi nhóm</option>' + groups.map((g) => `<option>${esc(g)}</option>`).join('');
    sel.value = groups.includes(cur) ? cur : '';
    $('#groups-list').innerHTML = groups.map((g) => `<option value="${esc(g)}">`).join('');
  }

  function statusCell(p) {
    return statusMain(p);
  }
  function statusMain(p) {
    if (p.running) {
      const r = p.running;
      const where = r.ip ? `${esc(r.ip)} · ${esc(r.countryCode || '')}` : 'mạng của máy';
      const tz = r.timezone === 'system' ? 'giờ của máy' : r.timezone;
      return `<span class="dot on"></span>Đang mở<div class="sub">${where} · ${esc(tz)}</div>`;
    }
    if (p.busy) return '<span class="dot busy"></span>Đang mở…';
    return '<span class="dot"></span><span class="muted">Đóng</span>';
  }

  function proxyCell(p) {
    if (!p.proxyId) return '<span class="muted">Không</span>';
    const px = proxyById(p.proxyId);
    if (!px) return '<span class="muted">?</span>';
    const c = px.lastCheck;
    const badge = c ? (c.ok ? `<span class="ok">● ${esc(c.countryCode)}</span>` : '<span class="bad">● lỗi</span>') : '';
    return `${esc(proxyLabel(px))} ${badge}<div class="sub">${esc(px.type)}</div>`;
  }

  function renderProfiles() {
    renderGroups();
    const list = filteredProfiles();
    const pages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
    if (state.page > pages) state.page = pages;
    const slice = list.slice((state.page - 1) * PAGE_SIZE, state.page * PAGE_SIZE);

    $('#profile-rows').innerHTML = slice.map((p) => `
      <tr data-id="${esc(p.id)}">
        <td class="chk"><input type="checkbox" class="row-chk" ${state.selected.has(p.id) ? 'checked' : ''} aria-label="Chọn"></td>
        <td><div class="name">${esc(p.name)}<span class="pid" title="ID dùng cho API">${esc(p.id)}</span></div>${p.fingerprint?.engine === 'shardx' ? `<span class="chip sx" title="Lõi ShardX · ${esc(p.fingerprint.shardx?.template || '')}">ShardX</span>` : ''}${(p.tags || []).map((t) => `<span class="chip">${esc(t)}</span>`).join('')}</td>
        <td>${p.group ? esc(p.group) : '<span class="muted">—</span>'}</td>
        <td>${proxyCell(p)}</td>
        <td>${statusCell(p)}</td>
        <td class="muted">${fmtTime(p.lastOpenedAt)}</td>
        <td class="act">
          ${p.running ? '<button class="btn small stop" data-act="stop">Đóng</button>'
            : `<button class="btn small go" data-act="start" ${p.busy ? 'disabled' : ''}>Mở</button>`}
          <button class="btn small" data-act="edit">Sửa</button>
          <button class="btn small danger" data-act="delete" ${p.running || p.busy ? 'disabled' : ''}>Xoá</button>
        </td>
      </tr>`).join('');

    $('#profiles-empty').hidden = state.profiles.length > 0;
    const running = state.profiles.filter((p) => p.running).length;
    $('#stat-running').textContent = running;
    $('#stat-total').textContent = state.profiles.length;

    $('#pager').innerHTML = pages > 1
      ? `<button class="btn small" data-page="${state.page - 1}" ${state.page === 1 ? 'disabled' : ''}>‹</button>
         Trang ${state.page}/${pages} · ${list.length} profile
         <button class="btn small" data-page="${state.page + 1}" ${state.page === pages ? 'disabled' : ''}>›</button>`
      : (list.length !== state.profiles.length ? `${list.length} / ${state.profiles.length} profile` : '');

    $('#chk-all').checked = slice.length > 0 && slice.every((p) => state.selected.has(p.id));
    $('#bulkbar').hidden = state.selected.size === 0;
    $('#sel-count').textContent = state.selected.size;
  }

  // đổi bộ lọc => bỏ chọn (tránh thao tác hàng loạt lên những dòng không còn nhìn thấy)
  ['#q', '#filter-group', '#filter-status'].forEach((s) => $(s).addEventListener('input', () => { state.page = 1; state.selected.clear(); renderProfiles(); }));
  $('#pager').addEventListener('click', (e) => {
    const b = e.target.closest('[data-page]');
    if (b) { state.page = Number(b.dataset.page); renderProfiles(); }
  });
  $('#chk-all').addEventListener('change', (e) => {
    const list = filteredProfiles().slice((state.page - 1) * PAGE_SIZE, state.page * PAGE_SIZE);
    list.forEach((p) => (e.target.checked ? state.selected.add(p.id) : state.selected.delete(p.id)));
    renderProfiles();
  });

  async function startProfile(id) {
    const p = state.profiles.find((x) => x.id === id);
    if (p) { p.busy = true; renderProfiles(); }
    try {
      const info = await api('POST', `/profiles/${id}/start`);
      const extra = info.ip ? ` — IP ${info.ip} (${info.country})` : '';
      toast(`Đã mở “${info.name}”${extra}`, 'ok');
    } catch (e) {
      toast(`${p ? p.name : id}: ${e.message}`, 'err');
    }
    await loadProfiles();
  }

  async function stopProfile(id) {
    try { await api('POST', `/profiles/${id}/stop`); } catch (e) { toast(e.message, 'err'); }
    await loadProfiles();
  }
  async function deleteProfiles(ids) {
    const names = ids.map((id) => state.profiles.find((p) => p.id === id)?.name).filter(Boolean);
    if (!confirm(`Xoá ${ids.length} profile (${names.slice(0, 5).join(', ')}${names.length > 5 ? '…' : ''})?\nToàn bộ cookie, đăng nhập và dữ liệu trình duyệt của các profile này sẽ bị xoá vĩnh viễn.`)) return;
    for (const id of ids) {
      try { await api('DELETE', `/profiles/${id}`); state.selected.delete(id); } catch (e) { toast(e.message, 'err'); }
    }
    await loadProfiles();
  }

  $('#profile-rows').addEventListener('click', (e) => {
    const tr = e.target.closest('tr[data-id]');
    if (!tr) return;
    const id = tr.dataset.id;
    if (e.target.classList.contains('row-chk')) {
      e.target.checked ? state.selected.add(id) : state.selected.delete(id);
      renderProfiles();
      return;
    }
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'start') startProfile(id);
    if (act === 'stop') stopProfile(id);
    if (act === 'edit') openProfileDialog(id);
    if (act === 'delete') deleteProfiles([id]);
  });
  $('#profile-rows').addEventListener('dblclick', (e) => {
    const tr = e.target.closest('tr[data-id]');
    if (tr && !e.target.closest('button,input')) openProfileDialog(tr.dataset.id);
  });

  // mở nhiều profile: chạy song song tối đa 3 cái một lúc để máy không bị nghẽn
  async function runLimited(ids, fn, limit = 3) {
    const queue = [...ids];
    await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, async () => {
      while (queue.length) await fn(queue.shift());
    }));
  }

  $('#bulkbar').addEventListener('click', async (e) => {
    const act = e.target.closest('[data-bulk]')?.dataset.bulk;
    if (!act) return;
    const ids = [...state.selected];
    if (act === 'start') {
      if (ids.length > 10 && !confirm(`Mở ${ids.length} profile cùng lúc? Mỗi profile tốn khoảng 300–500 MB RAM.`)) return;
      await runLimited(ids.filter((id) => !state.profiles.find((p) => p.id === id)?.running), startProfile);
    }
    if (act === 'stop') await runLimited(ids, stopProfile, 5);
    if (act === 'delete') await deleteProfiles(ids);
    if (act === 'proxy') {
      const v = await pick('Gán proxy cho ' + ids.length + ' profile',
        `<label>Proxy<select name="v"><option value="">Không dùng proxy</option><option value="__rr">Xoay vòng qua tất cả proxy</option>${state.proxies.map((p) => `<option value="${esc(p.id)}">${esc(proxyLabel(p))} (${esc(p.type)})</option>`).join('')}</select></label>`);
      if (v === null) return;
      let i = 0;
      for (const id of ids) {
        const proxyId = v === '__rr' ? state.proxies[i++ % Math.max(1, state.proxies.length)]?.id || null : (v || null);
        try { await api('PUT', `/profiles/${id}`, { proxyId }); } catch (err) { toast(err.message, 'err'); }
      }
      toast('Đã gán proxy. Áp dụng từ lần mở tiếp theo.', 'ok');
      await loadProfiles();
    }
    if (act === 'group') {
      const v = await pick('Đổi nhóm cho ' + ids.length + ' profile', '<label>Nhóm<input name="v" list="groups-list"></label>');
      if (v === null) return;
      for (const id of ids) { try { await api('PUT', `/profiles/${id}`, { group: v }); } catch (err) { toast(err.message, 'err'); } }
      await loadProfiles();
    }
  });

  function pick(title, html) {
    return new Promise((resolve) => {
      const dlg = $('#dlg-pick');
      $('#pick-title').textContent = title;
      $('#pick-body').innerHTML = html;
      dlg.returnValue = '';
      dlg.onclose = () => resolve(dlg.returnValue === 'ok' ? $('#form-pick').v.value : null);
      dlg.showModal();
    });
  }

  // ---------------- profile dialog ----------------
  function fillSelect(sel, values, cur) {
    const vals = values.map(String);
    if (cur !== undefined && !vals.includes(String(cur))) vals.push(String(cur));
    sel.innerHTML = vals.map((v) => `<option>${esc(v)}</option>`).join('');
    if (cur !== undefined) sel.value = String(cur);
  }
  function syncModeInputs(f) {
    f.tzCustom.hidden = f.tzMode.value !== 'custom';
    f.lcCustom.hidden = f.lcMode.value !== 'custom';
  }

  // ---------------- lõi ShardX ----------------
  let sx = null; let sxTemplates = null; let sxPoll = null;
  async function loadShardx() {
    try { sx = await api('GET', '/shardx'); } catch { return; }
    if (sx.installed && !sxTemplates) { try { sxTemplates = await api('GET', '/shardx/templates'); } catch { /* bỏ qua */ } }
    renderShardx();
  }
  function renderShardx() {
    if (!sx) return;
    const busy = sx.status === 'downloading';
    let t;
    if (!sx.supported) t = 'Máy này không dùng được lõi ShardX (chỉ có cho Windows x64 / Linux x64).';
    else if (sx.installed) t = `<span class="ok">Đã tải</span> lõi Chromium ${esc(sx.version)} · ${sx.templates} mẫu thiết bị.`;
    else if (busy) t = `Đang tải ${sx.phase === 'extract' ? '(giải nén)' : ''}… ${sx.progress}%`;
    else t = `Chưa tải. Dung lượng khoảng ${Math.round((sx.size || 0) / 1048576)} MB, tải một lần cho mỗi máy.`;
    if (sx.status === 'error') t += `<br><span class="bad">${esc(sx.error)}</span>`;
    if (sx.sha256) t += `<br><span class="muted">Chỉ nhận đúng bản đã kiểm tra: SHA-256 ${esc(sx.sha256.slice(0, 16))}…</span>`;
    $('#sx-status').innerHTML = t;
    $('#sx-license').textContent = sx.license || '';
    $('#sx-progress').hidden = !busy;
    $('#sx-bar').style.width = `${sx.progress || 0}%`;
    $('#btn-sx-install').hidden = !sx.supported || sx.installed;
    $('#btn-sx-install').disabled = busy;
    if (busy && !sxPoll) sxPoll = setInterval(loadShardx, 1000);
    if (!busy && sxPoll) { clearInterval(sxPoll); sxPoll = null; }
  }
  $('#btn-sx-install').addEventListener('click', async () => {
    if (!confirm(`Tải lõi ShardX từ máy chủ của nhóm ShardBrowser?\n\n${sx?.license || ''}`)) return;
    try { sx = await api('POST', '/shardx/install'); renderShardx(); } catch (e) { toast(e.message, 'err'); }
  });
  function fillTemplateSelect(sel, cur) {
    const groups = {};
    for (const t of sxTemplates || []) (groups[t.os] = groups[t.os] || []).push(t);
    let html = '<optgroup label="Ngẫu nhiên">' + ['Windows', 'macOS', 'Linux', 'Android'].map((o) => `<option value="random:${o}">Ngẫu nhiên — ${o}</option>`).join('') + '</optgroup>';
    for (const os of Object.keys(groups).sort()) {
      html += `<optgroup label="${esc(os)}">` + groups[os].map((t) => `<option value="${esc(t.id)}">${esc(t.id)}${t.gpu ? ' — ' + esc(t.gpu.replace(/^ANGLE \(|\)$/g, '').slice(0, 60)) : ''}${t.screen ? ' · ' + esc(t.screen) : ''}</option>`).join('') + '</optgroup>';
    }
    sel.innerHTML = html;
    if (cur && ![...sel.options].some((o) => o.value === cur)) sel.insertAdjacentHTML('afterbegin', `<option value="${esc(cur)}">${esc(cur)}</option>`);
    sel.value = cur || 'random:Windows';
  }
  function syncEngineInputs(f, p) {
    const isSx = f.engine.value === 'shardx';
    $('#lbl-sx-tpl').hidden = !isSx;
    f.querySelectorAll('.chrome-only').forEach((el) => { el.hidden = isSx; });
    $('#fp-engine-note').textContent = isSx
      ? 'Lõi ShardX giả lập trọn một thiết bị (GPU, màn hình, font, CPU/RAM, Client Hints, TLS) theo mẫu đã chọn; múi giờ, ngôn ngữ và vị trí vẫn theo IP proxy như bên dưới.'
      : 'Giữ nguyên hệ điều hành, user-agent và GPU thật của máy; chỉ thay những tín hiệu cần để các profile khác nhau và khớp với IP.';
    const warn = [];
    if (isSx && sx && !sx.installed) warn.push('Máy này chưa tải lõi ShardX — vào Cài đặt & API → Lõi ShardX để tải trước khi lưu.');
    const curEngine = p?.fingerprint?.engine || 'chrome';
    if (p && curEngine !== f.engine.value) warn.push('Đổi lõi có thể phải đăng nhập lại các trang: cookie của Chrome và của lõi ShardX được mã hoá khác nhau. Website cũng sẽ thấy như một thiết bị khác.');
    $('#fp-engine-warn').textContent = warn.join(' ');
    $('#fp-engine-warn').hidden = warn.length === 0;
  }

  async function openProfileDialog(id = null) {
    // danh sách proxy có thể đã đổi (máy khác đồng bộ về, tạo qua API) => tải lại trước khi dựng ô chọn
    try { await loadProxies(); } catch { /* dùng danh sách đang có */ }
    await loadShardx();
    const f = $('#form-profile');
    const p = id ? state.profiles.find((x) => x.id === id) : null;
    state.editingId = id;
    f.reset();
    $('#profile-error').hidden = true;
    $('#dlg-profile-title').textContent = p ? `Sửa profile “${p.name}”` : 'Tạo profile';
    f.proxyId.innerHTML = '<option value="">Không dùng proxy (mạng của máy)</option>' +
      state.proxies.map((x) => `<option value="${esc(x.id)}">${esc(proxyLabel(x))} — ${esc(x.type)}${x.lastCheck?.ok ? ' · ' + esc(x.lastCheck.country) : ''}</option>`).join('');

    const fp = p?.fingerprint || { timezone: 'auto', locale: 'auto', geolocation: 'auto', webrtc: 'proxy_only', noise: { canvas: true, audio: true } };
    f.name.value = p?.name || `Profile ${state.profiles.length + 1}`;
    f.group.value = p?.group || '';
    f.tags.value = (p?.tags || []).join(', ');
    f.notes.value = p?.notes || '';
    f.startUrl.value = p?.startUrl || '';
    if (p?.proxyId && !state.proxies.some((x) => x.id === p.proxyId)) {
      // proxy đang gán chưa có ở máy này: giữ nguyên, KHÔNG âm thầm bỏ proxy (sẽ lộ IP thật)
      f.proxyId.insertAdjacentHTML('beforeend', `<option value="${esc(p.proxyId)}">Proxy đang gán (chưa đồng bộ về máy này)</option>`);
    }
    f.proxyId.value = p?.proxyId || '';

    const mode = (v) => (v === 'auto' || v === 'system' ? v : 'custom');
    f.tzMode.value = mode(fp.timezone); f.tzCustom.value = mode(fp.timezone) === 'custom' ? fp.timezone : '';
    f.lcMode.value = mode(fp.locale); f.lcCustom.value = mode(fp.locale) === 'custom' ? fp.locale : '';
    // Khi tạo mới: để trống phần cứng => server tự sinh ngẫu nhiên hợp lý
    fillSelect(f.screen, p ? SCREENS : ['Ngẫu nhiên', ...SCREENS], p ? `${fp.screen.width}x${fp.screen.height}` : 'Ngẫu nhiên');
    fillSelect(f.hardwareConcurrency, p ? CORES : ['Ngẫu nhiên', ...CORES], p ? fp.hardwareConcurrency : 'Ngẫu nhiên');
    if (!p) { f.deviceMemory.innerHTML = '<option>Ngẫu nhiên</option><option>2</option><option>4</option><option>8</option>'; f.deviceMemory.value = 'Ngẫu nhiên'; }
    else { f.deviceMemory.innerHTML = '<option>2</option><option>4</option><option>8</option>'; f.deviceMemory.value = String(fp.deviceMemory); }
    f.geolocation.value = fp.geolocation;
    f.webrtc.value = fp.webrtc;
    f.noiseCanvas.checked = !!fp.noise?.canvas;
    f.noiseAudio.checked = !!fp.noise?.audio;
    $('#fp-seed').textContent = p ? `· seed ${fp.seed}` : '· sinh tự động khi lưu';
    $('#btn-regen-fp').hidden = !p;
    $('#btn-regen-fp').disabled = !!(p && (p.running || p.busy));
    f.engine.value = fp.engine === 'shardx' ? 'shardx' : 'chrome';
    fillTemplateSelect(f.shardxTemplate, fp.shardx?.template);
    if (fp.engine === 'shardx') $('#fp-seed').textContent = `· ShardX ${fp.shardx?.template || ''}`;
    f.engine.onchange = () => syncEngineInputs(f, p);
    syncModeInputs(f);
    syncEngineInputs(f, p);
    $('#dlg-profile').showModal();
  }

  $('#form-profile').tzMode.addEventListener('change', () => syncModeInputs($('#form-profile')));
  $('#form-profile').lcMode.addEventListener('change', () => syncModeInputs($('#form-profile')));
  $('#btn-new-profile').addEventListener('click', () => openProfileDialog());

  $('#btn-regen-fp').addEventListener('click', async () => {
    if (!confirm('Sinh fingerprint mới cho profile này? Website sẽ thấy như một máy khác — với tài khoản đã đăng nhập, việc đổi máy đột ngột có thể bị yêu cầu xác minh lại.')) return;
    try {
      await api('POST', `/profiles/${state.editingId}/regenerate-fingerprint`);
      await loadProfiles();
      openProfileDialog(state.editingId);
      toast('Đã sinh fingerprint mới', 'ok');
    } catch (e) { toast(e.message, 'err'); }
  });

  $('#form-profile').addEventListener('submit', async (e) => {
    const f = e.target;
    if (e.submitter?.value !== 'save') return;
    e.preventDefault();
    const fp = {
      timezone: f.tzMode.value === 'custom' ? f.tzCustom.value.trim() : f.tzMode.value,
      locale: f.lcMode.value === 'custom' ? f.lcCustom.value.trim() : f.lcMode.value,
      geolocation: f.geolocation.value,
      webrtc: f.webrtc.value,
      noise: { canvas: f.noiseCanvas.checked, audio: f.noiseAudio.checked },
    };
    if (f.screen.value !== 'Ngẫu nhiên') { const [w, h] = f.screen.value.split('x').map(Number); fp.screen = { width: w, height: h }; }
    if (f.hardwareConcurrency.value !== 'Ngẫu nhiên') fp.hardwareConcurrency = Number(f.hardwareConcurrency.value);
    if (f.deviceMemory.value !== 'Ngẫu nhiên') fp.deviceMemory = Number(f.deviceMemory.value);
    fp.engine = f.engine.value;
    if (fp.engine === 'shardx') fp.shardxTemplate = f.shardxTemplate.value;
    const body = {
      name: f.name.value, group: f.group.value, tags: f.tags.value, notes: f.notes.value,
      startUrl: f.startUrl.value, proxyId: f.proxyId.value || null, fingerprint: fp,
    };
    try {
      if (state.editingId) await api('PUT', `/profiles/${state.editingId}`, body);
      else await api('POST', '/profiles', body);
      $('#dlg-profile').close();
      const p = state.editingId && state.profiles.find((x) => x.id === state.editingId);
      toast(p && p.running ? 'Đã lưu. Thay đổi áp dụng từ lần mở tiếp theo.' : 'Đã lưu', 'ok');
      await loadProfiles();
    } catch (err) {
      $('#profile-error').textContent = err.message;
      $('#profile-error').hidden = false;
    }
  });

  // ---------------- bulk create ----------------
  $('#btn-bulk-create').addEventListener('click', () => {
    $('#form-bulk').reset();
    $('#bulk-error').hidden = true;
    $('#lbl-bulk-sx').hidden = true;
    loadShardx();
    $('#dlg-bulk').showModal();
  });
  $('#form-bulk').engine.addEventListener('change', (e) => { $('#lbl-bulk-sx').hidden = e.target.value !== 'shardx'; });
  $('#form-bulk').addEventListener('submit', async (e) => {
    if (e.submitter?.value !== 'ok') return;
    e.preventDefault();
    const f = e.target;
    try {
      const r = await api('POST', '/profiles/bulk', {
        prefix: f.prefix.value, count: Number(f.count.value), group: f.group.value,
        proxyIds: f.proxyMode.value === 'rr' ? state.proxies.map((p) => p.id) : [],
        fingerprint: f.engine.value === 'shardx' ? { engine: 'shardx', shardxTemplate: f.shardxTemplate.value } : undefined,
      });
      $('#dlg-bulk').close();
      toast(`Đã tạo ${r.created} profile`, 'ok');
      await loadProfiles();
    } catch (err) { $('#bulk-error').textContent = err.message; $('#bulk-error').hidden = false; }
  });

  // ---------------- proxies ----------------
  function checkCell(c) {
    if (!c) return '<span class="muted">Chưa kiểm tra</span>';
    if (!c.ok) return `<span class="bad">Lỗi</span><div class="sub">${esc(c.error)}</div>`;
    return `<span class="ok">${esc(c.ip)}</span> · ${esc(c.country)}<div class="sub">${esc(c.timezone)} · ${c.ms} ms · ${fmtTime(c.checkedAt)}</div>`;
  }
  function renderProxies() {
    $('#proxy-rows').innerHTML = state.proxies.map((p) => `
      <tr data-id="${esc(p.id)}">
        <td>${p.name ? esc(p.name) : '<span class="muted">—</span>'}</td>
        <td>${esc(p.type.toUpperCase())}</td>
        <td><code>${esc(p.host)}:${p.port}</code></td>
        <td>${p.username ? esc(p.username) + (p.hasPassword ? ' <span class="muted">••••</span>' : '') : '<span class="muted">—</span>'}</td>
        <td>${checkCell(p.lastCheck)}</td>
        <td>${p.usedBy} profile</td>
        <td class="act">
          <button class="btn small" data-act="check">Kiểm tra</button>
          <button class="btn small" data-act="edit">Sửa</button>
          <button class="btn small danger" data-act="delete">Xoá</button>
        </td>
      </tr>`).join('');
    $('#proxies-empty').hidden = state.proxies.length > 0;
  }

  async function checkProxy(id, row) {
    const btn = row?.querySelector('[data-act=check]');
    if (btn) { btn.disabled = true; btn.textContent = 'Đang kiểm tra…'; }
    try {
      const r = await api('POST', `/proxies/${id}/check`);
      const p = state.proxies.find((x) => x.id === id);
      if (p) p.lastCheck = r;
    } catch (e) { toast(e.message, 'err'); }
    renderProxies();
  }

  $('#proxy-rows').addEventListener('click', async (e) => {
    const tr = e.target.closest('tr[data-id]');
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (!tr || !act) return;
    const id = tr.dataset.id;
    if (act === 'check') checkProxy(id, tr);
    if (act === 'edit') openProxyDialog(id);
    if (act === 'delete') {
      const p = state.proxies.find((x) => x.id === id);
      if (!confirm(`Xoá proxy ${p.host}:${p.port}?${p.usedBy ? `\n${p.usedBy} profile đang gán proxy này sẽ chuyển sang dùng mạng của máy.` : ''}`)) return;
      try { await api('DELETE', `/proxies/${id}`); } catch (err) { toast(err.message, 'err'); }
      await refreshAll();
    }
  });

  $('#btn-check-all').addEventListener('click', async () => {
    const btn = $('#btn-check-all');
    btn.disabled = true;
    // ip-api.com miễn phí giới hạn 45 lượt/phút => kiểm tra lần lượt, 2 cái một lúc
    await runLimited(state.proxies.map((p) => p.id), (id) => checkProxy(id, $(`#proxy-rows tr[data-id="${id}"]`)), 2);
    btn.disabled = false;
    toast('Đã kiểm tra xong', 'ok');
  });

  function openProxyDialog(id = null) {
    const f = $('#form-proxy');
    const p = id ? state.proxies.find((x) => x.id === id) : null;
    state.editingProxyId = id;
    f.reset();
    $('#proxy-error').hidden = true;
    $('#dlg-proxy-title').textContent = p ? 'Sửa proxy' : 'Thêm proxy';
    if (p) {
      f.name.value = p.name; f.type.value = p.type; f.host.value = p.host; f.port.value = p.port; f.username.value = p.username;
      f.password.placeholder = p.hasPassword ? 'Để trống = giữ mật khẩu cũ' : '';
    } else f.password.placeholder = '';
    $('#dlg-proxy').showModal();
  }
  $('#btn-new-proxy').addEventListener('click', () => openProxyDialog());
  $('#form-proxy').addEventListener('submit', async (e) => {
    if (e.submitter?.value !== 'ok') return;
    e.preventDefault();
    const f = e.target;
    const body = { name: f.name.value, type: f.type.value, host: f.host.value.trim(), port: Number(f.port.value), username: f.username.value };
    if (f.password.value || !state.editingProxyId) body.password = f.password.value;
    try {
      const saved = state.editingProxyId ? await api('PUT', `/proxies/${state.editingProxyId}`, body) : await api('POST', '/proxies', body);
      $('#dlg-proxy').close();
      await loadProxies();
      checkProxy(saved.id, $(`#proxy-rows tr[data-id="${saved.id}"]`));
    } catch (err) { $('#proxy-error').textContent = err.message; $('#proxy-error').hidden = false; }
  });

  $('#btn-import-proxy').addEventListener('click', () => {
    $('#form-import').reset();
    $('#import-error').hidden = true;
    $('#dlg-import').showModal();
  });
  $('#form-import').addEventListener('submit', async (e) => {
    if (e.submitter?.value !== 'ok') return;
    e.preventDefault();
    const f = e.target;
    try {
      const r = await api('POST', '/proxies/import', { text: f.text.value, type: f.type.value });
      if (r.errors.length) { $('#import-error').textContent = `Đã nhập ${r.created}. Lỗi:\n` + r.errors.join('\n'); $('#import-error').hidden = false; }
      else $('#dlg-import').close();
      toast(`Đã nhập ${r.created} proxy`, 'ok');
      await loadProxies();
    } catch (err) { $('#import-error').textContent = err.message; $('#import-error').hidden = false; }
  });

  // ---------------- settings ----------------
  async function loadSettings() {
    try {
      const s = await api('GET', '/settings');
      $('#set-browser').value = s.browserPath;
      $('#set-detected').textContent = s.detectedBrowser || 'Không tìm thấy — hãy cài Chrome hoặc nhập đường dẫn';
      $('#set-token').value = s.apiToken;
      $('#set-datadir').textContent = s.dataDir;
      const base = location.origin;
      $('#set-api-url').value = base + '/api';
      $('#api-example').textContent =
`// npm i playwright-core
const { chromium } = require('playwright-core');
const API = '${base}/api', TOKEN = '<token>';
const call = (m, p) => fetch(API + p, { method: m,
  headers: { Authorization: 'Bearer ' + TOKEN } }).then(r => r.json());

const info = await call('POST', '/profiles/<id>/start');
const browser = await chromium.connectOverCDP(info.wsEndpoint);
const ctx = browser.contexts()[0];
const page = ctx.pages()[0] || await ctx.newPage();
await page.goto('https://example.com');
// ... xong việc:
await browser.close();             // chỉ ngắt kết nối script
await call('POST', '/profiles/<id>/stop');  // đóng hẳn profile`;
    } catch (e) { toast(e.message, 'err'); }
  }
  $('#btn-save-settings').addEventListener('click', async () => {
    try { await api('PUT', '/settings', { browserPath: $('#set-browser').value }); toast('Đã lưu', 'ok'); loadSettings(); } catch (e) { toast(e.message, 'err'); }
  });
  $('#btn-show-token').addEventListener('click', () => {
    const i = $('#set-token');
    i.type = i.type === 'password' ? 'text' : 'password';
    $('#btn-show-token').textContent = i.type === 'password' ? 'Hiện' : 'Ẩn';
  });
  $('#btn-copy-token').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText($('#set-token').value); toast('Đã chép token', 'ok'); } catch { $('#set-token').select(); }
  });

  // ---------------- cập nhật phần mềm ----------------
  let upd = null;
  let updPoll = null;
  function renderUpdate() {
    if (!upd) return;
    $('#app-version').textContent = 'v' + upd.current;
    document.title = `LA Profile Browser ${upd.current}`;
    const pill = $('#update-pill');
    pill.hidden = !upd.available;
    pill.textContent = `⬆ Có bản ${upd.latest}`;
    const busy = upd.status === 'downloading' || upd.status === 'installing' || upd.status === 'checking';
    let text = `Đang dùng bản <b>${esc(upd.current)}</b>. `;
    if (upd.status === 'checking') text += 'Đang kiểm tra…';
    else if (upd.status === 'downloading') text += `Đang tải bản ${esc(upd.latest)}… ${upd.progress}%`;
    else if (upd.status === 'installing') text += 'Đang cài đặt — ứng dụng sẽ đóng các profile, đồng bộ xong rồi tự mở lại bản mới.';
    else if (upd.status === 'error') text += `<span class="bad">${esc(upd.error)}</span>`;
    else if (upd.available) text += `<span class="ok">Có bản mới ${esc(upd.latest)}.</span>`;
    else if (upd.latest) text += 'Đây là bản mới nhất.';
    if (upd.lastCheck && !busy) text += ` <span class="muted">(kiểm tra lúc ${fmtTime(upd.lastCheck)})</span>`;
    if (upd.lastUpdate && upd.lastUpdate.to === upd.current) {
      text += `<br><span class="muted">Lần cập nhật gần nhất: ${upd.lastUpdate.from ? `${esc(upd.lastUpdate.from)} → ` : ''}${esc(upd.lastUpdate.to)} lúc ${fmtTime(upd.lastUpdate.at)}.</span>`;
    }
    if (!upd.supported && !upd.install) text += '<br><span class="muted">Bản đang chạy (chế độ server / mã nguồn) không tự cập nhật — dùng git pull trên máy chủ.</span>';
    $('#upd-status').innerHTML = text;
    // cảnh báo: thư mục app không tự cập nhật được (vd chạy thẳng trong file zip) / lần cập nhật trước thất bại
    const warn = [];
    if (upd.install && !upd.install.ok) warn.push(`<b>Không tự cập nhật được:</b> ${esc(upd.install.reason)}<br><span class="muted">Thư mục app: ${esc(upd.install.installDir)}</span>`);
    if (upd.result && !upd.result.ok) warn.push(`<b>${esc(upd.result.message)}</b>${upd.result.log ? `<code>${esc(upd.result.log)}</code>` : ''}`);
    $('#upd-warn').innerHTML = warn.join('<hr>');
    $('#upd-warn').hidden = warn.length === 0;
    $('#upd-notes').hidden = !(upd.available && upd.notes);
    $('#upd-notes').textContent = upd.notes ? `Có gì mới trong ${upd.latest}:\n${upd.notes}` : '';
    $('#upd-progress').hidden = upd.status !== 'downloading';
    $('#upd-bar').style.width = `${upd.progress || 0}%`;
    $('#btn-upd-install').hidden = !(upd.available && upd.supported);
    $('#btn-upd-install').disabled = busy;
    $('#btn-upd-check').disabled = busy;
    if (document.activeElement !== $('#upd-url')) $('#upd-url').value = upd.url;
  }
  let updAnnounced = false;
  async function loadUpdate() {
    try { upd = await api('GET', '/update'); renderUpdate(); } catch { return; }
    if (updAnnounced) return;
    updAnnounced = true;
    // báo một lần lúc mở app: kết quả lần cập nhật trước, hoặc app đang chạy từ chỗ không cập nhật được
    if (upd.result && upd.result.ok) {
      toast(upd.result.message, 'ok');
      api('POST', '/update/dismiss').catch(() => {});
    } else if (upd.result && !upd.result.ok) {
      toast(`${upd.result.message} Xem chi tiết ở Cài đặt & API → Cập nhật phần mềm.`, 'err');
    } else if (upd.install && upd.install.temp) {
      toast(upd.install.reason, 'err');
    }
  }
  $('#btn-upd-check').addEventListener('click', async () => {
    try { await api('POST', '/update/dismiss'); upd = await api('POST', '/update/check'); renderUpdate(); toast(upd.available ? `Có bản mới ${upd.latest}` : 'Đang dùng bản mới nhất', 'ok'); }
    catch (e) { toast(e.message, 'err'); loadUpdate(); }
  });
  $('#btn-upd-url').addEventListener('click', async () => {
    try { upd = await api('PUT', '/update/settings', { url: $('#upd-url').value }); renderUpdate(); toast('Đã lưu', 'ok'); } catch (e) { toast(e.message, 'err'); }
  });
  async function installUpdate() {
    const running = state.profiles.filter((p) => p.running).length;
    if (!confirm(`Cập nhật lên bản ${upd.latest}?\n\nỨng dụng sẽ ${running ? `đóng ${running} profile đang mở, ` : ''}đồng bộ dữ liệu (nếu có) rồi tự khởi động lại bản mới. Mất khoảng 1–2 phút.`)) return;
    clearInterval(updPoll);
    updPoll = setInterval(loadUpdate, 1000); // xem tiến độ tải
    try {
      upd = await api('POST', '/update/install');
      renderUpdate();
      toast('Đang cài bản mới — ứng dụng sẽ tự mở lại.', 'ok');
    } catch (e) {
      toast(e.message, 'err');
    } finally {
      setTimeout(() => clearInterval(updPoll), 3000);
      loadUpdate();
    }
  }
  $('#btn-upd-install').addEventListener('click', installUpdate);
  $('#update-pill').addEventListener('click', () => {
    $$('.tab').find((t) => t.dataset.tab === 'settings').click();
    $('#update-card').scrollIntoView({ behavior: 'smooth' });
  });

  $('#btn-stop-all').addEventListener('click', async () => {
    const n = state.profiles.filter((p) => p.running).length;
    if (!n || !confirm(`Đóng ${n} profile đang mở?`)) return;
    try { await api('POST', '/stop-all'); } catch (e) { toast(e.message, 'err'); }
    await loadProfiles();
  });

  // ---------------- khởi động + cập nhật trạng thái ----------------
  if (!token) askToken(); else { refreshAll(); loadUpdate(); }

  // ---------------- trợ lý AI ----------------
  const ai = { cfg: null, tasks: [], cur: null, next: 0, poll: null, pendingId: null, status: null };
  const AI_STATUS = { running: ['Đang làm…', 'run'], waiting: ['Chờ bạn duyệt', 'wait'], idle: ['Xong', 'ok'], stopped: ['Đã dừng', 'stop'], error: ['Lỗi', 'err'] };
  const usd = (n) => (n < 0.01 ? '<0,01' : n.toFixed(2).replace('.', ',')) + ' USD';
  const aiText = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/\n/g, '<br>');

  async function loadAi() {
    try { ai.cfg = await api('GET', '/ai/config'); } catch (e) { toast(e.message, 'err'); return; }
    await loadProfiles().catch(() => {});
    const sel = $('#ai-profile');
    const cur = sel.value;
    sel.innerHTML = state.profiles.length
      ? state.profiles.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}${p.running ? ' — đang mở' : ''}</option>`).join('')
      : '<option value="">— chưa có profile —</option>';
    if (cur && state.profiles.some((p) => p.id === cur)) sel.value = cur;
    const on = ai.cfg.providers.filter((x) => x.enabled);
    const mSel = $('#ai-model'); const mv = mSel.value;
    mSel.innerHTML = on.length
      ? on.map((x, i) => `<option value="${esc(x.id)}">${esc(x.name)}${i === 0 ? ' (mặc định)' : ''}</option>`).join('')
      : '<option value="">— chưa có khoá AI —</option>';
    if (mv && on.some((x) => x.id === mv)) mSel.value = mv;
    $('#ai-effort').value = ai.cfg.effort;
    $('#ai-approval').value = ai.cfg.approval;
    $('#ai-max-steps').value = ai.cfg.maxSteps;
    $('#ai-max-cost').value = ai.cfg.maxCostUsd;
    renderAiProviders();
    $('#ai-key-state').textContent = ai.cfg.hasKey ? `· ${on.length} khoá đang bật` : '· chưa có khoá';
    $('#ai-nokey').hidden = ai.cfg.hasKey;
    if (!ai.cfg.hasKey) { $('#ai-settings').open = true; $('#ai-add').open = true; aiAddProviderChanged(); }
    await loadAiTasks();
  }

  async function loadAiTasks() {
    try { ai.tasks = await api('GET', '/ai/tasks'); } catch { return; }
    const box = $('#ai-tasks');
    box.innerHTML = ai.tasks.length ? ai.tasks.map((t) => {
      const [label, cls] = AI_STATUS[t.status] || [t.status, ''];
      return `<button class="ai-task ${t.id === ai.cur ? 'active' : ''}" data-id="${esc(t.id)}">
        <span class="ai-dot ${cls}" title="${esc(label)}"></span>
        <span class="ai-task-t">${esc(t.title)}</span>
        <span class="muted small">${esc(t.profileName)} · ${esc(label)} · ${usd(t.costUsd)}</span></button>`;
    }).join('') : '<p class="muted small">Chưa có việc nào.</p>';
    aiBadge();
  }
  function aiBadge() {
    const waiting = ai.tasks.some((t) => t.status === 'waiting');
    const tab = $$('.tab').find((t) => t.dataset.tab === 'ai');
    tab.textContent = waiting ? '🤖 Trợ lý AI ⚠' : '🤖 Trợ lý AI';
    tab.classList.toggle('attn', waiting);
  }
  $('#ai-tasks').addEventListener('click', (e) => {
    const b = e.target.closest('.ai-task');
    if (b) openAiTask(b.dataset.id);
  });

  function openAiTask(id) {
    ai.cur = id; ai.next = 0; ai.pendingId = null; ai.status = null;
    $('#ai-log').innerHTML = '';
    $('#ai-live').hidden = true;
    $('#ai-empty').hidden = true;
    $('#ai-view').hidden = false;
    $$('.ai-task').forEach((b) => b.classList.toggle('active', b.dataset.id === id));
    clearTimeout(ai.poll);
    pollAiTask();
  }

  function renderAiEvent(ev) {
    const d = document.createElement('div');
    d.className = 'ev ev-' + ev.type;
    switch (ev.type) {
      case 'user': d.innerHTML = aiText(ev.text); break;
      case 'assistant': d.innerHTML = aiText(ev.text); break;
      case 'action': d.textContent = '• ' + ev.text; break;
      case 'screenshot':
        if (ev.img) d.innerHTML = `<img class="ai-thumb" src="data:image/jpeg;base64,${ev.img}" alt="Ảnh AI đã xem" title="Bấm để phóng to">`;
        else d.textContent = '• (ảnh AI đã xem)';
        break;
      case 'ask': d.innerHTML = `⚠ <b>Xin phép:</b> ${esc(ev.text)}`; break;
      default: d.textContent = ev.text;
    }
    return d;
  }

  async function pollAiTask() {
    const id = ai.cur;
    if (!id) return;
    let t;
    try { t = await api('GET', `/ai/tasks/${id}?since=${ai.next}`); } catch (e) {
      if (e.status === 404) { ai.cur = null; $('#ai-view').hidden = true; $('#ai-empty').hidden = false; loadAiTasks(); return; }
      ai.poll = setTimeout(pollAiTask, 3000); return;
    }
    if (id !== ai.cur) return;
    const log = $('#ai-log');
    const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
    log.querySelector('.ev-typing')?.remove();
    for (const ev of t.events) log.appendChild(renderAiEvent(ev));
    ai.next = t.next;
    if (t.events.length && atBottom) log.scrollTop = log.scrollHeight;
    log.querySelector('.ev-typing')?.remove();
    if (t.status === 'running') {
      const d = document.createElement('div'); d.className = 'ev ev-typing'; d.textContent = 'AI đang làm…'; log.appendChild(d);
    }

    const [label, cls] = AI_STATUS[t.status] || [t.status, ''];
    $('#ai-title').textContent = t.title;
    $('#ai-meta').textContent = `${t.profileName} · ${t.ai} · ${t.steps} bước · chi phí ước tính ${usd(t.costUsd)}${t.provider === 'gemini' ? ' (gói miễn phí: 0)' : t.provider === 'chatgpt' ? ' (tính vào gói ChatGPT)' : ''}`;
    const st = $('#ai-status'); st.textContent = label; st.className = 'ai-status ' + cls;
    const active = t.status === 'running' || t.status === 'waiting';
    $('#btn-ai-stop').hidden = !active;
    $('#btn-ai-del').hidden = active;
    $('#ai-reply-text').disabled = active;
    $('#ai-reply-text').placeholder = active ? 'Chờ AI làm xong hoặc bấm Dừng để nhắn…' : 'Nhắn tiếp cho AI (trả lời câu hỏi, giao thêm việc)…';
    const ap = $('#ai-approve');
    if (t.pending) {
      ap.hidden = false;
      if (ai.pendingId !== t.pending.id) {
        ai.pendingId = t.pending.id;
        $('#ai-approve-title').textContent = t.pending.title;
        const det = $('#ai-approve-detail');
        det.hidden = !t.pending.detail; det.textContent = t.pending.detail || '';
        if (document.hidden || $('#tab-ai').hidden) toast('AI đang chờ bạn duyệt một thao tác', 'warn');
      }
    } else { ap.hidden = true; ai.pendingId = null; }
    if (t.live && t.live.img) {
      $('#ai-live').hidden = false;
      $('#ai-live-img').src = 'data:image/jpeg;base64,' + t.live.img;
      $('#ai-live-cap').textContent = `Màn hình lúc ${new Date(t.live.at).toLocaleTimeString('vi-VN')} · ${t.live.url}`;
    }
    if (ai.status !== t.status) { ai.status = t.status; loadAiTasks(); }
    if (active) ai.poll = setTimeout(pollAiTask, t.status === 'waiting' ? 1500 : 800);
  }

  $('#btn-ai-start').addEventListener('click', async () => {
    const profileId = $('#ai-profile').value;
    const prompt = $('#ai-prompt').value.trim();
    if (!profileId) return toast('Chưa có profile — tạo profile trước', 'err');
    if (!prompt) return toast('Nhập việc cần làm', 'err');
    try {
      const t = await api('POST', '/ai/tasks', { profileId, prompt, providerId: $('#ai-model').value || undefined });
      $('#ai-prompt').value = '';
      await loadAiTasks();
      openAiTask(t.id);
    } catch (e) { toast(e.message, 'err'); if (/khoá AI/.test(e.message)) $('#ai-settings').open = true; }
  });
  $('#ai-prompt').addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) $('#btn-ai-start').click(); });
  $('#btn-ai-stop').addEventListener('click', async () => {
    try { await api('POST', `/ai/tasks/${ai.cur}/stop`); clearTimeout(ai.poll); pollAiTask(); } catch (e) { toast(e.message, 'err'); }
  });
  $('#btn-ai-del').addEventListener('click', async () => {
    try { await api('DELETE', `/ai/tasks/${ai.cur}`); ai.cur = null; $('#ai-view').hidden = true; $('#ai-empty').hidden = false; loadAiTasks(); } catch (e) { toast(e.message, 'err'); }
  });
  async function aiApprove(ok) {
    if (!ai.pendingId) return;
    try { await api('POST', `/ai/tasks/${ai.cur}/approve`, { approvalId: ai.pendingId, ok }); } catch (e) { toast(e.message, 'err'); }
    $('#ai-approve').hidden = true;
    clearTimeout(ai.poll); pollAiTask();
  }
  $('#btn-ai-yes').addEventListener('click', () => aiApprove(true));
  $('#btn-ai-no').addEventListener('click', () => aiApprove(false));
  $('#ai-reply').addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = $('#ai-reply-text').value.trim();
    if (!text || !ai.cur) return;
    try { await api('POST', `/ai/tasks/${ai.cur}/message`, { text }); $('#ai-reply-text').value = ''; clearTimeout(ai.poll); pollAiTask(); } catch (err) { toast(err.message, 'err'); }
  });
  $('#ai-log').addEventListener('click', (e) => {
    const img = e.target.closest('.ai-thumb');
    if (img) { $('#dlg-shot-img').src = img.src; $('#dlg-shot').showModal(); }
  });
  $('#ai-live-img').addEventListener('click', () => { $('#dlg-shot-img').src = $('#ai-live-img').src; $('#dlg-shot').showModal(); });

  function aiSettingsBody() {
    return {
      effort: $('#ai-effort').value, approval: $('#ai-approval').value,
      maxSteps: Number($('#ai-max-steps').value), maxCostUsd: Number($('#ai-max-cost').value),
    };
  }
  $('#btn-ai-save').addEventListener('click', async () => {
    try { await api('PUT', '/ai/config', aiSettingsBody()); toast('Đã lưu cài đặt AI', 'ok'); loadAi(); } catch (e) { toast(e.message, 'err'); }
  });

  // ----- danh sách khoá AI -----
  function renderAiProviders() {
    const list = ai.cfg.providers;
    $('#ai-providers').innerHTML = list.length ? list.map((x, i) => `
      <div class="ai-prov ${x.enabled ? '' : 'off'}" data-pid="${esc(x.id)}">
        <div class="ai-prov-main">
          <b>${i + 1}. ${esc(x.name)}</b>
          <span class="muted small">${esc(x.providerLabel)} · <code>${esc(x.model)}</code> · ${esc(x.keyHint)}</span>
        </div>
        <div class="ai-prov-act">
          <label class="ai-prov-on" title="Bật / tắt khoá này"><input type="checkbox" data-act="toggle" ${x.enabled ? 'checked' : ''}> Bật</label>
          <button class="btn small" data-act="test">Thử</button>
          <button class="btn small ghost" data-act="model">Đổi model</button>
          <button class="btn small ghost" data-act="up" ${i === 0 ? 'disabled' : ''} title="Ưu tiên hơn">↑</button>
          <button class="btn small ghost" data-act="down" ${i === list.length - 1 ? 'disabled' : ''} title="Ưu tiên kém hơn">↓</button>
          <button class="btn small danger" data-act="del">Xoá</button>
        </div>
        <div class="ai-prov-model" hidden>
          <input list="ai-pm-${esc(x.id)}" value="${esc(x.model)}" autocomplete="off"><datalist id="ai-pm-${esc(x.id)}"></datalist>
          <button class="btn small primary" data-act="savemodel">Lưu model</button>
          <span class="muted small" data-role="msg"></span>
        </div>
      </div>`).join('') : '<p class="muted small">Chưa có khoá nào.</p>';
  }
  $('#ai-providers').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn || btn.tagName === 'INPUT') return;
    const row = btn.closest('.ai-prov');
    const pid = row.dataset.pid;
    const x = ai.cfg.providers.find((p) => p.id === pid);
    const act = btn.dataset.act;
    try {
      if (act === 'test') {
        btn.disabled = true; btn.textContent = 'Đang thử…';
        const r = await api('POST', `/ai/providers/${pid}/test`).finally(() => { btn.disabled = false; btn.textContent = 'Thử'; });
        toast(`${x.name}: dùng được ✔ (${(r.ms / 1000).toFixed(1).replace('.', ',')} giây)`, 'ok');
      } else if (act === 'del') {
        if (!confirm(`Xoá khoá "${x.name}" khỏi máy này?`)) return;
        await api('DELETE', `/ai/providers/${pid}`); toast('Đã xoá khoá', 'ok'); loadAi();
      } else if (act === 'up' || act === 'down') {
        const ids = ai.cfg.providers.map((p) => p.id);
        const i = ids.indexOf(pid); const j = act === 'up' ? i - 1 : i + 1;
        [ids[i], ids[j]] = [ids[j], ids[i]];
        await api('POST', '/ai/providers/order', { ids }); loadAi();
      } else if (act === 'model') {
        const box = row.querySelector('.ai-prov-model');
        box.hidden = !box.hidden;
        if (box.hidden) return;
        const msg = box.querySelector('[data-role="msg"]');
        const dl = box.querySelector('datalist');
        const sugg = (ai.cfg.providerTypes[x.provider].models || []).map(([id]) => id);
        dl.innerHTML = sugg.map((m) => `<option value="${esc(m)}">`).join('');
        msg.textContent = 'Đang lấy danh sách model…';
        try {
          const r = await api('GET', `/ai/providers/${pid}/models`);
          dl.innerHTML = [...new Set([...sugg, ...r.models])].map((m) => `<option value="${esc(m)}">`).join('');
          msg.textContent = `${r.models.length} model dùng được với khoá này`;
        } catch (err) { msg.textContent = 'Không lấy được danh sách: ' + err.message; }
      } else if (act === 'savemodel') {
        const model = row.querySelector('.ai-prov-model input').value.trim();
        await api('PUT', `/ai/providers/${pid}`, { model }); toast('Đã đổi model', 'ok'); loadAi();
      }
    } catch (err) { toast(err.message, 'err'); }
  });
  $('#ai-providers').addEventListener('change', async (e) => {
    if (e.target.dataset.act !== 'toggle') return;
    const pid = e.target.closest('.ai-prov').dataset.pid;
    try { await api('PUT', `/ai/providers/${pid}`, { enabled: e.target.checked }); loadAi(); } catch (err) { toast(err.message, 'err'); }
  });
  function aiAddProviderChanged() {
    if (!ai.cfg) return;
    const t = ai.cfg.providerTypes[$('#ai-add-provider').value];
    $('#ai-add-key').placeholder = { gemini: 'AIza…', openai: 'sk-…', anthropic: 'sk-ant-…' }[$('#ai-add-provider').value];
    $('#ai-add-help').innerHTML = `${esc(t.keyHelp)}. Tạo khoá tại <a href="${esc(t.keyPage)}" target="_blank" rel="noopener noreferrer">${esc(new URL(t.keyPage).host)}</a>.`;
    $('#ai-add-models').innerHTML = t.models.map(([id, label]) => `<option value="${esc(id)}">${esc(label)}</option>`).join('');
    $('#ai-add-model').value = t.defaultModel;
  }
  // ----- đăng nhập ChatGPT bằng mã thiết bị -----
  const gpt = { id: null, timer: null };
  function gptLoginStop() { clearTimeout(gpt.timer); gpt.id = null; $('#ai-gpt-login').hidden = true; $('#btn-ai-gpt-login').disabled = false; }
  async function gptLoginPoll() {
    if (!gpt.id) return;
    let r;
    try { r = await api('GET', `/ai/chatgpt/login/${gpt.id}`); } catch (e) { toast(e.message, 'err'); return gptLoginStop(); }
    if (r.status === 'pending') { gpt.timer = setTimeout(gptLoginPoll, 2000); return; }
    gptLoginStop();
    if (r.status === 'done') {
      toast(`Đã đăng nhập ${r.provider.name} ✔`, 'ok');
      await loadAi();
      api('POST', `/ai/providers/${r.provider.id}/test`).then(() => toast(`${r.provider.name}: dùng được ✔`, 'ok'), (e) => toast(`${r.provider.name}: thử chưa được — ${e.message}`, 'warn'));
    } else toast(r.error || 'Đăng nhập ChatGPT không thành công', 'err');
  }
  $('#btn-ai-gpt-login').addEventListener('click', async () => {
    const btn = $('#btn-ai-gpt-login');
    btn.disabled = true;
    try {
      const r = await api('POST', '/ai/chatgpt/login');
      gpt.id = r.id;
      $('#ai-gpt-code').textContent = r.userCode;
      $('#ai-gpt-url').href = r.verifyUrl;
      $('#ai-gpt-url').textContent = r.verifyUrl.replace(/^https:\/\//, '');
      $('#ai-gpt-state').textContent = `Đang chờ bạn xác nhận… (mã hết hạn lúc ${new Date(r.expiresAt).toLocaleTimeString('vi-VN')})`;
      $('#ai-gpt-login').hidden = false;
      window.open(r.verifyUrl, '_blank', 'noopener');
      gpt.timer = setTimeout(gptLoginPoll, 2000);
    } catch (e) { toast(e.message, 'err'); btn.disabled = false; }
  });
  $('#btn-ai-gpt-cancel').addEventListener('click', () => { if (gpt.id) api('DELETE', `/ai/chatgpt/login/${gpt.id}`).catch(() => {}); gptLoginStop(); });
  $('#btn-ai-gpt-copy').addEventListener('click', () => { navigator.clipboard.writeText($('#ai-gpt-code').textContent).then(() => toast('Đã chép mã', 'ok'), () => {}); });

  $('#ai-add-provider').addEventListener('change', aiAddProviderChanged);
  $('#ai-add').addEventListener('toggle', () => { if ($('#ai-add').open) aiAddProviderChanged(); });
  $('#btn-ai-add').addEventListener('click', async () => {
    const btn = $('#btn-ai-add');
    const body = { provider: $('#ai-add-provider').value, key: $('#ai-add-key').value.trim(), model: $('#ai-add-model').value.trim(), label: $('#ai-add-label').value.trim() };
    if (!body.key) return toast('Dán khoá API vào', 'err');
    btn.disabled = true; btn.textContent = 'Đang thêm…';
    try {
      const x = await api('POST', '/ai/providers', body);
      $('#ai-add-key').value = ''; $('#ai-add-label').value = '';
      $('#ai-add').open = false;
      await loadAi();
      try { await api('POST', `/ai/providers/${x.id}/test`); toast(`Đã thêm "${x.name}" — khoá dùng được ✔`, 'ok'); }
      catch (err) { toast(`Đã thêm "${x.name}" nhưng thử chưa được: ${err.message}`, 'warn'); }
    } catch (e) { toast(e.message, 'err'); }
    finally { btn.disabled = false; btn.textContent = 'Thêm và thử'; }
  });

  setInterval(() => { if (!document.hidden && token) { loadUpdate(); if (ai.tasks.some((t) => t.status === 'running' || t.status === 'waiting')) loadAiTasks(); } }, 10000);
  setInterval(() => {
    if (document.hidden || !token || $('dialog[open]')) return;
    loadProfiles().catch(() => {});
    // proxy có thể được máy khác đồng bộ về; khi đang ở tab Proxy thì không dựng lại bảng (tránh mất trạng thái "đang kiểm tra")
    if ($('#tab-proxies').hidden) api('GET', '/proxies').then((l) => { state.proxies = l; }).catch(() => {});
  }, 3000);
})();
