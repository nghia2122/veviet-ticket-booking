const nodemailer = require('nodemailer');
const config = require('./config');

// Dev Inbox chỉ hoạt động trong môi trường development (không bao giờ lưu/trả trên production)
const devEmailMemory = [];

const isTestEnv = process.env.NODE_ENV === 'test';

function isSmtpConfigured() {
  if (isTestEnv) return false;
  return Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
}

function isHttpsMailerConfigured() {
  if (isTestEnv) return false;
  return Boolean(process.env.RESEND_API_KEY || process.env.BREVO_API_KEY || process.env.GMAIL_APPS_SCRIPT_URL);
}

function isAnyRealMailerConfigured() {
  return isHttpsMailerConfigured() || isSmtpConfigured();
}

function createTransporter() {
  if (!isSmtpConfigured()) return null;
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: process.env.SMTP_SECURE === 'true',
    connectionTimeout: 8000,
    greetingTimeout: 8000,
    socketTimeout: 10000,
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS
    }
  });
}

function saveDevEmail({ to, subject, html, text, code }) {
  if (!config.security.allowDevInbox) return;
  devEmailMemory.unshift({
    id: 'mail-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7),
    to,
    subject,
    html,
    text,
    code: code || null,
    sentAt: new Date().toISOString()
  });
  if (devEmailMemory.length > 50) {
    devEmailMemory.length = 50;
  }
}

function getDevEmails(emailFilter = '') {
  if (!config.security.allowDevInbox) return [];
  const filter = String(emailFilter || '').trim().toLowerCase();
  return devEmailMemory.filter((m) => (filter ? m.to.toLowerCase() === filter : true));
}

async function sendViaGmailAppsScript({ to, subject, html, text }) {
  const url = process.env.GMAIL_APPS_SCRIPT_URL;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      secret: process.env.GMAIL_APPS_SCRIPT_SECRET || '',
      to,
      subject,
      html,
      text
    }),
    signal: AbortSignal.timeout(12000)
  });
  if (!res.ok) {
    throw new Error(`Apps Script HTTP ${res.status}`);
  }
  return { mode: 'apps_script' };
}

async function sendViaBrevo({ to, subject, html, text }) {
  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      'api-key': process.env.BREVO_API_KEY,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      sender: { name: 'VéViệt', email: process.env.SMTP_USER || 'yahoohed@gmail.com' },
      to: [{ email: to }],
      subject,
      htmlContent: html,
      textContent: text
    }),
    signal: AbortSignal.timeout(12000)
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Brevo HTTP ${res.status}: ${errText}`);
  }
  return { mode: 'brevo' };
}

async function sendViaResend({ from, to, subject, html, text }) {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ from, to, subject, html, text }),
    signal: AbortSignal.timeout(12000)
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Resend HTTP ${res.status}: ${errText}`);
  }
  return { mode: 'resend' };
}

async function sendEmail({ to, subject, html, text, code }) {
  const from = process.env.SMTP_FROM || process.env.SMTP_USER || 'VéViệt <no-reply@veviet.local>';

  if (process.env.GMAIL_APPS_SCRIPT_URL) {
    try {
      return await sendViaGmailAppsScript({ to, subject, html, text });
    } catch (err) {
      console.error('[Mailer] Apps Script failed:', err.message);
    }
  }

  if (process.env.BREVO_API_KEY) {
    try {
      return await sendViaBrevo({ to, subject, html, text });
    } catch (err) {
      console.error('[Mailer] Brevo failed:', err.message);
    }
  }

  if (process.env.RESEND_API_KEY) {
    try {
      return await sendViaResend({ from, to, subject, html, text });
    } catch (err) {
      console.error('[Mailer] Resend failed:', err.message);
    }
  }

  if (isSmtpConfigured()) {
    try {
      const transporter = createTransporter();
      const info = await transporter.sendMail({ from, to, subject, html, text });
      return { mode: 'smtp', messageId: info.messageId };
    } catch (err) {
      console.error('[Mailer] SMTP send failed:', err.message);
      if (config.security.allowDevInbox) {
        saveDevEmail({ to, subject, html, text, code });
        return { mode: 'dev_fallback', error: err.message };
      }
      return { mode: 'failed', error: err.message };
    }
  }

  if (config.security.allowDevInbox) {
    saveDevEmail({ to, subject, html, text, code });
    console.log(`[Mailer][DEV] To: ${to} | Subject: ${subject}${code ? ` | OTP: ${code}` : ''}`);
    return { mode: 'dev' };
  }

  return { mode: 'failed', error: 'No mail transport configured' };
}

