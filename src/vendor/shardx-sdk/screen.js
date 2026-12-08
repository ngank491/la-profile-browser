'use strict';
// Chép từ @proxyshard/shardx 2.1.8 (MIT, xem LICENSE cùng thư mục), chuyển sang CommonJS tự động.
// Screen strategies — three modes that match what the launcher does in
// `clamp_screen_to_real_display` (`src-tauri/src/lib.rs`):
//
//   "profile"     — keep whatever the fingerprint claims.
//   "cap_to_host" — macOS default. Scale screen/window down if host is
//                   smaller than the FP claim; no-op otherwise.
//   "use_host"    — Win/Linux default. Overwrite screen/window with the
//                   host display, subtract a taskbar inset for avail_h.
//
// All modes leave DPR / color_depth / orientation / etc. untouched, and in
// every mode a window bigger than its screen is fitted (fitWindowToScreen).
const { platform: osPlatform } = require('node:os');
const __m1 = require('./host.js');
const hostScreenSize = (...args) => __m1.hostScreenSize(...args);
const __m2 = require('./profile.js');
const configClaimsMobile = (...args) => __m2.configClaimsMobile(...args);
function applyScreenStrategy(cfg, mode) {
    // A phone keeps the handset's screen in every mode, as in the launcher (#131).
    if (configClaimsMobile(cfg))
        return;
    const host = mode === "profile" ? null : hostScreenSize();
    if (host) {
        const [hw, hh] = host;
        if (mode === "cap_to_host")
            capToHost(cfg, hw, hh);
        else if (mode === "use_host")
            useHost(cfg, hw, hh);
    }
    fitWindowToScreen(cfg);
}
function asInt(v) {
    const n = typeof v === "number" ? v : Number(v);
    return Number.isFinite(n) ? Math.floor(n) : 0;
}
/** A window bigger than its screen's work area shrinks to fit (#215), as the launcher's
 *  `fit_window_to_screen`: outer within avail, inner within outer, the browser's chrome kept. */
function fitWindowToScreen(cfg) {
    if (configClaimsMobile(cfg))
        return false;
    const scr = cfg["screen"];
    const win = cfg["window"];
    if (!scr || typeof scr !== "object" || !win || typeof win !== "object")
        return false;
    const w = asInt(scr["width"]);
    const h = asInt(scr["height"]);
    const ow = asInt(win["outer_width"]);
    const oh = asInt(win["outer_height"]);
    if (w <= 0 || h <= 0 || ow <= 0 || oh <= 0)
        return false;
    const aw = Math.min(asInt(scr["avail_width"]) > 0 ? asInt(scr["avail_width"]) : w, w);
    const ah = Math.min(asInt(scr["avail_height"]) > 0 ? asInt(scr["avail_height"]) : h, h);
    const iw = asInt(win["inner_width"]);
    const ih = asInt(win["inner_height"]);
    // A side that does not fit takes the size the launcher derives for it.
    const fitOw = Math.min(ow, aw);
    const fitOh = oh > ah ? Math.max(ah - 1, 1) : oh;
    const inner = (i, outer, fitted) => {
        if (i <= 0)
            return i;
        const shrunk = fitted < outer ? fitted - Math.max(outer - i, 0) : i;
        return Math.min(Math.max(shrunk, 1), fitted);
    };
    const fitIw = inner(iw, ow, fitOw);
    const fitIh = inner(ih, oh, fitOh);
    if (fitOw === ow && fitOh === oh && fitIw === iw && fitIh === ih)
        return false;
    win["outer_width"] = fitOw;
    win["outer_height"] = fitOh;
    if (iw > 0)
        win["inner_width"] = fitIw;
    if (ih > 0)
        win["inner_height"] = fitIh;
    return true;
}
function capToHost(cfg, hw, hh) {
    const scr = cfg["screen"];
    if (!scr || typeof scr !== "object")
        return;
    const fpW = asInt(scr["width"]);
    const fpH = asInt(scr["height"]);
    if (fpW <= 0 || fpH <= 0)
        return;
    if (hw >= fpW && hh >= fpH)
        return;
    const ratio = Math.min(hw / fpW, hh / fpH);
    const newW = Math.max(1, Math.round(fpW * ratio));
    const newH = Math.max(1, Math.round(fpH * ratio));
    const fpAw = asInt(scr["avail_width"]) || fpW;
    const fpAh = asInt(scr["avail_height"]) || fpH;
    const newAw = Math.max(1, Math.round(fpAw * ratio));
    const newAh = Math.max(1, Math.round(fpAh * ratio));
    scr["width"] = newW;
    scr["height"] = newH;
    scr["avail_width"] = newAw;
    scr["avail_height"] = newAh;
    const win = cfg["window"];
    if (win && typeof win === "object") {
        for (const k of ["outer_width", "inner_width", "outer_height", "inner_height"]) {
            const v = asInt(win[k]);
            if (v > 0)
                win[k] = Math.max(1, Math.round(v * ratio));
        }
    }
}
function useHost(cfg, hw, hh) {
    const taskbar = osPlatform() === "win32" ? 40 : 0;
    const availW = hw;
    const availH = Math.max(1, hh - taskbar);
    const scr = (cfg["screen"] ??= {});
    scr["width"] = hw;
    scr["height"] = hh;
    scr["avail_width"] = availW;
    scr["avail_height"] = availH;
    const win = (cfg["window"] ??= {});
    win["outer_width"] = availW;
    win["outer_height"] = Math.max(1, availH - 1);
    win["inner_width"] = availW;
    win["inner_height"] = Math.max(1, availH - 88);
}
/** Map `navigator.platform` → the launcher's default screen mode. A phone is "profile"
 *  whatever its platform says: an imported one can say plain "Linux". */
function defaultScreenModeFor(platform, mobile = false) {
    if (mobile)
        return "profile";
    if (platform === "macOS")
        return "cap_to_host";
    if (platform === "Windows" || platform === "Linux")
        return "use_host";
    return "profile";
}
Object.assign(module.exports, { applyScreenStrategy, fitWindowToScreen, defaultScreenModeFor });
