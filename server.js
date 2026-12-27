require('dotenv').config({ override: true });
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { readDb, writeDb } = require('./src/db');
const {
  isSmtpConfigured,
  sendEmail,
  buildVerificationEmailHtml,
  buildTicketEmailHtml
} = require('./src/mailer');

const app = express();
const PORT = Number(process.env.PORT || 3000);
const JWT_SECRET = process.env.JWT_SECRET || 'veviet_dev_secret_2026';

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

function generateOtp() {
  return String(crypto.randomInt(100000, 999999));
}

function signToken(user) {
  return jwt.sign(
    { sub: user.id, email: user.email, fullName: user.fullName },
    JWT_SECRET,
    { expiresIn: '7d' }
  );
}

function authMiddleware(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) {
    return res.status(401).json({ error: 'Vui lòng đăng nhập để thực hiện thao tác này.' });
  }
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    const db = readDb();
    const user = db.users.find((u) => u.id === payload.sub);
    if (!user) {
      return res.status(401).json({ error: 'Phiên đăng nhập không hợp lệ.' });
    }
    if (!user.verified) {
      return res.status(403).json({
        error: 'Tài khoản chưa được xác thực email.',
        requiresVerification: true,
        email: user.email
      });
    }
    req.user = user;
    next();
  } catch {
    return res.status(401).json({ error: 'Phiên đăng nhập đã hết hạn, vui lòng đăng nhập lại.' });
  }
}

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    smtpConfigured: isSmtpConfigured(),
    devInboxEnabled: !isSmtpConfigured()
  });
});

// Đăng ký tài khoản + gửi mã xác thực 6 số qua email
app.post('/api/auth/register', async (req, res) => {
  try {
    const fullName = String(req.body.fullName || '').trim();
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');

    if (!fullName || fullName.length < 2) {
      return res.status(400).json({ error: 'Vui lòng nhập họ tên đầy đủ (tối thiểu 2 ký tự).' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Địa chỉ email không hợp lệ.' });
    }
    if (password.length < 6) {
      return res.status(400).json({ error: 'Mật khẩu phải có ít nhất 6 ký tự.' });
    }

    const db = readDb();
    const existing = db.users.find((u) => u.email === email);
    if (existing && existing.verified) {
      return res.status(409).json({ error: 'Email này đã được đăng ký. Vui lòng đăng nhập.' });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const otpCode = generateOtp();
    const otpHash = await bcrypt.hash(otpCode, 8);
    const otpExpiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

    if (existing && !existing.verified) {
      existing.fullName = fullName;
      existing.passwordHash = passwordHash;
      existing.otpHash = otpHash;
      existing.otpExpiresAt = otpExpiresAt;
      existing.lastOtpSentAt = new Date().toISOString();
    } else {
      db.users.push({
        id: 'usr-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex'),
        fullName,
        email,
        passwordHash,
        verified: false,
        otpHash,
        otpExpiresAt,
        lastOtpSentAt: new Date().toISOString(),
        createdAt: new Date().toISOString()
      });
    }

    writeDb(db);

    const mailResult = await sendEmail({
      to: email,
      subject: `[VéViệt] Mã xác thực tài khoản của bạn: ${otpCode}`,
      text: `Xin chào ${fullName}, mã xác thực tài khoản VéViệt của bạn là: ${otpCode} (hiệu lực 10 phút).`,
      html: buildVerificationEmailHtml({ fullName, code: otpCode }),
      code: otpCode
    });

    res.status(201).json({
      message: 'Mã xác thực đã được gửi đến email của bạn.',
      email,
      mailMode: mailResult.mode
    });
  } catch (err) {
    console.error('[Register Error]', err);
    res.status(500).json({ error: 'Có lỗi xảy ra khi đăng ký tài khoản.' });
  }
});

// Xác thực mã OTP email
app.post('/api/auth/verify-email', async (req, res) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const code = String(req.body.code || '').trim();

    if (!email || !/^\d{6}$/.test(code)) {
      return res.status(400).json({ error: 'Vui lòng nhập đầy đủ email và mã xác thực 6 chữ số.' });
    }

    const db = readDb();
    const user = db.users.find((u) => u.email === email);
    if (!user) {
      return res.status(404).json({ error: 'Không tìm thấy tài khoản với email này.' });
    }
    if (user.verified) {
      const token = signToken(user);
      return res.json({
        message: 'Tài khoản đã được xác thực trước đó.',
        token,
        user: { id: user.id, fullName: user.fullName, email: user.email }
      });
    }
    if (!user.otpExpiresAt || new Date(user.otpExpiresAt).getTime() < Date.now()) {
      return res.status(400).json({ error: 'Mã xác thực đã hết hạn. Vui lòng yêu cầu gửi lại mã mới.' });
    }

    const isMatch = await bcrypt.compare(code, user.otpHash);
    if (!isMatch) {
      return res.status(400).json({ error: 'Mã xác thực không chính xác. Vui lòng kiểm tra lại.' });
    }

    user.verified = true;
    user.otpHash = null;
    user.otpExpiresAt = null;
    user.verifiedAt = new Date().toISOString();
    writeDb(db);

    const token = signToken(user);
    res.json({
      message: 'Xác thực email thành công! Bạn đã đăng nhập.',
      token,
      user: { id: user.id, fullName: user.fullName, email: user.email }
    });
  } catch (err) {
    console.error('[Verify Error]', err);
    res.status(500).json({ error: 'Có lỗi xảy ra khi xác thực email.' });
  }
});

