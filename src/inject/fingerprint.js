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

  // ---- toString giả "native code" cho các hàm đã thay ----
  const nativeToString = Function.prototype.toString;
  const fakeSrc = new WeakMap();
  const toStringProxy = new Proxy(nativeToString, {
    apply(target, thisArg, args) {
      if (fakeSrc.has(thisArg)) return fakeSrc.get(thisArg);
      return Reflect.apply(target, thisArg, args);
    },
  });
  fakeSrc.set(toStringProxy, Reflect.apply(nativeToString, nativeToString, []));
  Object.defineProperty(Function.prototype, 'toString', { value: toStringProxy, writable: true, enumerable: false, configurable: true });
  const disguise = (fake, orig) => { fakeSrc.set(fake, Reflect.apply(nativeToString, orig, [])); return fake; };

  // Thay getter trên prototype. Gọi getter gốc trước để giữ hành vi "Illegal invocation".
  function patchGetter(proto, prop, value) {
    if (!proto) return;
    const d = Object.getOwnPropertyDescriptor(proto, prop);
    if (!d || !d.get) return;
    const orig = d.get;
    const get = Object.getOwnPropertyDescriptor({ get [prop]() { Reflect.apply(orig, this, []); return value; } }, prop).get;
    Object.defineProperty(proto, prop, { ...d, get: disguise(get, orig) });
  }

  // Thay method trên prototype, giữ name/length.
  function patchMethod(proto, name, makeImpl) {
    if (!proto) return;
    const d = Object.getOwnPropertyDescriptor(proto, name);
    if (!d || typeof d.value !== 'function') return;
    const orig = d.value;
    const impl = makeImpl(orig);
    const fn = { [name](...args) { return impl.call(this, args); } }[name];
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
  if (FP.noise && FP.noise.canvas) {
    const origGetImageData = CanvasRenderingContext2D.prototype.getImageData;
    const noisePixels = (data, w) => {
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] === 0) continue; // bỏ qua điểm ảnh trong suốt
        const p = i >> 2;
        const r = hash(p % w, (p / w) | 0) ^ (data[i] << 16 | data[i + 1] << 8 | data[i + 2]);
        if (r % 53 !== 0) continue;
        const ch = r % 3;
        data[i + ch] = data[i + ch] ^ 1; // lật bit thấp nhất của 1 kênh màu
      }
    };
    const noisyCopy = (canvas) => {
      const w = canvas.width, h = canvas.height;
      if (!w || !h || w * h > 4e6) return null;
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      const cx = c.getContext('2d');
      cx.drawImage(canvas, 0, 0);
      const img = Reflect.apply(origGetImageData, cx, [0, 0, w, h]);
      noisePixels(img.data, w);
      cx.putImageData(img, 0, 0);
      return c;
    };
    patchMethod(CanvasRenderingContext2D.prototype, 'getImageData', (orig) => function (args) {
      const img = Reflect.apply(orig, this, args);
      noisePixels(img.data, img.width);
      return img;
    });
    patchMethod(HTMLCanvasElement.prototype, 'toDataURL', (orig) => function (args) {
      const copy = noisyCopy(this);
      return Reflect.apply(orig, copy || this, args);
    });
    patchMethod(HTMLCanvasElement.prototype, 'toBlob', (orig) => function (args) {
      const copy = noisyCopy(this);
      return Reflect.apply(orig, copy || this, args);
    });
  }

  // ---- Audio: lệch cực nhỏ ở dữ liệu kênh (không nghe thấy được) ----
  if (FP.noise && FP.noise.audio && typeof AudioBuffer !== 'undefined') {
    const touched = new WeakSet();
    patchMethod(AudioBuffer.prototype, 'getChannelData', (orig) => function (args) {
      const arr = Reflect.apply(orig, this, args);
      if (!touched.has(arr)) {
        touched.add(arr);
        for (let i = 0; i < arr.length; i += 97) arr[i] += ((hash(i, args[0] | 0) % 1000) - 500) * 1e-10;
      }
      return arr;
    });
    if (typeof AnalyserNode !== 'undefined') {
      patchMethod(AnalyserNode.prototype, 'getFloatFrequencyData', (orig) => function (args) {
        const r = Reflect.apply(orig, this, args);
        const arr = args[0];
        if (arr && arr.length) for (let i = 0; i < arr.length; i += 7) arr[i] += ((hash(i, 7) % 1000) - 500) * 1e-7;
        return r;
      });
    }
  }
})();