function wrapEmailLayout({ badge, badgeColor = '#D94E28', title, bodyHtml, footerNote }) {
  return `
  <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 560px; margin: 0 auto; background: #FAF8F5; border: 1px solid #E4E0D8; border-radius: 14px; padding: 32px; color: #18181B;">
    <div style="display:flex; align-items:center; gap:8px; margin-bottom: 18px;">
      <span style="display:inline-block; background:#D94E28; color:#fff; font-weight:700; padding:4px 10px; border-radius:6px; font-size:14px;">V</span>
      <span style="font-size:16px; font-weight:700; color:#18181B;">VéViệt</span>
    </div>
    <div style="font-size: 12px; letter-spacing: 0.08em; text-transform: uppercase; color: ${badgeColor}; font-weight: 700; margin-bottom: 10px;">${badge}</div>
    <h2 style="margin: 0 0 14px; font-size: 22px; color: #18181B;">${title}</h2>
    ${bodyHtml}
    <div style="border-top: 1px solid #E4E0D8; margin-top: 24px; padding-top: 16px; font-size: 12px; color: #71717A; line-height: 1.5;">
      ${footerNote || 'Email này được gửi tự động từ hệ thống VéViệt. Vui lòng không chia sẻ mã bảo mật cho bất kỳ ai.'}
    </div>
  </div>`;
}

function buildVerificationEmailHtml({ fullName, code, expiryMinutes = 5 }) {
  return wrapEmailLayout({
    badge: 'Xác thực tài khoản Gmail',
    title: `Xin chào ${fullName},`,
    bodyHtml: `
      <p style="margin: 0 0 18px; font-size: 15px; line-height: 1.6; color: #52525B;">
        Vui lòng nhập mã xác thực 6 chữ số dưới đây để kích hoạt tài khoản <strong>VéViệt</strong> của bạn:
      </p>
      <div style="background: #FFFFFF; border: 1px dashed #D94E28; border-radius: 10px; padding: 20px; text-align: center; margin: 20px 0;">
        <div style="font-size: 34px; font-weight: 700; letter-spacing: 8px; color: #D94E28; font-family: monospace;">${code}</div>
        <div style="font-size: 12px; color: #71717A; margin-top: 8px;">Hiệu lực trong ${expiryMinutes} phút · Chỉ sử dụng 1 lần</div>
      </div>
    `
  });
}

function buildPasswordResetEmailHtml({ fullName, code, expiryMinutes = 5 }) {
  return wrapEmailLayout({
    badge: 'Khôi phục mật khẩu',
    title: `Xin chào ${fullName},`,
    bodyHtml: `
      <p style="margin: 0 0 18px; font-size: 15px; line-height: 1.6; color: #52525B;">
        Chúng tôi nhận được yêu cầu đặt lại mật khẩu cho tài khoản <strong>VéViệt</strong> của bạn. Nhập mã OTP dưới đây để tiếp tục:
      </p>
      <div style="background: #FFFFFF; border: 1px dashed #D94E28; border-radius: 10px; padding: 20px; text-align: center; margin: 20px 0;">
        <div style="font-size: 34px; font-weight: 700; letter-spacing: 8px; color: #D94E28; font-family: monospace;">${code}</div>
        <div style="font-size: 12px; color: #71717A; margin-top: 8px;">Hiệu lực trong ${expiryMinutes} phút · Nếu không phải bạn yêu cầu, hãy bỏ qua email này</div>
      </div>
    `
  });
}

