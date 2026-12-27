# VéViệt — Hệ thống đăng ký vé sự kiện có xác thực email

## Cài đặt & Chạy trên máy chủ

```bash
# 1. Giải nén và vào thư mục dự án
cd ticket-booking-app

# 2. Cài đặt dependencies
npm install --omit=dev

# 3. Kiểm tra/chỉnh sửa cấu hình trong .env (cổng PORT, JWT_SECRET, SMTP_*)

# 4. Khởi chạy máy chủ
npm start
# Hoặc chạy nền bằng PM2:
# pm2 start server.js --name veviet
```

Mặc định ứng dụng chạy tại cổng `3000` (hoặc biến `PORT` trong `.env`).
