# LA Profile Browser

Quản lý nhiều profile trình duyệt cách ly nhau. Mỗi profile có:
- cookie, localStorage, cache, extension và phiên đăng nhập riêng;
- proxy riêng (không bắt buộc);
- fingerprint cố định riêng.

Dùng để quản lý các tài khoản mạng xã hội và shop **của chính mình**, và để kiểm thử web.

## Chạy

**Windows (desktop):** giải nén `LA-Profile-Browser-<ver>-win-x64.zip` rồi chạy `LA Profile Browser.exe`. Máy cần có Google Chrome (khuyên dùng vì có codec video H.264/AAC) hoặc Edge. Dữ liệu nằm ở `%APPDATA%\LA Profile Browser\`.

**Chế độ server / phát triển (Node ≥ 20):**
```bash
npm install
node src/cli.js --data ./data            # http://127.0.0.1:47800/#token=...
xvfb-run -a node src/cli.js --data ./data # trên server Linux không có màn hình
npm test                                  # kiểm thử toàn luồng (headless)
npm run dist:win                          # đóng gói zip Windows -> dist/
```

## Cách hoạt động

- **Cách ly:** mỗi profile là một thư mục `user-data-dir` riêng (`profiles/<id>/`). App mở Chrome thật bằng Playwright `launchPersistentContext`, nhưng **không** dùng bộ tham số mặc định của Playwright (bộ đó tắt extension, tắt sync, chặn popup… khiến Chrome khác trình duyệt thường).
- **Proxy:** HTTP/HTTPS/SOCKS4/SOCKS5, có hoặc không mật khẩu.
  - Mỗi profile đang mở có một proxy cục bộ `127.0.0.1` chuyển tiếp sang proxy thật, vì Chromium không hỗ trợ SOCKS5 có mật khẩu.
  - Trước khi mở, app tra IP đi ra (qua ip-api.com) rồi đặt múi giờ, ngôn ngữ và vị trí khớp với IP đó.
  - Proxy hỏng thì app báo lỗi và **không mở**, để không lộ IP thật.
- **Fingerprint:** sinh một lần khi tạo profile và giữ cố định. Nguyên tắc là *nhất quán hơn ngẫu nhiên*.
  - Giữ nguyên hệ điều hành, user-agent, Client Hints, GPU và font thật của máy.
  - Thay đổi: độ phân giải, số nhân CPU, RAM, múi giờ, ngôn ngữ (header `Accept-Language`, `navigator.languages` và `Intl` khớp nhau), vị trí.
  - Thêm nhiễu canvas/audio theo seed riêng của profile: ổn định trong một profile, khác giữa các profile.
  - WebRTC chỉ đi qua proxy. `navigator.webdriver` trả về `false`.
- **Bảo mật:** mật khẩu proxy được mã hoá AES-256-GCM bằng `secret.key`. API chỉ nghe trên `127.0.0.1` và cần token.

### Giới hạn đã biết

- Fingerprint được sửa bằng JavaScript chèn vào trang, nên kỹ thuật kiểm tra sâu vẫn có thể phát hiện sửa đổi. Web Worker và CSS media query vẫn thấy giá trị thật. Muốn kín hơn phải dùng bản Chromium vá ở mức C++.
- Antidetect **không** đảm bảo tài khoản không bị khoá. Vẫn phải tuân thủ chính sách của từng nền tảng.
- Mỗi profile đang mở tốn khoảng 300–500 MB RAM.

## API tự động hoá

Mọi request cần header `Authorization: Bearer <token>`. Token xem ở tab **Cài đặt & API**.

| Method | Đường dẫn | Ghi chú |
|---|---|---|
| GET | `/api/profiles` | danh sách profile + trạng thái |
| POST | `/api/profiles` | `{name, group, tags, notes, proxyId, startUrl, fingerprint?}` |
| POST | `/api/profiles/bulk` | `{prefix, count, group, proxyIds?}` (gán proxy xoay vòng) |
| PUT / DELETE | `/api/profiles/:id` | |
| POST | `/api/profiles/:id/start` | trả về `{wsEndpoint, cdpUrl, ip, timezone, locale…}` |
| POST | `/api/profiles/:id/stop` | |
| GET | `/api/running` | các profile đang mở |
| GET / POST / PUT / DELETE | `/api/proxies[/:id]` | |
| POST | `/api/proxies/import` | `{text, type}`, mỗi dòng một proxy |
| POST | `/api/proxies/:id/check` | tra IP/quốc gia/múi giờ qua proxy |

Xem ví dụ đầy đủ ở `examples/automation.js` (Playwright `connectOverCDP`).

## Lộ trình

1. ✅ MVP: profile, proxy, fingerprint, API, bản Windows.
2. Sync hub: đồng bộ profile giữa nhiều máy qua server, có khoá để mỗi profile chỉ mở trên một máy tại một thời điểm.
3. Chế độ server: chạy trên VM Linux (Xvfb + noVNC) để điều khiển từ xa.
