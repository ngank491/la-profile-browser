'use strict';
// Đăng nhập tài khoản ChatGPT (gói Plus/Pro…) bằng mã thiết bị, giống LA Video Studio (lavs/codex_oauth.py):
// auth.openai.com cấp token, gọi chatgpt.com/backend-api/codex/responses (Responses API, luồng SSE).
// Token chỉ thuộc phần mềm này (mã hoá trong DB), không đụng tới đăng nhập Codex của người dùng.
const crypto = require('crypto');
const { GeminiError: ApiError } = require('./ai-providers');

const CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
// Đọc mỗi lần gọi (test trỏ sang máy chủ giả bằng biến môi trường).
const issuer = () => process.env.LAPB_CHATGPT_AUTH_URL || 'https://auth.openai.com';
const apiBase = () => process.env.LAPB_CHATGPT_API_URL || 'https://chatgpt.com/backend-api';
const VERIFY_URL = 'https://auth.openai.com/codex/device';
const UA = `LAProfileBrowser/${require('../../package.json').version}`;

async function post(url, { json, form, headers = {}, signal, timeoutMs = 30000 } = {}) {
  const sigs = [AbortSignal.timeout(timeoutMs)];
  if (signal) sigs.push(signal);
  try {
    return await fetch(url, {
      method: 'POST', signal: AbortSignal.any(sigs),
      headers: { ...headers, ...(json ? { 'content-type': 'application/json' } : {}), ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
      body: json ? JSON.stringify(json) : form ? new URLSearchParams(form).toString() : undefined,
    });
  } catch (e) {
    if (signal && signal.aborted) throw e;
    throw new ApiError(0, `Không kết nối được OpenAI (${e.name === 'TimeoutError' ? 'quá thời gian' : e.message})`);
  }
}
const readJson = async (res) => { try { return await res.json(); } catch { return null; } };

function claims(token) {
  try { return JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8')) || {}; } catch { return {}; }
}

// Gói token từ /oauth/token. previous: gói cũ (khi làm mới).
function bundle(p, previous = {}) {
  const access = p.access_token;
  const refresh = p.refresh_token || previous.refresh;
  let accountId = '';
  let email = '';
  let plan = '';
  for (const tok of [p.id_token, access]) {
    const c = claims(tok);
    const auth = c['https://api.openai.com/auth'] || {};
    accountId = auth.chatgpt_account_id || accountId;
    plan = auth.chatgpt_plan_type || plan;
    email = c.email || (c['https://api.openai.com/profile'] || {}).email || email;
  }
  accountId = accountId || previous.accountId;
  const sec = Number(p.expires_in || 3600);
  if (!access || !refresh || !accountId || !(sec > 0)) throw new ApiError(502, 'OpenAI trả về dữ liệu đăng nhập không hợp lệ');
  return { access, refresh, accountId, email: email || previous.email || '', plan: plan || previous.plan || '', expiresAt: Date.now() + sec * 1000 };
}

// ---------- đăng nhập bằng mã thiết bị ----------
async function requestDeviceCode() {
  const res = await post(`${issuer()}/api/accounts/deviceauth/usercode`, { json: { client_id: CLIENT_ID } });
  const j = await readJson(res);
  if (res.status !== 200 || !j) throw new ApiError(res.status || 502, 'OpenAI từ chối tạo mã đăng nhập — kiểm tra tài khoản đã bật "đăng nhập bằng mã thiết bị" (Codex) chưa');
  const deviceId = j.device_auth_id;
  const userCode = j.user_code || j.usercode;
  const interval = Number(j.interval ?? 5);
  if (!deviceId || !userCode || !(interval >= 0 && interval <= 900)) throw new ApiError(502, 'OpenAI trả về mã đăng nhập không hợp lệ');
  return { deviceId, userCode, interval: Math.max(interval + 3, 5), expiresAt: Date.now() + 15 * 60 * 1000 };
}

// Một lần hỏi: null = người dùng chưa xác nhận; trả về gói token khi xong.
async function pollDevice(flow) {
  if (Date.now() >= flow.expiresAt) throw new ApiError(410, 'Mã đăng nhập đã hết hạn — bấm đăng nhập lại');
  const res = await post(`${issuer()}/api/accounts/deviceauth/token`, { json: { device_auth_id: flow.deviceId, user_code: flow.userCode } });
  if (res.status === 403 || res.status === 404) return null;
  if (res.status === 400 || res.status === 410) throw new ApiError(410, 'Mã đăng nhập đã hết hạn — bấm đăng nhập lại');
  const j = await readJson(res);
  if (res.status !== 200 || !j || !j.authorization_code || !j.code_verifier) throw new ApiError(res.status || 502, 'Đăng nhập ChatGPT không thành công');
  const tok = await post(`${issuer()}/oauth/token`, {
    form: { grant_type: 'authorization_code', client_id: CLIENT_ID, code: j.authorization_code, code_verifier: j.code_verifier, redirect_uri: `${issuer()}/deviceauth/callback` },
  });
  const tj = await readJson(tok);
  if (tok.status !== 200 || !tj) throw new ApiError(tok.status || 502, 'Đăng nhập ChatGPT không thành công (đổi mã lấy token lỗi)');
  return bundle(tj);
}

async function refresh(b) {
  const res = await post(`${issuer()}/oauth/token`, { form: { grant_type: 'refresh_token', client_id: CLIENT_ID, refresh_token: b.refresh } });
  const j = await readJson(res);
  if (res.status !== 200 || !j) throw new ApiError(401, 'Phiên đăng nhập ChatGPT hết hiệu lực — đăng nhập lại');
  const nb = bundle(j, b);
  if (nb.accountId !== b.accountId) throw new ApiError(401, 'Tài khoản ChatGPT đã đổi — đăng nhập lại');
  return nb;
}

// ---------- gọi Responses API ----------
// Đọc luồng SSE, gom các mục output; trả về response cuối (status completed).
async function readStream(res) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let size = 0;
  const items = [];
  const handle = (data) => {
    if (!data || data === '[DONE]') return null;
    let ev;
    try { ev = JSON.parse(data); } catch { throw new ApiError(502, 'ChatGPT trả về dữ liệu không đọc được'); }
    if (ev.type === 'response.output_item.done' && ev.item) items.push(ev.item);
    else if (ev.type === 'error' || ev.type === 'response.failed' || ev.type === 'response.incomplete') {
      const err = (ev.response && ev.response.error) || ev.error || {};
      const why = (ev.response && ev.response.incomplete_details && ev.response.incomplete_details.reason) || err.message || ev.message || ev.type;
      throw new ApiError(502, `ChatGPT không trả lời hết: ${String(why).slice(0, 200)}`);
    } else if (ev.type === 'response.completed') {
      const r = ev.response || {};
      if (!Array.isArray(r.output) || !r.output.length) r.output = items;
      return r;
    }
    return null;
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (value) {
      buf += dec.decode(value, { stream: true });
      size += value.length;
      if (size > 16 * 1024 * 1024) throw new ApiError(502, 'ChatGPT trả về quá nhiều dữ liệu');
      let i;
      while ((i = buf.search(/\r?\n\r?\n/)) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i).replace(/^\r?\n\r?\n/, '');
        const data = block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
        const r = handle(data);
        if (r) { reader.cancel().catch(() => {}); return r; }
      }
    }
    if (done) break;
  }
  const tail = buf.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
  const r = handle(tail);
  if (r) return r;
  throw new ApiError(502, 'ChatGPT ngắt giữa chừng, chưa trả lời xong');
}

