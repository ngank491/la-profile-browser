'use strict';
// Khoá công khai Ed25519 dùng để kiểm tra chữ ký bản cập nhật (release.json.sig).
// Khoá bí mật tương ứng chỉ nằm trên máy phát hành: /home/claude/.config/lapb-release/update-signing-key.pem (CT 192.168.1.8).
// Mất khoá bí mật => phải phát hành bản mới với khoá mới và mọi máy cài lại thủ công một lần.
module.exports = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEA+Ap+s4KP/LytVcfu0rGE9rCkQlybk73rxN2C3s/zEgQ=
-----END PUBLIC KEY-----`;
