'use strict';
// Driver cho bộ công cụ trình duyệt của Claude (browser_toolset_20260801): AI đọc trang, bấm, gõ, cuộn, chụp màn hình
// trên đúng BrowserContext (Playwright) của một profile đang mở. Không bật javascript_exec / file_upload /
// read_console / read_network: AI chỉ thao tác như người dùng, không chạy mã tuỳ ý trong trang có phiên đăng nhập.
const { BetaAbstractBrowserToolset20260801, ToolError } = require('@anthropic-ai/sdk/helpers/beta/toolsets');

const MAX_TEXT = 15000;      // ký tự tối đa trả về cho get_page_text
const MAX_TREE = 20000;      // ký tự tối đa cho read_page / find
const KEY_NAMES = {
  ctrl: 'Control', control: 'Control', cmd: 'Meta', command: 'Meta', meta: 'Meta', super: 'Meta', win: 'Meta',
  alt: 'Alt', option: 'Alt', shift: 'Shift', enter: 'Enter', return: 'Enter', esc: 'Escape', escape: 'Escape',
  tab: 'Tab', space: 'Space', backspace: 'Backspace', delete: 'Delete', del: 'Delete', home: 'Home', end: 'End',
  pageup: 'PageUp', page_up: 'PageUp', pagedown: 'PageDown', page_down: 'PageDown', up: 'ArrowUp', down: 'ArrowDown',
  left: 'ArrowLeft', right: 'ArrowRight', arrowup: 'ArrowUp', arrowdown: 'ArrowDown', arrowleft: 'ArrowLeft', arrowright: 'ArrowRight',
  insert: 'Insert',
};
const MEMBERS_OFF = {
  // các thành viên không phục vụ (lớp con không cài) SDK tự báo tắt; liệt kê để rõ ý đồ
  javascript_exec: { enabled: false }, file_upload: { enabled: false }, read_console: { enabled: false }, read_network: { enabled: false },
};

function chord(s) {
  return String(s).split('+').map((k) => {
    const t = k.trim();
    if (!t) return '+';
    const m = KEY_NAMES[t.toLowerCase()];
    if (m) return m;
    if (/^f\d{1,2}$/i.test(t)) return t.toUpperCase();
    return t.length === 1 ? t : t[0].toUpperCase() + t.slice(1);
  }).join('+');
}

