const nodemailer = require('nodemailer');
const { readDb, writeDb } = require('./db');

function isSmtpConfigured() {
  return Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
}

function isHttpsMailerConfigured() {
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
  const db = readDb();
  db.devEmails = db.devEmails || [];
  db.devEmails.unshift({
    id: 'mail-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7),
    to,
    subject,
    html,
    text,
    code: code || null,
    sentAt: new Date().toISOString()
  });
  if (db.devEmails.length > 50) {
    db.devEmails = db.devEmails.slice(0, 50);
  }
  writeDb(db);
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

async function sendViaBrevo({ from, to, subject, html, text }) {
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

  // 1. Ưu tiên gửi qua HTTPS (không bị Render Free Tier chặn cổng SMTP)
  if (process.env.GMAIL_APPS_SCRIPT_URL) {
    try {
      return await sendViaGmailAppsScript({ to, subject, html, text });
    } catch (err) {
      console.error('[Mailer] Apps Script failed:', err.message);
    }
  }

  if (process.env.BREVO_API_KEY) {
    try {
      return await sendViaBrevo({ from, to, subject, html, text });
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

  // 2. Gửi qua SMTP với timeout ngắn (tránh treo request)
  if (isSmtpConfigured()) {
    try {
      const transporter = createTransporter();
      const info = await transporter.sendMail({ from, to, subject, html, text });
      return { mode: 'smtp', messageId: info.messageId };
    } catch (err) {
      console.error('[Mailer] SMTP send failed, falling back to Dev Inbox:', err.message);
      saveDevEmail({ to, subject, html, text, code });
      return { mode: 'dev_fallback', error: err.message };
    }
  }

  saveDevEmail({ to, subject, html, text, code });
  console.log(`[Mailer][DEV] To: ${to} | Subject: ${subject}${code ? ` | OTP: ${code}` : ''}`);
  return { mode: 'dev' };
}

function buildVerificationEmailHtml({ fullName, code }) {
  return `
  <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 520px; margin: 0 auto; background: #FAF8F5; border: 1px solid #E4E0D8; border-radius: 12px; padding: 32px; color: #18181B;">
    <div style="font-size: 13px; letter-spacing: 0.08em; text-transform: uppercase; color: #D94E28; font-weight: 700; margin-bottom: 12px;">VéViệt · Xác thực tài khoản</div>
    <h2 style="margin: 0 0 12px; font-size: 22px; color: #18181B;">Xin chào ${fullName},</h2>
    <p style="margin: 0 0 20px; font-size: 15px; line-height: 1.6; color: #52525B;">
      Cảm ơn bạn đã đăng ký tài khoản trên <strong>VéViệt</strong>. Vui lòng nhập mã xác thực 6 chữ số dưới đây để kích hoạt tài khoản và tiếp tục đặt vé:
    </p>
    <div style="background: #FFFFFF; border: 1px dashed #D94E28; border-radius: 10px; padding: 20px; text-align: center; margin: 24px 0;">
      <div style="font-size: 34px; font-weight: 700; letter-spacing: 8px; color: #D94E28; font-family: monospace;">${code}</div>
      <div style="font-size: 12px; color: #71717A; margin-top: 8px;">Mã có hiệu lực trong 10 phút</div>
    </div>
    <p style="margin: 0; font-size: 13px; color: #71717A;">
      Nếu bạn không thực hiện yêu cầu này, vui lòng bỏ qua email này.
    </p>
  </div>
  `;
}

function buildTicketEmailHtml({ fullName, booking, event }) {
  const formattedPrice = new Intl.NumberFormat('vi-VN').format(booking.totalPrice) + ' đ';
  return `
  <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 540px; margin: 0 auto; background: #FAF8F5; border: 1px solid #E4E0D8; border-radius: 12px; padding: 32px; color: #18181B;">
    <div style="font-size: 13px; letter-spacing: 0.08em; text-transform: uppercase; color: #1F6E58; font-weight: 700; margin-bottom: 12px;">VéViệt · Xác nhận đăng ký vé</div>
    <h2 style="margin: 0 0 12px; font-size: 22px;">Đặt vé thành công!</h2>
    <p style="margin: 0 0 20px; font-size: 15px; line-height: 1.6; color: #52525B;">
      Xin chào <strong>${fullName}</strong>, vé điện tử của bạn đã được phát hành. Vui lòng xuất trình mã vé tại cổng check-in.
    </p>
    <div style="background: #FFFFFF; border: 1px solid #E4E0D8; border-radius: 10px; padding: 20px; margin-bottom: 20px;">
      <div style="font-size: 12px; color: #71717A; text-transform: uppercase;">Mã vé điện tử</div>
      <div style="font-size: 24px; font-weight: 700; font-family: monospace; color: #18181B; margin: 4px 0 16px;">${booking.ticketCode}</div>
      <div style="border-top: 1px solid #F0EDE6; padding-top: 12px; font-size: 14px; line-height: 1.7;">
        <div><strong>Sự kiện:</strong> ${event.title}</div>
        <div><strong>Thời gian:</strong> ${event.date} · ${event.time}</div>
        <div><strong>Địa điểm:</strong> ${event.venue}</div>
        <div><strong>Hạng vé:</strong> ${booking.tierName} × ${booking.quantity}</div>
        <div><strong>Tổng thanh toán:</strong> ${formattedPrice}</div>
      </div>
    </div>
  </div>
  `;
}

module.exports = {
  isSmtpConfigured: isAnyRealMailerConfigured,
  sendEmail,
  buildVerificationEmailHtml,
  buildTicketEmailHtml
};