// getBundle(force) => gói token còn hạn (tự làm mới + lưu); gọi lại với force khi bị 401.
async function responses(getBundle, body, signal) {
  let b = await getBundle(false);
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await post(`${apiBase()}/codex/responses`, {
      json: { ...body, store: false, stream: true }, signal, timeoutMs: 5 * 60 * 1000,
      headers: {
        authorization: `Bearer ${b.access}`, 'chatgpt-account-id': b.accountId, accept: 'text/event-stream',
        'OpenAI-Beta': 'responses=experimental', originator: 'la_profile_browser', 'user-agent': UA,
        session_id: body.prompt_cache_key || crypto.randomUUID(),
      },
    });
    if (res.status === 401 && attempt === 0) { b = await getBundle(true); continue; }
    if (res.status === 200) return readStream(res);
    const j = await readJson(res);
    const detail = String((j && ((j.error && j.error.message) || j.detail || j.message)) || '').slice(0, 200);
    if (res.status === 429) throw new ApiError(429, `Tài khoản ChatGPT ${b.email || ''} đã hết lượt dùng — chờ mở lại hoặc dùng tài khoản khác${detail ? ` (${detail})` : ''}`, 'RESOURCE_EXHAUSTED');
    if (res.status === 401 || res.status === 403) throw new ApiError(401, `Phiên đăng nhập ChatGPT ${b.email || ''} hết hiệu lực — đăng nhập lại`);
    if (res.status === 400 || res.status === 404) throw new ApiError(400, `ChatGPT từ chối yêu cầu (kiểm tra tên model)${detail ? `: ${detail}` : ''}`);
    throw new ApiError(res.status, `ChatGPT lỗi HTTP ${res.status}${detail ? `: ${detail}` : ''}`);
  }
  throw new ApiError(401, 'Phiên đăng nhập ChatGPT hết hiệu lực — đăng nhập lại');
}

const outputText = (r) => (r.output || []).filter((o) => o.type === 'message')
  .flatMap((o) => o.content || []).filter((c) => c.type === 'output_text').map((c) => c.text).join('\n').trim();

module.exports = { CLIENT_ID, VERIFY_URL, requestDeviceCode, pollDevice, refresh, responses, outputText, readStream };
