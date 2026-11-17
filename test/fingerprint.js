'use strict';
// Kiểm thử script fingerprint chèn vào trang (các phép thử phát hiện phổ biến).  node test/fingerprint.js
const fs = require('fs');
const path = require('path');
const http = require('http');
const assert = require('assert');
const { chromium } = require('playwright-core');
const { findBrowser } = require('../src/core/launcher');

const { injectScript: script } = require('../src/core/launcher');
const FP = { seed: 12345, screen: { width: 1536, height: 864 }, hardwareConcurrency: 12, deviceMemory: 8, noise: { canvas: true, audio: true }, languages: ['vi-VN', 'vi', 'en-US', 'en'] };

const results = [];
const step = async (name, fn) => {
  try { await fn(); results.push(true); console.log('OK   ', name); }
  catch (e) { results.push(false); console.log('FAIL ', name, '\n     ', e.message.split('\n').slice(0, 40).join('\n      ')); }
};

(async () => {
  const png1x1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const other = http.createServer((q, r) => { r.setHeader('content-type', 'image/png'); r.end(png1x1); });
  await new Promise((r) => other.listen(0, '127.0.0.1', r));
  const site = http.createServer((q, r) => { r.setHeader('content-type', 'text/html'); r.end('<html><body><iframe id=f src="/blank"></iframe></body></html>'); });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${site.address().port}/`;
  const imgUrl = `http://localhost:${other.address().port}/x.png`;

  const browser = await chromium.launch({ executablePath: findBrowser(''), headless: true });
  const open = async (fp, withScript = true) => {
    const ctx = await browser.newContext();
    if (withScript) await ctx.addInitScript({ content: script(fp) });
    const page = await ctx.newPage();
    await page.goto(url);
    await page.waitForFunction(() => document.getElementById('f').contentWindow.document.readyState === 'complete');
    return page;
  };
  const page = await open(FP);
  const plain = await open(FP, false);

  await step('Giá trị phần cứng/màn hình/ngôn ngữ', async () => {
    const r = await page.evaluate(() => [navigator.hardwareConcurrency, navigator.deviceMemory, screen.width, screen.availHeight, navigator.languages.join(',')]);
    assert.deepStrictEqual(r, [12, 8, 1536, 824, 'vi-VN,vi,en-US,en']);
  });
  await step('Illegal invocation giữ như gốc', async () => {
    const msg = await page.evaluate(() => { try { return String(Navigator.prototype.hardwareConcurrency); } catch (e) { return e.constructor.name + ':' + e.message; } });
    assert.ok(/^TypeError:.*Illegal invocation/.test(msg), msg);
  });
  await step('toString cùng realm và chéo iframe đều ra [native code]', async () => {
    const r = await page.evaluate(() => {
      const g = Object.getOwnPropertyDescriptor(Navigator.prototype, 'hardwareConcurrency').get;
      const fw = document.getElementById('f').contentWindow;
      const ig = Object.getOwnPropertyDescriptor(fw.Navigator.prototype, 'hardwareConcurrency').get;
      return {
        same: Function.prototype.toString.call(g),
        cross: fw.Function.prototype.toString.call(g),
        crossBack: Function.prototype.toString.call(ig),
        tsCross: fw.Function.prototype.toString.call(Function.prototype.toString),
        ts: Function.prototype.toString.call(Function.prototype.toString),
        tdl: fw.Function.prototype.toString.call(HTMLCanvasElement.prototype.toDataURL),
      };
    });
    assert.strictEqual(r.same, 'function get hardwareConcurrency() { [native code] }');
    assert.strictEqual(r.cross, r.same, 'chéo iframe: ' + r.cross);
    assert.strictEqual(r.crossBack, r.same, 'iframe -> cha: ' + r.crossBack);
    assert.strictEqual(r.ts, 'function toString() { [native code] }');
    assert.strictEqual(r.tsCross, r.ts, 'toString chéo: ' + r.tsCross);
    assert.strictEqual(r.tdl, 'function toDataURL() { [native code] }');
  });
  await step('Stack lỗi không lộ khung của script chèn', async () => {
    const [a, b] = await Promise.all([page, plain].map((p) => p.evaluate(() => {
      const st = (f) => { try { f(); } catch (e) { return e.stack.split('\n').map((l) => l.trim().replace(/:\d+:\d+\)?$/, '')).join(' | '); } return ''; };
      return [
        st(() => Function.prototype.toString.call(null)),
        st(() => Navigator.prototype.hardwareConcurrency),
        st(() => document.createElement('canvas').getContext('2d').getImageData(0, 0, 0, 0)),
      ];
    })));
    assert.deepStrictEqual(a, b, JSON.stringify({ withScript: a, plain: b }, null, 1));
  });
  await step('Tô màu trơn đọc lại đúng màu (không nhiễu)', async () => {
    const altered = await page.evaluate(() => {
      const c = document.createElement('canvas'); c.width = 200; c.height = 200;
      const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, 200, 200);
      const d = x.getImageData(0, 0, 200, 200).data;
      let n = 0; for (let i = 0; i < d.length; i++) if (d[i] !== 255) n++;
      return n;
    });
    assert.strictEqual(altered, 0);
  });
  const draw = () => {
    const c = document.createElement('canvas'); c.width = 240; c.height = 60;
    const x = c.getContext('2d'); x.fillStyle = '#f60'; x.fillRect(0, 0, 240, 60);
    x.fillStyle = '#069'; x.font = '22px Arial'; x.fillText('LA fingerprint ✓ 123', 4, 38);
    x.strokeStyle = 'rgba(10,200,30,0.7)'; x.beginPath(); x.arc(200, 30, 20, 0, 6); x.stroke();
    return c;
  };
  await step('Canvas: có nhiễu, ổn định, vùng con khớp với ảnh lớn', async () => {
    const r = await page.evaluate((src) => {
      const draw = eval(src); // eslint-disable-line no-eval
      const c = draw(); const x = c.getContext('2d');
      const big = x.getImageData(0, 0, 240, 60).data;
      const sub = x.getImageData(30, 10, 40, 40).data;
      let mismatch = 0;
      for (let yy = 0; yy < 40; yy++) for (let xx = 0; xx < 40; xx++) for (let k = 0; k < 4; k++) {
        if (sub[(yy * 40 + xx) * 4 + k] !== big[((yy + 10) * 240 + xx + 30) * 4 + k]) mismatch++;
      }
      return { mismatch, a: c.toDataURL(), b: c.toDataURL(), sum: Array.from(big).reduce((s, v) => s + v, 0) };
    }, `(${draw})`);
    const ref = await plain.evaluate((src) => { const c = eval(src)(); return { a: c.toDataURL(), sum: Array.from(c.getContext('2d').getImageData(0, 0, 240, 60).data).reduce((s, v) => s + v, 0) }; }, `(${draw})`); // eslint-disable-line no-eval
    assert.strictEqual(r.mismatch, 0, 'vùng con lệch ' + r.mismatch);
    assert.strictEqual(r.a, r.b);
    assert.notStrictEqual(r.a, ref.a, 'toDataURL phải khác bản không nhiễu');
    assert.notStrictEqual(r.sum, ref.sum, 'getImageData phải khác bản không nhiễu');
  });
  await step('Canvas: hai seed khác nhau cho kết quả khác nhau', async () => {
    const p2 = await open({ ...FP, seed: 999 });
    const [a, b] = await Promise.all([page, p2].map((p) => p.evaluate((src) => eval(src)().toDataURL(), `(${draw})`))); // eslint-disable-line no-eval
    assert.notStrictEqual(a, b);
  });
  await step('Canvas tainted: toDataURL ném đúng lỗi gốc', async () => {
    const [a, b] = await Promise.all([page, plain].map((p) => p.evaluate(async (u) => {
      const img = new Image(); img.src = u; await img.decode();
      const c = document.createElement('canvas'); c.width = 4; c.height = 4; c.getContext('2d').drawImage(img, 0, 0);
      try { c.toDataURL(); return 'no error'; } catch (e) { return e.name + ': ' + e.message; }
    }, imgUrl)));
    assert.strictEqual(a, b);
  });
  await step('OffscreenCanvas cũng có nhiễu (khớp canvas thường)', async () => {
    const r = await page.evaluate(() => {
      const o = new OffscreenCanvas(240, 60); const x = o.getContext('2d');
      x.fillStyle = '#f60'; x.fillRect(0, 0, 240, 60); x.fillStyle = '#069'; x.font = '22px Arial'; x.fillText('LA fingerprint ✓ 123', 4, 38);
      const c = document.createElement('canvas'); c.width = 240; c.height = 60; const y = c.getContext('2d');
      y.fillStyle = '#f60'; y.fillRect(0, 0, 240, 60); y.fillStyle = '#069'; y.font = '22px Arial'; y.fillText('LA fingerprint ✓ 123', 4, 38);
      const a = x.getImageData(0, 0, 240, 60).data, b = y.getImageData(0, 0, 240, 60).data;
      let diff = 0; for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) diff++;
      return diff;
    });
    assert.strictEqual(r, 0);
  });
  await step('Audio: bộ đệm im lặng vẫn là 0, copyFromChannel khớp getChannelData', async () => {
    const r = await page.evaluate(() => {
      const ac = new OfflineAudioContext(1, 1000, 44100);
      const silent = ac.createBuffer(1, 1000, 44100);
      const zeros = silent.getChannelData(0).every((v) => v === 0);
      const b1 = ac.createBuffer(1, 1000, 44100); const b2 = ac.createBuffer(1, 1000, 44100);
      for (const b of [b1, b2]) { const d = b.getChannelData(0); for (let i = 0; i < 1000; i++) d[i] = Math.sin(i / 7); }
      // b1: copyFromChannel trước; b2: getChannelData trước rồi copy
      const c1 = new Float32Array(1000); b1.copyFromChannel(c1, 0, 0);
      const g1 = Array.from(b1.getChannelData(0));
      const c2 = new Float32Array(1000); b2.copyFromChannel(c2, 0, 0);
      return { zeros, same1: c1.every((v, i) => v === g1[i]), same2: Array.from(c2).every((v, i) => v === b2.getChannelData(0)[i]) };
    });
    assert.ok(r.zeros, 'bộ đệm im lặng bị thêm nhiễu');
    assert.ok(r.same1 && r.same2, JSON.stringify(r));
  });
  await step('Hiệu năng getImageData 1920x1080 chấp nhận được', async () => {
    const t = await Promise.all([page, plain].map((p) => p.evaluate(() => {
      const c = document.createElement('canvas'); c.width = 1920; c.height = 1080;
      const x = c.getContext('2d'); x.fillStyle = '#123'; x.fillRect(0, 0, 1920, 1080); x.fillStyle = '#fff'; x.font = '40px Arial';
      for (let i = 0; i < 20; i++) x.fillText('Hello world fingerprint test', 20, 50 * i + 40);
      x.getImageData(0, 0, 1920, 1080);
      const t0 = performance.now(); for (let i = 0; i < 5; i++) x.getImageData(0, 0, 1920, 1080); return (performance.now() - t0) / 5;
    })));
    console.log(`      getImageData 1920x1080: có script ${t[0].toFixed(1)} ms, gốc ${t[1].toFixed(1)} ms`);
    assert.ok(t[0] < t[1] * 6 + 30, 'chậm quá');
  });

  await browser.close();
  site.close(); other.close();
  const ok = results.filter(Boolean).length;
  console.log(`\n${ok}/${results.length} bước đạt`);
  process.exit(ok === results.length ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