// Gửi lại mã OTP
app.post('/api/auth/resend-code', async (req, res) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const db = readDb();
    const user = db.users.find((u) => u.email === email);

    if (!user) {
      return res.status(404).json({ error: 'Không tìm thấy tài khoản với email này.' });
    }
    if (user.verified) {
      return res.status(400).json({ error: 'Tài khoản này đã được xác thực rồi.' });
    }

    if (user.lastOtpSentAt) {
      const elapsed = Date.now() - new Date(user.lastOtpSentAt).getTime();
      if (elapsed < 20000) {
        const waitSec = Math.ceil((20000 - elapsed) / 1000);
        return res.status(429).json({ error: `Vui lòng đợi ${waitSec} giây trước khi gửi lại mã.` });
      }
    }

    const otpCode = generateOtp();
    user.otpHash = await bcrypt.hash(otpCode, 8);
    user.otpExpiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    user.lastOtpSentAt = new Date().toISOString();
    writeDb(db);

    const mailResult = await sendEmail({
      to: email,
      subject: `[VéViệt] Mã xác thực mới của bạn: ${otpCode}`,
      text: `Xin chào ${user.fullName}, mã xác thực mới của bạn là: ${otpCode} (hiệu lực 10 phút).`,
      html: buildVerificationEmailHtml({ fullName: user.fullName, code: otpCode }),
      code: otpCode
    });

    res.json({
      message: 'Đã gửi lại mã xác thực mới tới email của bạn.',
      mailMode: mailResult.mode
    });
  } catch (err) {
    console.error('[Resend Error]', err);
    res.status(500).json({ error: 'Không thể gửi lại mã xác thực.' });
  }
});

// Đăng nhập
app.post('/api/auth/login', async (req, res) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');

    const db = readDb();
    const user = db.users.find((u) => u.email === email);
    if (!user) {
      return res.status(401).json({ error: 'Email hoặc mật khẩu không đúng.' });
    }

    const valid = await bcrypt.compare(password, user.passwordHash);
    if (!valid) {
      return res.status(401).json({ error: 'Email hoặc mật khẩu không đúng.' });
    }

    if (!user.verified) {
      return res.status(403).json({
        error: 'Tài khoản chưa xác thực email. Vui lòng nhập mã xác thực đã gửi về email.',
        requiresVerification: true,
        email: user.email
      });
    }

    const token = signToken(user);
    res.json({
      token,
      user: { id: user.id, fullName: user.fullName, email: user.email }
    });
  } catch (err) {
    console.error('[Login Error]', err);
    res.status(500).json({ error: 'Có lỗi xảy ra khi đăng nhập.' });
  }
});

app.get('/api/auth/me', authMiddleware, (req, res) => {
  res.json({
    user: {
      id: req.user.id,
      fullName: req.user.fullName,
      email: req.user.email
    }
  });
});

// Danh sách sự kiện
app.get('/api/events', (req, res) => {
  const db = readDb();
  res.json({ events: db.events });
});

