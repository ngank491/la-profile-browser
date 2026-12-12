<h1 align="center">LA Profile Browser</h1>
<p align="center"><b>Quản lý nhiều profile trình duyệt cách ly</b> · proxy riêng · fingerprint nhất quán · trợ lý AI · giao diện tiếng Việt</p>
<p align="center"><a href="../../releases/latest"><b>⬇️ Tải bản Windows</b></a> · Phát triển bởi <a href="https://linhanhdigital.com">Linh Anh Digital</a></p>

Quản lý nhiều profile trình duyệt cách ly nhau. Mỗi profile có:
- cookie, localStorage, cache, extension và phiên đăng nhập riêng;
- proxy riêng (không bắt buộc);
- fingerprint cố định riêng.

Dùng để quản lý các tài khoản mạng xã hội và shop **của chính mình**, bảo vệ quyền riêng tư và kiểm thử web.

## Chạy

**Windows (desktop):** tải `LA-Profile-Browser-<ver>-win-x64.zip` ở [GitHub Releases](https://github.com/ngank491/la-profile-browser/releases/latest), giải nén rồi chạy `LA Profile Browser.exe`. Máy cần có Google Chrome (khuyên dùng vì có codec video H.264/AAC) hoặc Edge. Dữ liệu nằm ở `%LOCALAPPDATA%\LA Profile Browser\` (từ bản 0.3.0; bản cũ ở `%APPDATA%` được tự chuyển sang). Profile bị xoá nằm trong `trash\` 7 ngày rồi mới xoá hẳn.

**Chế độ server / phát triển (Node ≥ 20):**
```bash
npm install
node src/cli.js --data ./data            # http://127.0.0.1:47800/#token=...
xvfb-run -a node src/cli.js --data ./data # trên server Linux không có màn hình
npm test                                  # 103 bước: toàn luồng, fingerprint, cập nhật, ShardX, trợ lý AI, đăng video (headless)
npm run dist:win                          # đóng gói zip Windows -> dist/
```

## Cách hoạt động

- **Cách ly:** mỗi profile là một thư mục `user-data-dir` riêng (`profiles/<id>/`). App mở Chrome thật bằng Playwright `launchPersistentContext`, nhưng **không** dùng bộ tham số mặc định của Playwright (bộ đó tắt extension, tắt sync, chặn popup… khiến Chrome khác trình duyệt thường).
- **Proxy:** HTTP/HTTPS/SOCKS4/SOCKS5, có hoặc không mật khẩu.
  - Mỗi profile đang mở có một proxy cục bộ `127.0.0.1` chuyển tiếp sang proxy thật, vì Chromium không hỗ trợ SOCKS5 có mật khẩu.
  - Trước khi mở, app tra IP đi ra rồi đặt múi giờ, ngôn ngữ và vị trí khớp với IP đó. Thử lần lượt ip-api.com → ipwho.is → geojs.io; hai dịch vụ sau có IPv6 nên proxy chỉ ra được IPv6 (vd proxy sinh từ dải IPv6 bằng ProxyV6 MMO) vẫn dùng được.
  - Proxy hỏng thì app báo lỗi và **không mở**, để không lộ IP thật.
- **Fingerprint:** sinh một lần khi tạo profile và giữ cố định. Nguyên tắc là *nhất quán hơn ngẫu nhiên*.
  - Giữ nguyên hệ điều hành, user-agent, Client Hints, GPU và font thật của máy.
  - Thay đổi: độ phân giải, số nhân CPU, RAM, múi giờ, ngôn ngữ (header `Accept-Language`, `navigator.languages` và `Intl` khớp nhau), vị trí.
  - Thêm nhiễu canvas/audio theo seed riêng của profile: ổn định trong một profile, khác giữa các profile.
  - WebRTC chỉ đi qua proxy. `navigator.webdriver` trả về `false`.
- **Bảo mật:** mật khẩu proxy được mã hoá AES-256-GCM bằng `secret.key`. API chỉ nghe trên `127.0.0.1` và cần token.

### Giới hạn đã biết

- Cổng điều khiển CDP (cho script tự động hoá) và proxy cục bộ của từng profile chỉ nghe trên `127.0.0.1`, không có mật khẩu: tiến trình khác **trên cùng máy** có thể dùng. Không nên chạy app trên máy dùng chung nhiều người (RDP nhiều tài khoản).

- Fingerprint được sửa bằng JavaScript chèn vào trang, nên kỹ thuật kiểm tra sâu vẫn có thể phát hiện sửa đổi. Web Worker và CSS media query vẫn thấy giá trị thật. Muốn kín hơn phải dùng bản Chromium vá ở mức C++.
- Antidetect **không** đảm bảo tài khoản không bị khoá. Vẫn phải tuân thủ chính sách của từng nền tảng.
- Mỗi profile đang mở tốn khoảng 300–500 MB RAM.

## Lõi ShardX (tuỳ chọn, bản thử từ 0.5.0)

Mỗi profile chọn được lõi trình duyệt: **Chrome thường** (mặc định, như trên) hoặc **ShardX**.

- **ShardX là gì:** bản Chromium 158 do nhóm ShardBrowser vá ở mức C++. Fingerprint (UA, Client Hints, GPU, màn hình, phần cứng, font, nhiễu canvas/WebGL/audio…) đặt bằng một file JSON lúc mở, nên Web Worker, iframe và CSS media query đều thấy cùng giá trị. LA chỉ dùng thư viện 220 mẫu thiết bị thật của họ và tự trộn phần cứng theo seed riêng của từng profile.
- **Tải lõi:** tab **Cài đặt & API → Lõi ShardX → Tải** (khoảng 200 MB, chỉ Windows x64 và Linux x64; không có macOS).
  - LA ghim sẵn **kích thước và mã SHA-256** của gói. Khi tải, nếu không khớp thì LA xoá file và không cài.
  - LA không tự nhận bản lõi mới. Khi nhóm ShardX ra bản mới, LA phải ra bản mới (đã kiểm tra) thì mới đổi.
  - Lõi nằm ở `<thư mục dữ liệu>/engines/`.
- **Khác Chrome thường ở đâu:**
  - LA **không gắn Playwright vào trang**. Lõi được chạy như người dùng tự mở. LA chỉ giữ một kết nối CDP cấp trình duyệt, để đóng gọn.
  - Không chèn JavaScript. Trang deviceandbrowserinfo.com chấm "human" (Chrome thường + LA bị chấm bot vì CDP gắn vào trang và giá trị Worker lệch).
  - Có proxy thì tắt QUIC và cho WebRTC chỉ đi TCP, báo IP của proxy (proxy cục bộ của LA là HTTP, không chở được UDP).
- **Lưu ý:**
  - **Giấy phép:** lõi ShardX là phần mềm đóng mã, chỉ được dùng cho mục đích cá nhân, quản lý tài khoản của chính mình. Không được dùng trong sản phẩm/dịch vụ antidetect thương mại, dịch ngược hay phát hành lại. Phần SDK (MIT) LA dùng lại nằm ở `src/vendor/shardx-sdk/`.
  - **Đổi lõi của một profile đã đăng nhập** có thể phải đăng nhập lại, vì cookie được mã hoá khác nhau giữa hai lõi.
  - **Script tự động hoá** nối vào `cdpUrl` bằng `connectOverCDP` sẽ gắn CDP vào trang, nên trang kiểm tra lại thấy dấu hiệu tự động hoá như Chrome thường.
  - Lõi không kèm Widevine: Netflix/Spotify… có thể không phát được.
  - Máy không có GPU (VM, LXC) thì WebGL không chạy, trang kiểm tra sẽ báo lỗi WebGL.

## Cập nhật phần mềm

Từ bản 0.4.0, app tự kiểm tra máy chủ cập nhật lúc khởi động và mỗi 6 giờ. Khi có bản mới, thanh trên cùng hiện nút **⬆ Có bản x.y.z**. Bấm **Cập nhật ngay** thì app sẽ:
1. tải bản zip mới;
2. kiểm tra chữ ký và checksum;
3. đóng các profile;
4. giải nén gói `.tar.gz` mới vào `%LOCALAPPDATA%\LA Profile Browser\update\staging`;
5. khởi động exe của bản mới ở chế độ `--lapb-apply-update`: bản mới chờ app cũ thoát, chép chính nó đè vào thư mục app rồi mở lại app.

Dữ liệu profile ở `%LOCALAPPDATA%` không bị đụng tới. Lần mở sau, app báo cập nhật thành công hay chưa; nếu chưa, app hiện các dòng cuối của log.

Không dùng script PowerShell: bản 0.4.0 dùng PowerShell và bị chặn âm thầm trên máy có chính sách công ty hoặc Defender. Nếu app đang chạy thẳng trong file zip (Windows giải nén ra thư mục Temp), app sẽ báo và không cập nhật.

- **Máy chủ cập nhật** mặc định là [GitHub Releases](https://github.com/ngank491/la-profile-browser/releases) của repo này (từ 0.5.3; trước đó là trang tải trong LAN `http://192.168.1.8:8096/`, máy nào còn lưu địa chỉ cũ sẽ tự chuyển sang GitHub). Đổi được trong *Cài đặt & API → Máy chủ cập nhật*.
- **An toàn:** `release.json` được ký bằng khoá Ed25519; app chỉ cài gói có SHA-512 khớp `release.json` đã ký, nên bản giả mạo bị từ chối. Khoá bí mật nằm trong secret `LAPB_SIGNING_KEY` của repo GitHub (bản sao lưu trên máy phát hành cũ). Mất khoá thì mọi máy phải cài lại thủ công một lần; lộ khoá thì phải thay khoá ngay.
- **Thư mục app** phải ghi được: để ở thư mục riêng (ví dụ `D:\LA Profile Browser`), không để trong `Program Files`. Log cập nhật nằm ở `%LOCALAPPDATA%\LA Profile Browser\update\update.log`.

### Phát hành bản mới (tự động qua GitHub Actions)

Sửa code ở đâu cũng được (sửa thẳng trên github.com, hoặc trên máy rồi `git push`). **Chỉ khi đổi số `"version"` trong `package.json`** trên nhánh `master` thì GitHub Actions ([`.github/workflows/release.yml`](.github/workflows/release.yml)) mới phát hành:
1. chạy `npm test`;
2. build bản Windows (`electron-builder --win zip`);
3. ký bằng secret `LAPB_SIGNING_KEY` (`scripts/release-github.js`);
4. tạo Release `v<version>` kèm file zip (cài mới), gói `.tar.gz`, `release.json`, `release.json.sig`.

Các máy đang chạy app thấy nút **⬆ Có bản x.y.z** trong vòng 6 giờ, hoặc ngay khi bấm *Kiểm tra cập nhật*. Test lỗi thì không có Release nào được tạo; xem lỗi ở tab **Actions** của repo.

Ghi chú của bản lấy từ các commit kể từ bản trước, hoặc từ file `docs/release-notes/<version>.md` nếu có.

Cách cũ (build + ký trên máy có khoá, chép lên trang tải riêng) vẫn chạy được: `npm run release -- --notes "..."` (`scripts/release.js`).

## Đồng bộ nhiều máy (đã bỏ từ 0.7.0)

Bản 0.7.0 bỏ tính năng đồng bộ nhiều máy qua sync hub. Máy nào còn dùng bản ≤ 0.6.3 vẫn đồng bộ được như cũ: hub vẫn chạy ở CT `192.168.1.8:8094` (systemd `lapb-hub`, dữ liệu `/var/lib/lapb-hub`). Mã hub được tách sang `/opt/lapb-hub` trên CT, không còn trong repo này; xem lịch sử git (tag `v0.6.3`, thư mục `src/hub/`) nếu cần.

Cập nhật lên 0.7.0 thì profile vẫn nằm nguyên trên máy, chỉ không đẩy lên hub nữa.

## API tự động hoá

Mọi request cần header `Authorization: Bearer <token>`. Token xem ở tab **Cài đặt & API**.

| Method | Đường dẫn | Ghi chú |
|---|---|---|
| GET | `/api/profiles` | danh sách profile + trạng thái |
| POST | `/api/profiles` | `{name, group, tags, notes, proxyId, startUrl, fingerprint?}`; lõi ShardX: `fingerprint: {engine: "shardx", shardxTemplate: "random:Windows" \| <id mẫu>}` |
| POST | `/api/profiles/bulk` | `{prefix, count, group, proxyIds?}` (gán proxy xoay vòng) |
| PUT / DELETE | `/api/profiles/:id` | |
| POST | `/api/profiles/:id/start` | trả về `{wsEndpoint, cdpUrl, ip, timezone, locale…}` |
| POST | `/api/profiles/:id/sync/resolve` | `{use: "remote" \| "local"}` giải quyết xung đột |
| POST | `/api/profiles/:id/stop` | |
| GET | `/api/running` | các profile đang mở |
| GET | `/api/shardx` | trạng thái lõi ShardX; `POST /api/shardx/install` tải lõi; `GET /api/shardx/templates` danh sách mẫu |
| GET / POST / PUT / DELETE | `/api/proxies[/:id]` | |
| POST | `/api/proxies/import` | `{text, type}`, mỗi dòng một proxy |
| POST | `/api/proxies/:id/check` | tra IP/quốc gia/múi giờ qua proxy |

Xem ví dụ đầy đủ ở `examples/automation.js` (Playwright `connectOverCDP`).

## Trợ lý AI (từ 0.6.0)

Tab **🤖 Trợ lý AI**: giao việc bằng tiếng Việt, AI (Claude, ChatGPT hoặc Google Gemini) tự mở profile, đọc trang, bấm, gõ, cuộn, chụp màn hình rồi báo lại kết quả. Không cần viết script.

- **Khoá AI (từ 0.6.1):**
  - Danh sách khoá xếp theo ưu tiên, giống LA Social Inbox. Thêm ở *Trợ lý AI → Cài đặt AI → Thêm khoá AI*.
  - Mỗi khoá có: hãng, model, tên gợi nhớ, Bật/Tắt, Thử, Đổi model (lấy danh sách model từ hãng), ↑/↓, Xoá.
  - Khoá được mã hoá bằng `secret.key`.
  - Claude: khoá tạo ở [platform.claude.com](https://platform.claude.com/settings/keys); app luôn gọi `https://api.anthropic.com`.
  - ChatGPT (từ 0.6.2): khoá API OpenAI tạo ở [platform.openai.com](https://platform.openai.com/api-keys), trả theo mức dùng (không phải gói ChatGPT Plus). App gọi `https://api.openai.com/v1/chat/completions` với function calling.
  - ChatGPT đăng nhập (từ 0.6.3, giống LA Video Studio): nút **🔑 Đăng nhập ChatGPT** hiện mã thiết bị, mở auth.openai.com/codex/device để xác nhận. Dùng lượt của gói Plus/Pro, không tốn tiền theo token. Đăng nhập nhiều tài khoản để xoay vòng khi một tài khoản hết lượt. Token được mã hoá, tự làm mới khi hết hạn. Đây là cách OpenAI dành cho Codex (gọi `chatgpt.com/backend-api/codex/responses`), không phải API chính thức, nên OpenAI có thể thay đổi. Model mặc định `gpt-6-luna`, giống Video Studio.
  - Gemini: khoá tạo ở [aistudio.google.com](https://aistudio.google.com/apikey); app gọi `https://generativelanguage.googleapis.com` (REST, `x-goog-api-key`). Có gói miễn phí giới hạn lượt/ngày. Ở gói miễn phí Google có thể dùng dữ liệu gửi lên.
  - **Tự chuyển khoá:**
    - Chưa gọi được lần nào mà khoá lỗi (sai khoá, hết lượt 429, máy chủ lỗi, mất mạng) → sang khoá bật kế tiếp, kể cả khác hãng.
    - Đang làm giữa chừng → chỉ sang khoá cùng hãng và cùng model (vd nhiều khoá Gemini miễn phí), giữ nguyên lịch sử.
  - Cấu hình một khoá của 0.6.0 tự chuyển thành danh sách.
- **Model gợi ý:**
  - Claude Opus 5.5 (4/20 USD mỗi triệu token vào/ra), Sonnet 5.5 (2/10), Haiku 5.5 (0,10/0,50).
  - Gemini 3.5 Flash (mặc định, 0,75/3,75 nếu trả phí), 3.8 Flash, 3.5 Flash-Lite, 3.1 Pro.
  - ChatGPT: GPT-5 mini (mặc định), GPT-5, GPT-5 nano; nút Đổi model lấy danh sách model khoá dùng được.
  - Mỗi việc hiện chi phí ước tính. Gói Gemini miễn phí thì thực tế là 0.
- **Cách AI thao tác:**
  - Claude dùng bộ công cụ trình duyệt chính thức (`browser_toolset_20260801`).
  - Gemini và ChatGPT dùng function calling với cùng bộ thao tác (`src/core/ai-gemini.js`).
  - Cả hai chạy chung driver `src/core/ai-browser.js` trên Playwright của profile, nên có cùng lớp hỏi duyệt và cùng chặn URL. Tắt hẳn `javascript_exec`, `file_upload`, `read_console`, `read_network`: AI chỉ làm như người dùng, không chạy mã tuỳ ý trong trang. Chỉ mở địa chỉ `http(s)`.
- **Hỏi duyệt:**
  - AI phải gọi `request_approval` trước thao tác gửi ra ngoài: gửi tin, đăng bài, bình luận, thích, theo dõi, xoá, đặt hàng, thanh toán.
  - Thêm một lớp chặn độc lập của app: bấm vào nút có chữ như *Gửi, Đăng, Xoá, Thanh toán, Mua, Xác nhận…* hoặc nhấn Enter trong ô soạn tin thì app tự dừng hỏi.
  - Có chế độ "hỏi mọi lần bấm/gõ".
- **Giới hạn:** số bước và chi phí tối đa mỗi việc (mặc định 40 bước / 1 USD); nút **Dừng** cắt ngang ngay; đóng profile thì việc dừng. Có thể nhắn tiếp trong cùng việc.
- **Lưu ý:**
  - Nội dung trang AI đọc (chữ, ảnh chụp) được gửi tới hãng AI đang dùng (Anthropic, OpenAI hoặc Google).
  - AI không giải CAPTCHA, không vượt bước xác minh, không tạo tài khoản hàng loạt.
  - Khi AI điều khiển, trang có thể nhận ra trình duyệt đang bị tự động hoá. Với lõi ShardX cũng vậy, vì AI phải nối CDP vào trang.
- **API:**
  - `GET/PUT /api/ai/config`, `POST /api/ai/test`
  - `POST /api/ai/providers`, `PUT|DELETE /api/ai/providers/:pid`, `POST /api/ai/providers/:pid/test`, `GET /api/ai/providers/:pid/models`, `POST /api/ai/providers/order`
  - `POST /api/ai/chatgpt/login` (trả mã thiết bị), `GET|DELETE /api/ai/chatgpt/login/:id`
  - Giao việc với `providerId` (mặc định là khoá bật đầu tiên)
  - `GET/POST /api/ai/tasks`, `GET /api/ai/tasks/:id?since=n`
  - `POST /api/ai/tasks/:id/{message,stop,approve}`, `DELETE /api/ai/tasks/:id`

## Đăng video theo lịch (từ 0.8.0)

Tab **📅 Đăng video**: đăng video lên **TikTok, Facebook (thước phim), YouTube** theo lịch cho nhiều profile cùng lúc,
bằng kịch bản cố định (Playwright) — **không dùng AI, không tốn token**.

- **Kênh** = một profile (đã đăng nhập sẵn tài khoản) + một nền tảng + một thư mục video + cách đăng + kiểu giờ đăng.
- **Cách đăng** (từ 0.9.0):
  - **⏰ Hẹn giờ trên nền tảng** (TikTok, Facebook — mặc định): phần mềm tải video lên ngay và đặt giờ trong TikTok Studio /
    Facebook; tới giờ nền tảng tự đăng, **không cần mở máy**. TikTok hẹn trước tối đa 10 ngày, Facebook 29 ngày (giờ theo bước 5 phút);
    video hẹn xa hơn được tải lên khi còn trong giới hạn (lúc đó phần mềm cần đang mở). Không kịp tải lên trước giờ (máy tắt…)
    thì phần mềm tự đăng lúc tới giờ. Ngày/giờ đặt xong được **đọc lại**; khác giờ cần hẹn thì dừng, không bấm Lên lịch.
    Giờ tính theo múi giờ của profile. Facebook chỉ hẹn giờ được thước phim của **Trang** (hoặc chế độ chuyên nghiệp).
  - **🖥 Phần mềm tự đăng lúc tới giờ** (YouTube luôn dùng cách này): máy và phần mềm phải đang mở.
- **Kiểu giờ đăng**: khung giờ cố định mỗi ngày (có thể **lệch ngẫu nhiên ± phút**), hoặc **ngẫu nhiên**: giờ ngẫu nhiên trong khoảng
  (vd 08:00–22:00, bước 5 phút, cách nhau ≥ 60 phút), số video mỗi ngày ngẫu nhiên (vd 1–2), ngày đăng cách nhau ngẫu nhiên (vd 1–3 ngày).
  Quét thư mục lại để xếp ngẫu nhiên lại; lần lên lịch sau nối tiếp sau video cuối.
- **File mô tả**: mỗi `abc.mp4` kèm `abc.txt` cùng tên (UTF-8); không có file hoặc mô tả trống thì lấy tiêu đề video (dòng `Tiêu đề:` hoặc tên file) làm mô tả. Dòng đầu không bắt buộc: `Tiêu đề: …` (YouTube),
  `Giờ đăng: 2026-12-20 19:30`, rồi `---`, phần còn lại là mô tả/hashtag. Không ghi giờ thì video xếp vào khung giờ trống kế tiếp.
- **Quét thư mục** → xem lại danh sách, sửa giờ → **Lên lịch**. Video đã lên lịch/đã đăng (theo đường dẫn + dung lượng) không bị lên lịch trùng.
- **Chạy**: mở profile, mở trang tải lên của nền tảng, chọn video, điền mô tả, (hẹn giờ), chờ tải lên xong, bấm Đăng / Lên lịch;
  xong tự đóng profile (nếu nó tự mở). YouTube chọn Công khai / Không công khai / Riêng tư theo kênh.
  Cách "phần mềm tự đăng": trễ quá *thời gian cho phép* → "Lỡ giờ", chờ người dùng bấm đăng.
- **Song song**: tối đa *N* profile cùng lúc (Cài đặt đăng, mặc định 2); một profile chỉ đăng một video một lúc.
- **Lỗi**: lỗi trước khi bấm Đăng (chưa đăng nhập, mạng, tải lên chậm…) tự thử lại 1 lần sau 10 phút (giữ nguyên giờ đăng); nhật ký từng bước + ảnh chụp màn hình;
  tab lỗi được giữ lại để xem. Lỗi sau khi đã bấm Đăng, hoặc phần mềm tắt giữa chừng → **không tự đăng lại** (tránh đăng trùng).
- **Chạy thử**: chạy hết các bước (kể cả chọn ngày/giờ hẹn) nhưng dừng trước nút Đăng / Lên lịch — kiểm tra profile đã đăng nhập và kịch bản còn khớp giao diện.
  (YouTube: video thành bản nháp, xoá tay nếu không cần.)
- **Giao diện nền tảng hay đổi**: kịch bản tìm phần tử theo nhiều cách và báo rõ bước nào không tìm thấy; khi đó cần cập nhật phần mềm.
- Kịch bản ở `src/core/posting/platforms.js`, lịch ở `src/core/posting/index.js`; test với trang giả lập: `test/posting.js`.
- Chỉ dùng cho tài khoản của chính bạn. Đăng dồn dập hoặc cùng một nội dung lên nhiều tài khoản dễ bị nền tảng hạn chế; tuân thủ quy định của từng nền tảng.

API (cùng token): `GET /api/posting`, `PUT /api/posting/settings`, `POST|PUT|DELETE /api/posting/channels[/:cid]`,
`POST /api/posting/channels/:cid/scan|schedule`, `PUT|DELETE /api/posting/jobs/:jid`, `POST /api/posting/jobs/:jid/run|cancel`, `GET /api/posting/jobs/:jid/shot`.

## Lộ trình

1. ✅ MVP: profile, proxy, fingerprint, API, bản Windows.
2. ✅ Sync hub: đồng bộ giữa nhiều máy (0.2–0.6.3; bỏ từ 0.7.0).
3. ✅ Nút cập nhật phần mềm (0.4.0).
4. 🧪 Lõi ShardX tuỳ chọn (0.5.0, bản thử).
5. ✅ Trợ lý AI giai đoạn 1 (0.6.0): giao việc cho một profile, hỏi duyệt, giới hạn bước/chi phí. 0.6.1: thêm Google Gemini, danh sách khoá AI tự chuyển khi lỗi. 0.6.2: thêm ChatGPT (khoá API OpenAI). 0.6.3: đăng nhập tài khoản ChatGPT.
6. ✅ Đăng video theo lịch TikTok / Facebook / YouTube cho nhiều profile (0.8.0); hẹn giờ trên nền tảng + giờ/ngày ngẫu nhiên (0.9.0).
7. Trợ lý AI giai đoạn 2: việc mẫu, chạy qua nhiều profile, hẹn giờ.
8. Chế độ server: chạy trên VM Linux (Xvfb + noVNC) để điều khiển từ xa.

## ⚖️ Giấy phép

- **Mã nguồn**: [MIT](LICENSE) — tự do dùng, sửa, phân phối, chỉ cần giữ ghi công.
- `src/vendor/shardx-sdk/` là mã của ShardBrowser theo giấy phép MIT riêng (xem file LICENSE trong thư mục đó). **Lõi ShardX** không nằm trong repo; người dùng tự tải trong app và phải tuân theo giấy phép đóng mã của nhóm ShardBrowser.
- **Tên và logo LA Profile Browser / Linh Anh Digital** là dấu hiệu nhận diện của Linh Anh Digital, không thuộc giấy phép MIT: không dùng để giới thiệu sản phẩm khác như thể do Linh Anh Digital làm ra.

---

Ý tưởng & phát triển: **Linh Anh Digital** · [linhanhdigital.com](https://linhanhdigital.com) · 📞 0328 083 886 · ✉️ linhanhdigital@gmail.com
