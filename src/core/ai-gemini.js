'use strict';
// Bộ lệnh trình duyệt cho Gemini (function calling). Gemini không dùng được bộ công cụ trình duyệt riêng của Claude,
// nên khai báo lại cùng tên thao tác và gọi thẳng vào cùng driver (ai-browser.js) => cùng cách đọc trang, cùng ref.
const OBJ = (properties, required) => ({ type: 'OBJECT', properties, ...(required && required.length ? { required } : {}) });
const STR = (description, extra = {}) => ({ type: 'STRING', description, ...extra });
const NUM = (description) => ({ type: 'NUMBER', description });
const TARGET = {
  ref: STR('ref của phần tử lấy từ read_page/find, vd "ref_12" (nên dùng)'),
  x: NUM('Toạ độ x (pixel trong khung nhìn, theo ảnh chụp màn hình) nếu không có ref'),
  y: NUM('Toạ độ y nếu không có ref'),
};

const DECLARATIONS = [
  { name: 'navigate', description: 'Mở một địa chỉ web http/https trong tab đang dùng, hoặc "back" / "forward" / "reload".', parameters: OBJ({ url: STR('Địa chỉ cần mở') }, ['url']) },
  { name: 'read_page', description: 'Đọc cấu trúc trang: nút, ô nhập, link, tiêu đề và chữ đang hiển thị; mỗi phần tử bấm/điền được có ref (vd ref_12). filter "interactive" = chỉ phần tử bấm/nhập được; "all" = cả phần nằm ngoài màn hình.', parameters: OBJ({ filter: STR('visible | interactive | all', { enum: ['visible', 'interactive', 'all'] }), ref: STR('Chỉ đọc phần bên trong phần tử có ref này') }) },
  { name: 'find', description: 'Tìm phần tử đang hiển thị theo chữ (nút, ô nhập, link, đoạn chữ); trả về ref.', parameters: OBJ({ query: STR('Chữ cần tìm, vd "Gửi tin nhắn"') }, ['query']) },
  { name: 'get_page_text', description: 'Lấy toàn bộ chữ trên trang (tối đa khoảng 15000 ký tự).' },
  { name: 'screenshot', description: 'Chụp màn hình tab đang dùng (ảnh gửi kèm ngay sau kết quả). Chỉ dùng khi cần nhìn bố cục hoặc nội dung dạng ảnh.' },
  { name: 'left_click', description: 'Bấm chuột trái vào phần tử (theo ref, hoặc toạ độ x,y).', parameters: OBJ({ ...TARGET, modifiers: STR('Phím giữ kèm, vd "ctrl" hoặc "shift"') }) },
  { name: 'double_click', description: 'Bấm đúp vào phần tử.', parameters: OBJ(TARGET) },
  { name: 'right_click', description: 'Bấm chuột phải vào phần tử.', parameters: OBJ(TARGET) },
  { name: 'hover', description: 'Rê chuột lên phần tử (mở menu thả xuống).', parameters: OBJ(TARGET) },
  { name: 'type', description: 'Gõ chữ vào ô đang được chọn (bấm vào ô trước).', parameters: OBJ({ text: STR('Chữ cần gõ') }, ['text']) },
  { name: 'key', description: 'Nhấn phím hoặc tổ hợp phím, vd "Enter", "Tab", "ctrl+a"; nhiều phím cách nhau dấu cách.', parameters: OBJ({ text: STR('Phím'), repeat: NUM('Số lần nhấn, mặc định 1') }, ['text']) },
  { name: 'form_input', description: 'Điền giá trị cho ô nhập / ô chọn / ô đánh dấu theo ref (ghi đè giá trị cũ). Ô đánh dấu dùng "true" hoặc "false".', parameters: OBJ({ ref: STR('ref của ô'), value: STR('Giá trị') }, ['ref', 'value']) },
  { name: 'scroll', description: 'Cuộn trang.', parameters: OBJ({ direction: STR('up | down | left | right', { enum: ['up', 'down', 'left', 'right'] }), amount: NUM('Số nấc cuộn 1–10, mặc định 3'), x: NUM('Vị trí chuột x khi cuộn (tuỳ chọn)'), y: NUM('Vị trí chuột y (tuỳ chọn)') }, ['direction']) },
  { name: 'wait', description: 'Chờ trang tải (tối đa 30 giây).', parameters: OBJ({ seconds: NUM('Số giây') }, ['seconds']) },
  { name: 'list_tabs', description: 'Xem danh sách tab đang mở.' },
  { name: 'new_tab', description: 'Mở tab mới và chuyển sang tab đó.' },
  { name: 'switch_tab', description: 'Chuyển sang tab khác.', parameters: OBJ({ tab_id: STR('tab_id lấy từ list_tabs') }, ['tab_id']) },
  { name: 'close_tab', description: 'Đóng một tab.', parameters: OBJ({ tab_id: STR('tab_id') }, ['tab_id']) },
  { name: 'request_approval', description: 'Xin người dùng duyệt TRƯỚC khi làm một hành động gửi ra ngoài hoặc không hoàn tác được (gửi tin nhắn, đăng bài, bình luận, thích, theo dõi, xoá, đổi cài đặt, đặt hàng, thanh toán). Trả về người dùng đồng ý hay từ chối.', parameters: OBJ({ action: STR('Việc sẽ làm, một câu'), content: STR('Nội dung chính xác sẽ gửi/đăng, nếu có') }, ['action']) },
];

