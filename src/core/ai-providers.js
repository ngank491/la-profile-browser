'use strict';
// Các hãng AI cho Trợ lý AI: Anthropic Claude (SDK chính thức) và Google Gemini (REST generativelanguage.googleapis.com).
// Danh sách khoá AI xếp theo thứ tự ưu tiên (giống LA Social Inbox): khoá lỗi / hết lượt thì tự sang khoá kế tiếp.
const Anthropic = require('@anthropic-ai/sdk');

const PROVIDERS = {
  anthropic: {
    label: 'Anthropic Claude',
    keyPage: 'https://platform.claude.com/settings/keys',
    defaultModel: 'claude-opus-5-5',
    models: [
      ['claude-opus-5-5', 'Claude Opus 5.5 — giỏi nhất'],
      ['claude-sonnet-5-5', 'Claude Sonnet 5.5 — cân bằng'],
      ['claude-haiku-5-5', 'Claude Haiku 5.5 — rẻ, việc đơn giản'],
    ],
    checkKey: (k) => /^sk-ant-[A-Za-z0-9_-]{20,}$/.test(k),
    keyHelp: 'Khoá Claude bắt đầu bằng sk-ant-',
  },
  gemini: {
    label: 'Google Gemini',
    keyPage: 'https://aistudio.google.com/apikey',
    defaultModel: 'gemini-3.5-flash',
    models: [
      ['gemini-3.5-flash', 'Gemini 3.5 Flash — nhanh, có gói miễn phí'],
      ['gemini-3.8-flash', 'Gemini 3.8 Flash'],
      ['gemini-3.5-flash-lite', 'Gemini 3.5 Flash-Lite — rẻ nhất'],
      ['gemini-3.1-pro', 'Gemini 3.1 Pro — việc khó'],
    ],
    checkKey: (k) => /^[A-Za-z0-9._-]{30,200}$/.test(k),
    keyHelp: 'Khoá Gemini lấy ở Google AI Studio (thường bắt đầu bằng AIza)',
  },
  chatgpt: {
    label: 'ChatGPT đăng nhập',
    keyPage: 'https://auth.openai.com/codex/device',
    defaultModel: 'gpt-6-luna',
    models: [['gpt-6-luna', 'GPT-6 Luna — như LA Video Studio']],
    login: true,
    checkKey: () => false,
    keyHelp: 'Đăng nhập bằng tài khoản ChatGPT (gói Plus/Pro…), không cần khoá API',
  },
  openai: {
    label: 'OpenAI ChatGPT',
    keyPage: 'https://platform.openai.com/api-keys',
    defaultModel: 'gpt-5-mini',
    models: [
      ['gpt-5-mini', 'GPT-5 mini — nhanh, rẻ'],
      ['gpt-5', 'GPT-5 — việc khó'],
      ['gpt-5-nano', 'GPT-5 nano — rẻ nhất, việc đơn giản'],
    ],
    checkKey: (k) => /^sk-[A-Za-z0-9_-]{20,300}$/.test(k) && !k.startsWith('sk-ant-'),
    keyHelp: 'Khoá OpenAI bắt đầu bằng sk- (trả theo mức dùng, không phải gói ChatGPT Plus)',
  },
};

// Giá USD / 1 triệu token (vào, ra). Gemini: theo bảng giá 11/2026; gói miễn phí thì không mất tiền (đây là ước tính nếu trả phí).
const PRICES = [
  ['claude-opus-5-5', 4, 20, 0.2], ['claude-sonnet-5-5', 2, 10, 0.1], ['claude-haiku-5-5', 0.1, 0.5, 0.01],
  ['claude-fable-5-2', 8, 40, 0.2], ['claude-opus', 5, 25, 0.5], ['claude-sonnet', 3, 15, 0.3], ['claude-haiku', 1, 5, 0.1],
  ['gemini-4-carbon', 2, 10], ['gemini-4-argon', 2, 10], ['gemini-4-hydrogen', 1.5, 7.5], ['gemini-3.1-pro', 2, 12],
  ['gemini-3.8-flash-lite', 0.3, 2.5], ['gemini-3.8-flash', 0.75, 3.75], ['gemini-3.6-flash', 0.75, 3.75],
  ['gemini-3.5-flash-lite', 0.3, 2.5], ['gemini-3.5-flash', 0.75, 3.75], ['gemini-3.1-flash-lite', 0.25, 1.5],
  ['gemini-3-flash', 0.5, 3], ['gemini', 0.75, 3.75], ['claude', 4, 20, 0.2],
  ['gpt-5-nano', 0.05, 0.4, 0.005], ['gpt-5-mini', 0.25, 2, 0.025], ['gpt-5', 1.25, 10, 0.125], ['gpt', 1.25, 10, 0.125],
];
function price(model) {
  const m = String(model || '').toLowerCase();
  const row = PRICES.find(([p]) => m === p || m.startsWith(p)) || ['?', 1, 5];
  return { in: row[1], out: row[2], cacheRead: row[3] ?? row[1] / 10 };
}
// Model Claude có tham số fallbacks phía server.
const CLAUDE_FALLBACK = new Set(['claude-fable-5-2', 'claude-fable-5-1', 'claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5']);

function modelLabel(provider, model) {
  const known = (PROVIDERS[provider]?.models || []).find(([id]) => id === model);
  return known ? known[1].split(' — ')[0] : model;
}