// ----- mã chạy trong trang: liệt kê phần tử (trả về văn bản + danh sách element để giữ handle) -----
// Chạy trong ngữ cảnh trang qua evaluateHandle; không ghi thuộc tính nào vào DOM.
function pageScan(opts) {
  const { mode, depth, query, start, root } = opts;
  const INTERACTIVE = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=option],[role=switch],[role=combobox],[role=textbox],[role=searchbox],[contenteditable=""],[contenteditable=true],[tabindex]:not([tabindex="-1"])';
  const vw = innerWidth; const vh = innerHeight;
  const els = []; const lines = [];
  const clip = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
  const visible = (el) => {
    const st = getComputedStyle(el);
    if (st.visibility === 'hidden' || st.display === 'none' || Number(st.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    if (mode !== 'all' && (r.bottom < 0 || r.right < 0 || r.top > vh || r.left > vw)) return false;
    return true;
  };
  const roleOf = (el) => {
    const r = el.getAttribute('role'); if (r) return r;
    const tag = el.tagName.toLowerCase();
    if (tag === 'a') return 'link';
    if (tag === 'button' || tag === 'summary') return 'button';
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'input') {
      const t = (el.type || 'text').toLowerCase();
      if (t === 'checkbox' || t === 'radio') return t;
      if (['submit', 'button', 'reset', 'image'].includes(t)) return 'button';
      return t === 'search' ? 'searchbox' : 'textbox';
    }
    if (/^h[1-6]$/.test(tag)) return 'heading';
    if (tag === 'img') return 'img';
    if (el.isContentEditable) return 'textbox';
    return null;
  };
  const nameOf = (el) => {
    const a = el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('alt');
    if (a) return a;
    const lb = el.getAttribute('aria-labelledby');
    if (lb) { const t = lb.split(/\s+/).map((i) => document.getElementById(i)?.innerText || '').join(' '); if (t.trim()) return t; }
    if (el.labels && el.labels[0]) return el.labels[0].innerText;
    if (el.tagName === 'INPUT' && ['submit', 'button', 'reset'].includes(el.type)) return el.value;
    if (el.placeholder) return el.placeholder;
    return el.innerText || el.textContent || '';
  };
  const describe = (el) => {
    const role = roleOf(el) || el.tagName.toLowerCase();
    let s = `${role} "${clip(nameOf(el), 100)}"`;
    if (role === 'link' && el.getAttribute('href')) s += ` href="${clip(el.getAttribute('href'), 80)}"`;
    if (role === 'textbox' || role === 'searchbox' || role === 'combobox') {
      const v = el.isContentEditable ? el.innerText : el.value;
      if (v) s += ` value="${clip(el.type === 'password' ? '••••' : v, 80)}"`;
      if (el.placeholder && nameOf(el) !== el.placeholder) s += ` placeholder="${clip(el.placeholder, 60)}"`;
    }
    if (role === 'checkbox' || role === 'radio' || role === 'switch') s += el.checked || el.getAttribute('aria-checked') === 'true' ? ' (đã chọn)' : ' (chưa chọn)';
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') s += ' (bị khoá)';
    if (role === 'heading') s = `heading${el.tagName[1]} "${clip(el.innerText, 120)}"`;
    return s;
  };
  const isInteractive = (el) => el.matches(INTERACTIVE) || el.isContentEditable;
  const directText = (el) => {
    let t = '';
    for (const n of el.childNodes) if (n.nodeType === 3) t += n.textContent;
    return t.replace(/\s+/g, ' ').trim();
  };
  const add = (el, text, d) => {
    els.push(el);
    lines.push(`${'  '.repeat(Math.min(d, 12))}${text} [ref_${start + els.length}]`);
  };

  if (mode === 'find') {
    const norm = (s) => String(s || '').toLowerCase().normalize('NFC');
    const words = norm(query).split(/\s+/).filter(Boolean);
    const all = document.querySelectorAll('body *');
    for (const el of all) {
      if (els.length >= 25) break;
      const inter = isInteractive(el);
      const own = inter ? nameOf(el) + ' ' + (el.placeholder || '') + ' ' + (el.getAttribute('href') || '') : directText(el);
      if (!own) continue;
      const hay = norm(own + ' ' + (roleOf(el) || ''));
      if (!words.every((w) => hay.includes(w))) continue;
      if (!visible(el)) continue;
      add(el, inter ? describe(el) : `text "${clip(own, 120)}"`, 0);
    }
    return { text: lines.join('\n'), els };
  }

  const maxDepth = depth || 15;
  const walk = (node, d, ld) => {
    if (d > maxDepth * 4 || lines.length > 1500) return;
    for (const el of node.children) {
      const tag = el.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE' || tag === 'SVG' || tag === 'svg') continue;
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden') continue;
      let next = ld;
      const inter = isInteractive(el);
      const role = roleOf(el);
      if (ld < maxDepth && visible(el)) {
        if (inter) { add(el, describe(el), ld); next = ld + 1; }
        else if (mode !== 'interactive' && (role === 'heading' || (role === 'img' && el.alt))) { add(el, describe(el), ld); next = ld + 1; }
        else if (mode !== 'interactive') {
          const t = directText(el);
          if (t.length > 1) lines.push(`${'  '.repeat(Math.min(ld, 12))}text "${clip(t, 160)}"`);
        }
      }
      if (inter && (el.tagName === 'SELECT' || el.tagName === 'BUTTON' || el.tagName === 'A') && el.querySelector) {
        if (el.tagName === 'SELECT') {
          const opts = [...el.options].slice(0, 30).map((o) => `${o.selected ? '•' : ''}${clip(o.text, 40)}`).join(' | ');
          if (opts) lines.push(`${'  '.repeat(Math.min(next, 12))}options: ${opts}`);
        }
        continue; // nội dung bên trong nút/link đã nằm trong tên
      }
      walk(el, d + 1, next);
      if (el.shadowRoot) walk(el.shadowRoot, d + 1, next);
    }
  };
  walk(root || document.body || document.documentElement, 0, 0);
  const head = `Trang: ${document.title} — ${location.href}\nKhung nhìn ${vw}x${vh}, đã cuộn ${Math.round(scrollY)}/${Math.max(0, document.documentElement.scrollHeight - vh)}px`;
  return { text: head + '\n' + lines.join('\n'), els };
}

