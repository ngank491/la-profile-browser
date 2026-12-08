# shardx-sdk (đã chép)

Một phần SDK Node `@proxyshard/shardx` 2.1.8 (https://github.com/ProxyShard/ShardBrowser, thư mục `sdks/node`),
giấy phép MIT — xem `LICENSE`. Dùng để dựng file `fingerprint.json` cho lõi ShardX giống launcher của họ.

- `profile.js`, `randomize.js`, `screen.js`, `languages.js`: chuyển tự động từ `dist/*.js` (ESM → CommonJS),
  không sửa logic.
- `host.js`, `runtime.js`: viết lại (không gọi PowerShell, không tự tải lõi).

Lõi trình duyệt ShardX (Chromium đã vá) KHÔNG nằm ở đây: đó là file chạy đóng mã, giấy phép riêng
(cấm dùng trong sản phẩm antidetect thương mại). LA tải nó từ CDN của họ và kiểm SHA-256 đã ghim.