// ---------- Gemini / OpenAI (REST) ----------
class GeminiError extends Error {
  constructor(status, message, reason) {
    super(message);
    this.name = 'ProviderApiError';
    this.status = status;
    this.reason = reason || '';
    // Hết lượt / sai khoá / máy chủ lỗi / mạng => thử khoá khác được.
    this.failover = status === 429 || status === 401 || status === 403 || status >= 500 || status === 0
      || /API_KEY_INVALID|API key not valid|PERMISSION_DENIED|RESOURCE_EXHAUSTED|insufficient_quota|invalid_api_key/i.test(`${reason} ${message}`);
  }
}

async function geminiFetch(baseURL, key, path, { method = 'GET', body, signal, timeoutMs = 180000 } = {}) {
  const sigs = [AbortSignal.timeout(timeoutMs)];
  if (signal) sigs.push(signal);
  let res;
  try {
    res = await fetch(`${baseURL.replace(/\/$/, '')}/v1beta/${path}`, {
      method, signal: AbortSignal.any(sigs),
      headers: { 'x-goog-api-key': key, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    if (signal && signal.aborted) throw e;
    throw new GeminiError(0, `Không kết nối được Gemini (${e.name === 'TimeoutError' ? 'quá thời gian' : e.message})`);
  }
  const text = await res.text();
  let j = null;
  try { j = JSON.parse(text); } catch { /* không phải JSON */ }
  if (!res.ok) {
    const err = (j && j.error) || {};
    const reason = (err.details || []).map((d) => d.reason).filter(Boolean).join(',') || err.status || '';
    let msg = err.message || text.slice(0, 200) || `HTTP ${res.status}`;
    if (res.status === 429) msg = `Gemini hết lượt / gọi quá nhanh: ${msg}`;
    else if (/API_KEY_INVALID|API key not valid/i.test(`${reason} ${msg}`)) msg = 'Khoá Gemini sai hoặc đã bị thu hồi';
    throw new GeminiError(res.status, msg.slice(0, 300), reason);
  }
  return j;
}

// OpenAI Chat Completions (function calling).
async function openaiFetch(baseURL, key, path, { method = 'GET', body, signal, timeoutMs = 180000 } = {}) {
  const sigs = [AbortSignal.timeout(timeoutMs)];
  if (signal) sigs.push(signal);
  let res;
  try {
    res = await fetch(`${baseURL.replace(/\/$/, '')}/v1/${path}`, {
      method, signal: AbortSignal.any(sigs),
      headers: { authorization: `Bearer ${key}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    if (signal && signal.aborted) throw e;
    throw new GeminiError(0, `Không kết nối được OpenAI (${e.name === 'TimeoutError' ? 'quá thời gian' : e.message})`);
  }
  const text = await res.text();
  let j = null;
  try { j = JSON.parse(text); } catch { /* không phải JSON */ }
  if (!res.ok) {
    const err = (j && j.error) || {};
    const reason = err.code || err.type || '';
    let msg = err.message || text.slice(0, 200) || `HTTP ${res.status}`;
    if (reason === 'insufficient_quota') msg = 'Tài khoản OpenAI hết tiền / hết hạn mức — nạp thêm ở platform.openai.com';
    else if (res.status === 429) msg = `OpenAI: gọi quá nhanh — ${msg}`;
    else if (res.status === 401 || reason === 'invalid_api_key') msg = 'Khoá OpenAI sai hoặc đã bị thu hồi';
    else if (reason === 'model_not_found') msg = 'Khoá OpenAI không dùng được model này (kiểm tra tên model)';
    throw new GeminiError(res.status, String(msg).slice(0, 300), reason);
  }
  return j;
}
const openaiChat = (baseURL, key, body, signal) => openaiFetch(baseURL, key, 'chat/completions', { method: 'POST', body, signal });

const geminiGenerate = (baseURL, key, model, body, signal) =>
  geminiFetch(baseURL, key, `models/${encodeURIComponent(model)}:generateContent`, { method: 'POST', body, signal });

async function listModels(entry, key, { anthropicBaseURL, geminiBaseURL, openaiBaseURL }) {
  if (entry.provider === 'openai') {
    const j = await openaiFetch(openaiBaseURL, key, 'models', { timeoutMs: 30000 });
    // Bỏ model không trò chuyện được (ảnh, giọng, embedding, kiểm duyệt…).
    return [...new Set((j.data || []).map((m) => m.id).filter((id) => id && /^(gpt|o\d|chatgpt)/i.test(id)
      && !/(image|audio|realtime|tts|transcribe|search|embedding|moderation|dall-e|whisper|instruct)/i.test(id)))].sort();
  }
  if (entry.provider === 'gemini') {
    const out = [];
    let token = '';
    for (let i = 0; i < 5; i++) {
      const j = await geminiFetch(geminiBaseURL, key, `models?pageSize=1000${token ? `&pageToken=${encodeURIComponent(token)}` : ''}`, { timeoutMs: 30000 });
      for (const m of j.models || []) {
        if ((m.supportedGenerationMethods || []).includes('generateContent')) out.push(String(m.name).replace(/^models\//, ''));
      }
      token = j.nextPageToken;
      if (!token) break;
    }
    return out.sort();
  }
  const client = new Anthropic({ apiKey: key, baseURL: anthropicBaseURL, maxRetries: 1, timeout: 30000 });
  const out = [];
  for await (const m of client.models.list({ limit: 100 })) out.push(m.id);
  return out;
}

module.exports = { PROVIDERS, price, modelLabel, CLAUDE_FALLBACK, GeminiError, ProviderError: GeminiError, geminiGenerate, openaiChat, listModels };