class LaBrowserToolset extends BetaAbstractBrowserToolset20260801 {
  // context: BrowserContext của Playwright. hooks.confirm: (info) => Promise<boolean>.
  constructor({ context, confirm, onEvent }) {
    super({
      configs: MEMBERS_OFF,
      browserState: (ctx) => this._state(ctx),
      confirm: confirm ? (ctx) => confirm(ctx, this) : undefined,
      urlPolicy: (_c, url) => {
        if (['back', 'forward', 'reload'].includes(url)) return;
        if (!/^https?:\/\//i.test(url) && !/^about:blank$/i.test(url)) throw new ToolError('Chỉ mở được địa chỉ http:// hoặc https://');
      },
    });
    this.context = context;
    this.onEvent = onEvent || (() => {});
    this.tabs = new Map();      // tabId -> page
    this.ids = new WeakMap();   // page -> tabId
    this.refs = new WeakMap();  // page -> Map(ref -> ElementHandle)
    this.refCount = 0;
    this.changes = [];
    this.seq = 0;
    this.active = null;
    for (const p of context.pages()) this._register(p, false);
    this._onPage = (p) => this._register(p, true);
    context.on('page', this._onPage);
  }

  _register(page, opened) {
    if (this.ids.has(page)) return this.ids.get(page);
    const id = `tab_${++this.seq}`;
    this.tabs.set(id, page);
    this.ids.set(page, id);
    if (opened) this.changes.push({ type: 'tab_opened', tab_id: id });
    if (!this.active || opened) this.active = id;
    page.on('close', () => {
      this.tabs.delete(id);
      if (this.active === id) this.active = [...this.tabs.keys()].pop() || null;
    });
    page.on('dialog', (d) => {
      this.changes.push({ type: 'dialog_dismissed', kind: d.type(), message: String(d.message()).slice(0, 300) });
      d.dismiss().catch(() => {});
    });
    page.on('framenavigated', (f) => { if (f === page.mainFrame()) this._dropRefs(page); });
    return id;
  }

  _dropRefs(page) {
    const m = this.refs.get(page);
    if (m) for (const h of m.values()) h.dispose().catch(() => {});
    this.refs.delete(page);
  }

  async page(tabId) {
    const id = tabId || this.active;
    let p = id && this.tabs.get(id);
    if (!p && !tabId) {
      p = await this.context.newPage();
      this._register(p, false);
    }
    if (!p) throw new ToolError(`Không có tab ${tabId}`);
    return p;
  }

  async _state() {
    const tabs = [];
    for (const [id, p] of this.tabs) {
      let title = '';
      try { title = await p.title(); } catch { /* tab đang tải */ }
      tabs.push({ tab_id: id, title: title.slice(0, 200), url: p.url(), active: id === this.active });
    }
    const changes = this.changes.splice(0);
    return changes.length ? { tabs, state_changes: changes } : { tabs };
  }

  async _scan(page, opts) {
    const h = await page.evaluateHandle(pageScan, { ...opts, start: this.refCount });
    try {
      const text = await (await h.getProperty('text')).jsonValue();
      const arr = await h.getProperty('els');
      const props = await arr.getProperties();
      let map = this.refs.get(page);
      if (!map) { map = new Map(); this.refs.set(page, map); }
      const n = props.size;
      for (let i = 0; i < n; i++) {
        const el = props.get(String(i)).asElement();
        if (el) map.set(`ref_${this.refCount + i + 1}`, el);
      }
      this.refCount += n;
      await arr.dispose();
      return text;
    } finally { await h.dispose().catch(() => {}); }
  }

  async _el(page, ref) {
    const h = this.refs.get(page)?.get(ref);
    if (!h) throw new ToolError(`Không còn phần tử ${ref} (trang đã đổi) — gọi read_page hoặc find để lấy ref mới`);
    const ok = await h.evaluate((e) => e.isConnected).catch(() => false);
    if (!ok) throw new ToolError(`Phần tử ${ref} không còn trên trang — gọi read_page hoặc find lại`);
    return h;
  }

  // Mô tả phần tử AI sắp thao tác (cho việc hỏi duyệt). Trả về { text, editable }.
  async describeTarget(input) {
    try {
      const page = await this.page(input.tab_id);
      const t = input.target;
      const arg = {};
      if (t && t.type === 'ref') arg.el = await this._el(page, t.ref);
      else if (t && t.type === 'coordinate') { arg.x = t.x; arg.y = t.y; }
      return await page.evaluate((a) => {
        const e = a.el || (a.x != null ? document.elementFromPoint(a.x, a.y) : document.activeElement);
        const act = document.activeElement;
        const editable = !!act && (act.tagName === 'TEXTAREA' || act.isContentEditable);
        if (!e) return { text: '', editable };
        const btn = e.closest('button,a,[role=button],[role=link],input,label') || e;
        const txt = [btn.getAttribute('aria-label'), btn.getAttribute('title'), btn.tagName === 'INPUT' ? btn.value : '', btn.innerText].filter(Boolean).join(' ');
        return { text: String(txt).replace(/\s+/g, ' ').trim().slice(0, 160), editable };
      }, arg);
    } catch { return { text: '', editable: false }; }
  }

  async shot(page, clip) {
    const buf = await page.screenshot({ type: 'jpeg', quality: 70, scale: 'css', clip, timeout: 15000 });
    return buf.toString('base64');
  }

  async _click(input, opts) {
    const page = await this.page(input.tab_id);
    const modifiers = input.modifiers ? chord(input.modifiers).split('+').filter(Boolean) : undefined;
    const t = input.target;
    if (t.type === 'ref') {
      const el = await this._el(page, t.ref);
      await el.scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => {});
      if (opts.hover) await el.hover({ timeout: 8000 });
      else await el.click({ ...opts, modifiers, timeout: 8000 });
    } else {
      if (opts.hover) await page.mouse.move(t.x, t.y);
      else await page.mouse.click(t.x, t.y, { button: opts.button, clickCount: opts.clickCount, delay: 30 });
    }
    await page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(400);
  }

