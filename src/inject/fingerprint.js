// Chạy trong MỌI frame của trang, trước mọi script của web (Playwright addInitScript).
// Biến FP bên dưới được launcher thay bằng JSON fingerprint của profile.
//
// Giới hạn đã biết (ghi rõ để không kỳ vọng sai):
//  - Không áp dụng trong Web Worker / Service Worker (worker vẫn thấy giá trị thật).
//  - CSS media query (device-width) vẫn theo màn hình thật.
//  - Kỹ thuật kiểm tra sâu (so sánh prototype, timing) có thể nhận ra sửa đổi bằng JS;
//    muốn kín hơn phải dùng bản Chromium vá ở mức C++.
(() => {
  const FP = __LAPB_FP__;
  const nativeToString = Function.prototype.toString;
  const fakeSrc = new WeakMap();

  // Bỏ các dòng stack của script này khỏi lỗi (để lỗi trông như ném ra từ hàm gốc).
  // Launcher gắn "//# sourceURL=<FP.src ngẫu nhiên>" vào cuối script => chỉ lọc đúng khung của script này.
  const SRC = String(FP.src || '');
  const ownFrame = (l) => SRC && (l.includes(`(${SRC}:`) || l.trim().startsWith(`at ${SRC}:`) || /^\s+at Reflect\.apply \(<anonymous>\)$/.test(l));
  const clean = (e) => {
    try {
      if (e && typeof e.stack === 'string') e.stack = e.stack.split('\n').filter((l) => !ownFrame(l)).join('\n');
    } catch { /* bỏ qua */ }
    return e;
  };
  const call = (fn, self, args) => { try { return Reflect.apply(fn, self, args); } catch (e) { throw clean(e); } };

  // Hàm thuộc realm (frame) khác cùng origin: nhờ toString của realm đó (nơi đã đăng ký mã giả).
  const otherRealmSource = (fn) => {
    const wins = [];
    try { for (let w = window; w.parent && w.parent !== w; w = w.parent) wins.push(w.parent); } catch { /* khác origin */ }
    const walk = (w, depth) => {
      if (depth > 3) return;
      try { for (let i = 0; i < w.frames.length; i++) { wins.push(w.frames[i]); walk(w.frames[i], depth + 1); } } catch { /* khác origin */ }
    };
    try { walk(window.top, 0); } catch { /* khác origin */ }
    for (const w of wins) {
      try {
        if (w === window || !w.Function || w.Function === Function) continue;
        if (fn instanceof w.Function) return Reflect.apply(w.Function.prototype.toString, fn, []);
      } catch { /* khác origin hoặc đã đóng */ }
    }
    return undefined;
  };

  // toString giả "native code" cho các hàm đã thay. Dùng hàm thường (không Proxy) để không lộ qua stack.
  const toString = {
    toString() {
      if (fakeSrc.has(this)) return fakeSrc.get(this);
      if (typeof this === 'function' && !(this instanceof Function)) {
        const s = otherRealmSource(this);
        if (s !== undefined) return s;
      }
      return call(nativeToString, this, []);
    },
  }.toString;
  fakeSrc.set(toString, call(nativeToString, nativeToString, []));
  Object.defineProperty(Function.prototype, 'toString', { value: toString, writable: true, enumerable: false, configurable: true });
  const disguise = (fake, orig) => { fakeSrc.set(fake, call(nativeToString, orig, [])); return fake; };

  // Thay getter trên prototype. Gọi getter gốc trước để giữ hành vi "Illegal invocation".
  function patchGetter(proto, prop, value) {
    if (!proto) return;
    const d = Object.getOwnPropertyDescriptor(proto, prop);
    if (!d || !d.get) return;
    const orig = d.get;
    const get = Object.getOwnPropertyDescriptor({ get [prop]() { call(orig, this, []); return value; } }, prop).get;
    Object.defineProperty(proto, prop, { ...d, get: disguise(get, orig) });
  }

  // Thay method trên prototype, giữ name/length.
  function patchMethod(proto, name, makeImpl) {
    if (!proto) return;
    const d = Object.getOwnPropertyDescriptor(proto, name);
    if (!d || typeof d.value !== 'function') return;
    const orig = d.value;
    const impl = makeImpl(orig);
    const fn = { [name](...args) { try { return impl.call(this, args); } catch (e) { throw clean(e); } } }[name];
    Object.defineProperty(fn, 'length', { value: orig.length });
    Object.defineProperty(proto, name, { ...d, value: disguise(fn, orig) });
  }

  // ---- PRNG theo seed của profile: cùng profile + cùng dữ liệu => cùng kết quả ----
  const hash = (a, b) => {
    let h = (FP.seed ^ Math.imul(a, 0x9e3779b1) ^ Math.imul(b, 0x85ebca6b)) >>> 0;
    h = Math.imul(h ^ (h >>> 16), 0x7feb352d);
    h = Math.imul(h ^ (h >>> 15), 0x846ca68b);
    return (h ^ (h >>> 16)) >>> 0;
  };

  // ---- Phần cứng & màn hình ----
  patchGetter(Navigator.prototype, 'hardwareConcurrency', FP.hardwareConcurrency);
  if ('deviceMemory' in Navigator.prototype) patchGetter(Navigator.prototype, 'deviceMemory', FP.deviceMemory);
  const sw = FP.screen.width, sh = FP.screen.height;
  patchGetter(Screen.prototype, 'width', sw);
  patchGetter(Screen.prototype, 'height', sh);
  patchGetter(Screen.prototype, 'availWidth', sw);
  patchGetter(Screen.prototype, 'availHeight', sh - 40); // chừa thanh taskbar Windows
  // navigator.languages khớp header Accept-Language (Chrome trả cùng một mảng đóng băng mỗi lần gọi).
  if (Array.isArray(FP.languages) && FP.languages.length) {
    patchGetter(Navigator.prototype, 'languages', Object.freeze(FP.languages.slice()));
  }

  // ---- Canvas: nhiễu rất nhỏ, xác định theo seed (mỗi profile một "chữ ký" canvas riêng) ----
  // Chỉ chạm vào điểm ảnh ở CẠNH (khác điểm bên phải/bên dưới) và hoàn toàn đục => vùng tô màu trơn
  // vẫn đọc ra đúng màu; nhiễu tính theo toạ độ tuyệt đối => đọc vùng con hay cả ảnh đều nhất quán.
  if (FP.noise && FP.noise.canvas) {
    const CAP = 4e6; // canvas lớn hơn (video, game) không thêm nhiễu: tránh chậm
    // data: điểm ảnh vùng [ax, ay, w, h] (sửa tại chỗ); right/bottom: cột bên phải và hàng bên dưới vùng
    // (null nếu nằm ngoài canvas — điểm ngoài canvas coi như giống => mép canvas không tính là cạnh).
    // So sánh theo từng điểm ảnh 32-bit cho nhanh; chỉ đọc giá trị gốc trước khi sửa nên sửa tại chỗ vẫn đúng.
    const addNoise = (data, w, h, ax, ay, right, bottom) => {
      const d32 = new Uint32Array(data.buffer, data.byteOffset, w * h);
      const r32 = right ? new Uint32Array(right.buffer, right.byteOffset, h) : null;
      const b32 = bottom ? new Uint32Array(bottom.buffer, bottom.byteOffset, w) : null;
      for (let y = 0; y < h; y++) {
        const row = y * w;
        for (let x = 0; x < w; x++) {
          const v = d32[row + x];
          if ((v >>> 24) !== 255) continue; // chỉ điểm ảnh đục hoàn toàn
          const rv = x + 1 < w ? d32[row + x + 1] : (r32 ? r32[y] : v);
          const bv = y + 1 < h ? d32[row + w + x] : (b32 ? b32[x] : v);
          if (rv === v && bv === v) continue;
          const color = ((v & 0xff) << 16) | (v & 0xff00) | ((v >>> 16) & 0xff);
          const hv = (hash(ax + x, ay + y) ^ color) >>> 0;
          if (hv % 53 !== 0) continue;
          data[(row + x) * 4 + (hv % 3)] ^= 1; // lật bit thấp nhất của 1 kênh màu
        }
      }
    };

    // Chỉ thêm nhiễu cho canvas 2D (canvas WebGL đọc lại qua drawImage có thể ra trắng).
    const is2d = new WeakSet();
    const trackContext = (proto) => patchMethod(proto, 'getContext', (orig) => function (args) {
      const ctx = Reflect.apply(orig, this, args);
      if (ctx && String(args[0]).toLowerCase() === '2d') is2d.add(this);
      return ctx;
    });
    trackContext(HTMLCanvasElement.prototype);
    if (typeof OffscreenCanvas !== 'undefined') trackContext(OffscreenCanvas.prototype);

    const rawGID = new Map(); // prototype -> getImageData gốc
    const patchGetImageData = (proto) => {
      if (!proto) return;
      const orig = proto.getImageData;
      rawGID.set(proto, orig);
      patchMethod(proto, 'getImageData', () => function (args) {
        const img = Reflect.apply(orig, this, args); // lỗi (tham số sai, canvas tainted) ném y như gốc
        const w = img.width, h = img.height;
        const sx = Number(args[0]) | 0, sy = Number(args[1]) | 0;
        if (Number(args[2]) < 0 || Number(args[3]) < 0 || w * h > CAP) return img;
        const cv = this.canvas;
        const cw = cv ? cv.width : sx + w, chh = cv ? cv.height : sy + h;
        const right = sx + w < cw ? Reflect.apply(orig, this, [sx + w, sy, 1, h]).data : null;
        const bottom = sy + h < chh ? Reflect.apply(orig, this, [sx, sy + h, w, 1]).data : null;
        addNoise(img.data, w, h, sx, sy, right, bottom);
        return img;
      });
    };
    patchGetImageData(CanvasRenderingContext2D.prototype);
    if (typeof OffscreenCanvasRenderingContext2D !== 'undefined') patchGetImageData(OffscreenCanvasRenderingContext2D.prototype);

    // Bản sao có nhiễu để toDataURL/toBlob/convertToBlob ra cùng điểm ảnh như getImageData.
    // Chỉ ghi lại đúng các điểm ảnh bị đổi (tránh làm lệch điểm ảnh bán trong suốt khi put/get).
    const noisyCopy = (canvas, make) => {
      const w = canvas.width, h = canvas.height;
      if (!w || !h || w * h > CAP || !is2d.has(canvas)) return null;
      const c = make(w, h);
      const cx = c.getContext('2d');
      cx.drawImage(canvas, 0, 0);
      const raw = Reflect.apply(rawGID.get(Object.getPrototypeOf(cx)), cx, [0, 0, w, h]); // canvas tainted => ném => dùng bản gốc
      const noisy = new ImageData(new Uint8ClampedArray(raw.data), w, h);
      addNoise(noisy.data, w, h, 0, 0, null, null);
      const a = raw.data, b = noisy.data;
      for (let i = 0; i < a.length; i += 4) {
        if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2]) {
          const px = (i >> 2) % w, py = ((i >> 2) / w) | 0;
          cx.putImageData(noisy, 0, 0, px, py, 1, 1);
        }
      }
      return c;
    };
    const tryCopy = (canvas, make) => { try { return noisyCopy(canvas, make); } catch { return null; } };

    const makeEl = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };
    patchMethod(HTMLCanvasElement.prototype, 'toDataURL', (orig) => function (args) {
      return Reflect.apply(orig, tryCopy(this, makeEl) || this, args);
    });
    patchMethod(HTMLCanvasElement.prototype, 'toBlob', (orig) => function (args) {
      return Reflect.apply(orig, tryCopy(this, makeEl) || this, args);
    });
    if (typeof OffscreenCanvas !== 'undefined') {
      patchMethod(OffscreenCanvas.prototype, 'convertToBlob', (orig) => function (args) {
        return Reflect.apply(orig, tryCopy(this, (w, h) => new OffscreenCanvas(w, h)) || this, args);
      });
    }
  }

  // ---- Audio: lệch cực nhỏ (không nghe thấy), bỏ qua mẫu im lặng (= 0) ----
  if (FP.noise && FP.noise.audio && typeof AudioBuffer !== 'undefined') {
    const STEP = 97;
    const delta = (i, ch) => ((hash(i, ch + 1) % 1000) - 500) * 1e-10;
    const touched = new WeakMap(); // AudioBuffer -> Set(kênh đã thêm nhiễu tại chỗ)
    const isTouched = (buf, ch) => !!(touched.get(buf) && touched.get(buf).has(ch));
    patchMethod(AudioBuffer.prototype, 'getChannelData', (orig) => function (args) {
      const arr = Reflect.apply(orig, this, args);
      const ch = Number(args[0]) | 0;
      if (!isTouched(this, ch)) {
        if (!touched.has(this)) touched.set(this, new Set());
        touched.get(this).add(ch);
        for (let i = 0; i < arr.length; i += STEP) if (arr[i] !== 0) arr[i] += delta(i, ch);
      }
      return arr;
    });
    // copyFromChannel phải khớp getChannelData (cùng công thức theo chỉ số tuyệt đối)
    patchMethod(AudioBuffer.prototype, 'copyFromChannel', (orig) => function (args) {
      const r = Reflect.apply(orig, this, args);
      const dest = args[0];
      const ch = Number(args[1]) | 0;
      const start = Number(args[2]) | 0;
      if (dest && dest.length && !isTouched(this, ch)) {
        const first = (STEP - (start % STEP)) % STEP;
        for (let j = first; j < dest.length; j += STEP) if (dest[j] !== 0) dest[j] += delta(start + j, ch);
      }
      return r;
    });
  }
})();