const target = (a) => {
  if (a.ref) return { type: 'ref', ref: String(a.ref) };
  if (Number.isFinite(Number(a.x)) && Number.isFinite(Number(a.y)) && a.x !== undefined && a.y !== undefined) return { type: 'coordinate', x: Number(a.x), y: Number(a.y) };
  return null;
};

// tên lệnh Gemini -> { member (tên thao tác chung), method (hàm của driver), input(args) }
const MAP = {
  navigate: { method: 'navigate', input: (a) => ({ url: String(a.url || '') }) },
  read_page: { method: 'read_page', input: (a) => ({ filter: a.filter === 'interactive' || a.filter === 'all' ? a.filter : null, ref: a.ref || null }) },
  find: { method: 'find', input: (a) => ({ query: String(a.query || '') }) },
  get_page_text: { method: 'get_page_text', input: () => ({}) },
  screenshot: { method: 'screenshot', input: () => ({}) },
  left_click: { method: 'left_click', needsTarget: true, input: (a) => ({ target: target(a), modifiers: a.modifiers || null }) },
  double_click: { method: 'double_click', needsTarget: true, input: (a) => ({ target: target(a) }) },
  right_click: { method: 'right_click', needsTarget: true, input: (a) => ({ target: target(a) }) },
  hover: { method: 'hover', needsTarget: true, input: (a) => ({ target: target(a) }) },
  type: { method: 'type_', input: (a) => ({ text: String(a.text ?? '') }) },
  key: { method: 'key', input: (a) => ({ text: String(a.text || ''), repeat: a.repeat ? Number(a.repeat) : null }) },
  form_input: { method: 'form_input', input: (a) => ({ target: { type: 'ref', ref: String(a.ref || '') }, value: a.value }) },
  scroll: { method: 'scroll', input: (a) => ({ scroll_direction: a.direction, scroll_amount: a.amount ? Number(a.amount) : null, target: { type: 'coordinate', x: a.x !== undefined ? Number(a.x) : undefined, y: a.y !== undefined ? Number(a.y) : undefined } }) },
  wait: { method: 'wait', input: (a) => ({ duration: Number(a.seconds) || 1 }) },
  list_tabs: { method: 'list_tabs', input: () => ({}) },
  new_tab: { method: 'new_tab', input: () => ({}) },
  switch_tab: { method: 'switch_tab', input: (a) => ({ tab_id: String(a.tab_id || '') }) },
  close_tab: { method: 'close_tab', input: (a) => ({ tab_id: String(a.tab_id || '') }) },
};

// Cùng bộ lệnh ở dạng công cụ của OpenAI (JSON Schema chữ thường).
function toJsonSchema(x) {
  if (!x || typeof x !== 'object') return x;
  if (Array.isArray(x)) return x.map(toJsonSchema);
  const o = {};
  for (const [k, v] of Object.entries(x)) o[k] = k === 'type' && typeof v === 'string' ? v.toLowerCase() : toJsonSchema(v);
  return o;
}
const OPENAI_TOOLS = DECLARATIONS.map((d) => ({
  type: 'function',
  function: { name: d.name, description: d.description, parameters: d.parameters ? toJsonSchema(d.parameters) : { type: 'object', properties: {} } },
}));

// Dạng công cụ của Responses API (ChatGPT đăng nhập).
const RESPONSES_TOOLS = OPENAI_TOOLS.map((x) => ({ type: 'function', name: x.function.name, description: x.function.description, parameters: x.function.parameters, strict: false }));

module.exports = { DECLARATIONS, MAP, OPENAI_TOOLS, RESPONSES_TOOLS };