  async execute(ctx, name, input) {
    this.onEvent({ type: 'action', member: name, input });
    return super.execute(ctx, name, input);
  }

  async navigate(_ctx, input) {
    const page = await this.page(input.tab_id);
    let res;
    if (input.url === 'back') res = await page.goBack({ timeout: 30000 });
    else if (input.url === 'forward') res = await page.goForward({ timeout: 30000 });
    else if (input.url === 'reload') res = await page.reload({ timeout: 30000 });
    else res = await page.goto(input.url, { timeout: 45000, waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(800);
    return { url: page.url(), status: res ? res.status() : undefined, title: await page.title().catch(() => '') };
  }

  async screenshot(_ctx, input) {
    const page = await this.page(input.tab_id);
    const data = await this.shot(page);
    this.onEvent({ type: 'screenshot', data });
    return { data, mediaType: 'image/jpeg' };
  }

  async zoom(_ctx, input) {
    const page = await this.page(input.tab_id);
    const [x0, y0, x1, y1] = input.region || [];
    if (![x0, y0, x1, y1].every(Number.isFinite) || x1 <= x0 || y1 <= y0) throw new ToolError('region phải là [x0, y0, x1, y1]');
    return { data: await this.shot(page, { x: x0, y: y0, width: x1 - x0, height: y1 - y0 }), mediaType: 'image/jpeg' };
  }

  left_click(_c, input) { return this._click(input, {}); }
  right_click(_c, input) { return this._click(input, { button: 'right' }); }
  double_click(_c, input) { return this._click(input, { clickCount: 2 }); }
  triple_click(_c, input) { return this._click(input, { clickCount: 3 }); }
  hover(_c, input) { return this._click(input, { hover: true }); }

  async scroll(_c, input) {
    const page = await this.page(input.tab_id);
    const n = Math.max(1, Math.min(10, input.scroll_amount || 3)) * 100;
    const d = input.scroll_direction;
    const t = input.target || {};
    const vp = page.viewportSize() || { width: 1280, height: 720 };
    await page.mouse.move(Number.isFinite(t.x) ? t.x : vp.width / 2, Number.isFinite(t.y) ? t.y : vp.height / 2);
    await page.mouse.wheel(d === 'left' ? -n : d === 'right' ? n : 0, d === 'up' ? -n : d === 'down' ? n : 0);
    await page.waitForTimeout(500);
  }

  async scroll_to(_c, input) {
    const page = await this.page(input.tab_id);
    await (await this._el(page, input.target.ref)).scrollIntoViewIfNeeded({ timeout: 5000 });
  }

  async type_(_c, input) {
    const page = await this.page(input.tab_id);
    await page.keyboard.type(String(input.text), { delay: 35 });
  }

  async key(_c, input) {
    const page = await this.page(input.tab_id);
    const times = Math.max(1, Math.min(50, input.repeat || 1));
    for (let i = 0; i < times; i++) {
      for (const k of String(input.text).trim().split(/\s+/)) await page.keyboard.press(chord(k));
    }
    await page.waitForTimeout(300);
  }

  async form_input(_c, input) {
    const page = await this.page(input.tab_id);
    const el = await this._el(page, input.target.ref);
    const kind = await el.evaluate((e) => (e.tagName === 'SELECT' ? 'select' : (e.type === 'checkbox' || e.type === 'radio') ? 'check' : 'text'));
    if (kind === 'select') {
      const v = String(input.value);
      await el.selectOption([{ label: v }]).catch(() => el.selectOption(v));
    } else if (kind === 'check') await el.setChecked(input.value === true || input.value === 'true');
    else await el.fill(String(input.value));
  }

  async read_page(_c, input) {
    const page = await this.page(input.tab_id);
    let root = null;
    if (input.ref) root = await this._el(page, input.ref);
    const mode = input.filter === 'interactive' ? 'interactive' : input.filter === 'all' ? 'all' : 'visible';
    let text = await this._scan(page, { mode, depth: input.depth || 15, root });
    if (text.length > MAX_TREE) text = text.slice(0, MAX_TREE) + '\n… (bị cắt — dùng find hoặc read_page với ref để xem phần cần)';
    return text;
  }

  async find(_c, input) {
    const page = await this.page(input.tab_id);
    const text = await this._scan(page, { mode: 'find', query: String(input.query || '') });
    return text || `Không thấy phần tử nào khớp "${input.query}" (chỉ tìm phần đang hiển thị)`;
  }

  async get_page_text(_c, input) {
    const page = await this.page(input.tab_id);
    let t = await page.evaluate(() => `${document.title}\n${location.href}\n\n${document.body ? document.body.innerText : ''}`);
    t = t.replace(/\n{3,}/g, '\n\n');
    if (t.length > MAX_TEXT) t = t.slice(0, MAX_TEXT) + '\n… (đã cắt bớt)';
    return t;
  }

  async wait(_c, input) {
    const s = Math.max(0, Math.min(30, Number(input.duration) || 1));
    await new Promise((r) => setTimeout(r, s * 1000));
  }

  async new_tab() {
    const p = await this.context.newPage();
    const id = this._register(p, false);
    this.active = id;
    return { tab_id: id, title: '', url: p.url(), active: true };
  }

  async list_tabs() { return (await this._state()).tabs; }

  async switch_tab(_c, input) {
    const p = this.tabs.get(input.tab_id);
    if (!p) throw new ToolError(`Không có tab ${input.tab_id}`);
    this.active = input.tab_id;
    await p.bringToFront().catch(() => {});
    return { tab_id: input.tab_id, title: await p.title().catch(() => ''), url: p.url(), active: true };
  }

  async close_tab(_c, input) {
    const p = this.tabs.get(input.tab_id);
    if (!p) throw new ToolError(`Không có tab ${input.tab_id}`);
    await p.close();
  }

  async close() {
    await super.close();
    this.context.off('page', this._onPage);
    for (const p of this.tabs.values()) this._dropRefs(p);
  }
}

module.exports = { LaBrowserToolset, chord, pageScan };