// Đăng ký vé (bắt buộc đăng nhập & đã xác thực email)
app.post('/api/bookings', authMiddleware, async (req, res) => {
  try {
    const { eventId, tierId, quantity, attendeeName, phone, note } = req.body;
    const qty = Number(quantity);

    if (!eventId || !tierId || !Number.isInteger(qty) || qty < 1 || qty > 10) {
      return res.status(400).json({ error: 'Thông tin loại vé hoặc số lượng không hợp lệ (1–10 vé).' });
    }

    const cleanName = String(attendeeName || req.user.fullName).trim();
    const cleanPhone = String(phone || '').trim();
    if (!cleanPhone || cleanPhone.length < 8) {
      return res.status(400).json({ error: 'Vui lòng nhập số điện thoại liên hệ hợp lệ.' });
    }

    const db = readDb();
    const event = db.events.find((e) => e.id === eventId);
    if (!event) {
      return res.status(404).json({ error: 'Không tìm thấy sự kiện.' });
    }

    const tier = event.tiers.find((t) => t.id === tierId);
    if (!tier) {
      return res.status(404).json({ error: 'Không tìm thấy hạng vé.' });
    }

    if (tier.remaining < qty) {
      return res.status(409).json({ error: `Hạng vé này chỉ còn ${tier.remaining} vé.` });
    }

    tier.remaining -= qty;
    const ticketCode = 'VE-' + crypto.randomBytes(3).toString('hex').toUpperCase();
    const booking = {
      id: 'bk-' + Date.now() + '-' + crypto.randomBytes(2).toString('hex'),
      ticketCode,
      userId: req.user.id,
      userEmail: req.user.email,
      attendeeName: cleanName,
      phone: cleanPhone,
      note: String(note || '').trim(),
      eventId: event.id,
      eventTitle: event.title,
      eventDate: event.date,
      eventTime: event.time,
      eventVenue: event.venue,
      tierId: tier.id,
      tierName: tier.name,
      unitPrice: tier.price,
      quantity: qty,
      totalPrice: tier.price * qty,
      status: 'confirmed',
      createdAt: new Date().toISOString()
    };

    db.bookings.unshift(booking);
    writeDb(db);

    await sendEmail({
      to: req.user.email,
      subject: `[VéViệt] Xác nhận vé điện tử ${ticketCode} - ${event.title}`,
      text: `Bạn đã đăng ký thành công ${qty} vé (${tier.name}) cho sự kiện ${event.title}. Mã vé: ${ticketCode}.`,
      html: buildTicketEmailHtml({ fullName: cleanName, booking, event })
    });

    res.status(201).json({
      message: 'Đăng ký vé thành công! Vé điện tử đã được gửi về email của bạn.',
      booking
    });
  } catch (err) {
    console.error('[Booking Error]', err);
    res.status(500).json({ error: 'Có lỗi xảy ra khi đăng ký vé.' });
  }
});

// Danh sách vé của người dùng đang đăng nhập
app.get('/api/bookings/my', authMiddleware, (req, res) => {
  const db = readDb();
  const bookings = db.bookings.filter((b) => b.userId === req.user.id);
  res.json({ bookings });
});

// Hủy vé
app.delete('/api/bookings/:id', authMiddleware, (req, res) => {
  const db = readDb();
  const idx = db.bookings.findIndex((b) => b.id === req.params.id && b.userId === req.user.id);
  if (idx === -1) {
    return res.status(404).json({ error: 'Không tìm thấy vé cần hủy.' });
  }

  const booking = db.bookings[idx];
  const event = db.events.find((e) => e.id === booking.eventId);
  if (event) {
    const tier = event.tiers.find((t) => t.id === booking.tierId);
    if (tier) {
      tier.remaining = Math.min(tier.total, tier.remaining + booking.quantity);
    }
  }

  db.bookings.splice(idx, 1);
  writeDb(db);
  res.json({ message: 'Đã hủy vé và hoàn lại số lượng ghế.' });
});

// Hộp thư mô phỏng (chỉ bật khi chưa cấu hình SMTP thật)
app.get('/api/dev/inbox', (req, res) => {
  if (isSmtpConfigured()) {
    return res.json({ enabled: false, emails: [] });
  }
  const emailFilter = String(req.query.email || '').trim().toLowerCase();
  const db = readDb();
  const emails = (db.devEmails || []).filter((m) =>
    emailFilter ? m.to.toLowerCase() === emailFilter : true
  );
  res.json({ enabled: true, emails });
});

app.listen(PORT, () => {
  console.log(`VéViệt server running at http://localhost:${PORT}`);
});