function buildTicketEmailHtml({ fullName, booking, event, tickets = [] }) {
  const formattedPrice = new Intl.NumberFormat('vi-VN').format(booking.totalPrice) + ' đ';
  const ticketListHtml = tickets
    .map((t) => `<li style="font-family: monospace; font-weight: 700; color: #18181B;">${t.ticketCode}</li>`)
    .join('');

  return wrapEmailLayout({
    badge: 'Xác nhận đăng ký vé điện tử',
    badgeColor: '#1F6E58',
    title: 'Đặt vé thành công!',
    bodyHtml: `
      <p style="margin: 0 0 18px; font-size: 15px; line-height: 1.6; color: #52525B;">
        Xin chào <strong>${fullName}</strong>, đơn đăng ký vé của bạn đã được xác nhận. Vui lòng mở mục <strong>Vé của tôi</strong> trên VéViệt để xuất trình mã QR tại cổng check-in.
      </p>
      <div style="background: #FFFFFF; border: 1px solid #E4E0D8; border-radius: 10px; padding: 18px; margin-bottom: 16px;">
        <div style="font-size: 12px; color: #71717A; text-transform: uppercase;">Mã đơn đặt vé</div>
        <div style="font-size: 20px; font-weight: 700; font-family: monospace; color: #1F6E58; margin: 4px 0 12px;">${booking.bookingCode}</div>
        <div style="border-top: 1px solid #F0EDE6; padding-top: 12px; font-size: 14px; line-height: 1.7;">
          <div><strong>Sự kiện:</strong> ${event.title}</div>
          <div><strong>Thời gian:</strong> ${event.eventDate} · ${event.eventTime}</div>
          <div><strong>Địa điểm:</strong> ${event.venue}</div>
          <div><strong>Hạng vé:</strong> ${booking.tierName} × ${booking.quantity}</div>
          <div><strong>Tổng giá trị:</strong> ${formattedPrice}</div>
        </div>
      </div>
      ${tickets.length ? `<div style="font-size:13px; color:#52525B;"><strong>Danh sách mã vé QR (${tickets.length} vé):</strong><ul style="margin:6px 0 0; padding-left:20px;">${ticketListHtml}</ul></div>` : ''}
    `
  });
}

function buildCancellationEmailHtml({ fullName, booking, event }) {
  return wrapEmailLayout({
    badge: 'Thông báo hủy vé',
    badgeColor: '#B91C1C',
    title: `Đã hủy đơn vé ${booking.bookingCode}`,
    bodyHtml: `
      <p style="margin: 0 0 18px; font-size: 15px; line-height: 1.6; color: #52525B;">
        Xin chào <strong>${fullName}</strong>, yêu cầu hủy vé của bạn đã được ghi nhận. Toàn bộ mã QR thuộc đơn này đã được vô hiệu hóa.
      </p>
      <div style="background: #FFFFFF; border: 1px solid #E4E0D8; border-radius: 10px; padding: 18px; font-size: 14px; line-height: 1.7;">
        <div><strong>Sự kiện:</strong> ${event.title}</div>
        <div><strong>Hạng vé:</strong> ${booking.tierName} × ${booking.quantity}</div>
        <div><strong>Trạng thái:</strong> Đã hủy</div>
      </div>
    `
  });
}

function buildEventUpdateEmailHtml({ fullName, event, changeSummary }) {
  return wrapEmailLayout({
    badge: 'Cập nhật thông tin sự kiện',
    badgeColor: '#D94E28',
    title: event.title,
    bodyHtml: `
      <p style="margin: 0 0 16px; font-size: 15px; line-height: 1.6; color: #52525B;">
        Xin chào <strong>${fullName}</strong>, ban tổ chức xin thông báo cập nhật mới nhất về sự kiện bạn đã đăng ký:
      </p>
      <div style="background: #FFFFFF; border: 1px solid #E4E0D8; border-radius: 10px; padding: 18px; font-size: 14px; line-height: 1.7;">
        <div><strong>Nội dung thay đổi:</strong> ${changeSummary}</div>
        <div><strong>Thời gian hiện tại:</strong> ${event.eventDate} · ${event.eventTime}</div>
        <div><strong>Địa điểm:</strong> ${event.venue}</div>
      </div>
    `
  });
}

module.exports = {
  isSmtpConfigured: isAnyRealMailerConfigured,
  sendEmail,
  getDevEmails,
  buildVerificationEmailHtml,
  buildPasswordResetEmailHtml,
  buildTicketEmailHtml,
  buildCancellationEmailHtml,
  buildEventUpdateEmailHtml
};
