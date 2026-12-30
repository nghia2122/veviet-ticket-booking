const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const config = require('../config');
const { query, withTransaction } = require('../db/pool');
const {
  parseAndValidateGmail,
  antiSpam,
  getClientIp,
  recordAuditLog
} = require('../security');
const {
  sendEmail,
  buildVerificationEmailHtml,
  buildPasswordResetEmailHtml
} = require('../mailer');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();

function generateOtp() {
  return String(crypto.randomInt(100000, 999999));
}

function signToken(user) {
  return jwt.sign(
    { sub: user.id, email: user.email, role: user.role },
    config.jwtSecret,
    { expiresIn: config.jwtExpiresIn }
  );
}

// Tạo CAPTCHA SVG
router.get('/captcha', (req, res) => {
  const challenge = antiSpam.createCaptcha();
  res.json(challenge);
});

// Đăng ký tài khoản (chỉ chấp nhận @gmail.com + chống spam nhiều lớp + OTP 5 phút)
router.post('/register', async (req, res) => {
  try {
    const ip = getClientIp(req);
    const fullName = String(req.body.fullName || '').trim();
    const rawEmail = String(req.body.email || '');
    const password = String(req.body.password || '');
    const captchaId = req.body.captchaId;
    const captchaAnswer = req.body.captchaAnswer;

    if (!fullName || fullName.length < 2 || fullName.length > 80) {
      return res.status(400).json({ error: 'Vui lòng nhập họ tên hợp lệ (2–80 ký tự).' });
    }

    const gmailCheck = parseAndValidateGmail(rawEmail);
    if (!gmailCheck.valid) {
      return res.status(400).json({ error: gmailCheck.reason });
    }
    const { email, canonicalEmail } = gmailCheck;

    if (password.length < 6 || password.length > 128) {
      return res.status(400).json({ error: 'Mật khẩu phải từ 6 đến 128 ký tự.' });
    }

    // Lớp 1 & 2: Kiểm tra tạm khóa theo cặp IP+Email hoặc quá tải IP
    const pairKey = `reg:pair:${ip}:${canonicalEmail}`;
    const ipKey = `reg:ip:${ip}`;
    const pairLockLeft = antiSpam.getLockRemainingSeconds(pairKey);
    if (pairLockLeft > 0) {
      return res.status(429).json({
        error: `Yêu cầu đăng ký cho địa chỉ này tạm bị giới hạn. Vui lòng thử lại sau ${pairLockLeft} giây.`
      });
    }

    const ipHits = antiSpam.count(ipKey, config.security.ipRegisterWindowMinutes);
    const pairHits = antiSpam.count(pairKey, config.security.ipRegisterWindowMinutes);

    if (ipHits >= config.security.ipRegisterMax) {
      await recordAuditLog({
        actorEmail: email,
        action: 'REGISTER_IP_RATE_LIMIT',
        req,
        severity: 'security',
        metadata: { ipHits }
      });
      return res.status(429).json({
        error: 'Có quá nhiều yêu cầu từ mạng của bạn. Vui lòng thử lại sau ít phút.'
      });
    }

    if (pairHits >= config.security.ipEmailPairMax) {
      antiSpam.lock(pairKey, 10);
      await recordAuditLog({
        actorEmail: email,
        action: 'REGISTER_PAIR_LOCKED',
        req,
        severity: 'security',
        metadata: { pairHits }
      });
      return res.status(429).json({
        error: 'Bạn đã gửi quá nhiều yêu cầu đăng ký liên tiếp. Vui lòng thử lại sau 10 phút.'
      });
    }

    // Lớp 3: Kích hoạt CAPTCHA khi có hành vi lặp lại
    const needsCaptcha =
      pairHits >= config.security.captchaTriggerThreshold ||
      ipHits >= config.security.captchaTriggerThreshold * 2;

    if (needsCaptcha) {
      if (!captchaId || !captchaAnswer || !antiSpam.verifyCaptcha(captchaId, captchaAnswer)) {
        const challenge = antiSpam.createCaptcha();
        return res.status(428).json({
          error: 'Vui lòng nhập mã xác nhận CAPTCHA để tiếp tục.',
          requiresCaptcha: true,
          captcha: challenge
        });
      }
    }

    antiSpam.hit(ipKey, config.security.ipRegisterWindowMinutes);
    antiSpam.hit(pairKey, config.security.ipRegisterWindowMinutes);

    // Kiểm tra email đã tồn tại chưa (không tiết lộ chi tiết tài khoản đã verified)
    const existingRes = await query(
      'SELECT id, email, canonical_email, verified, status FROM users WHERE canonical_email = $1 OR email = $2 LIMIT 1',
      [canonicalEmail, email]
    );
    const existing = existingRes.rows[0];

    if (existing && existing.verified) {
      await recordAuditLog({
        userId: existing.id,
        actorEmail: email,
        action: 'REGISTER_DUPLICATE_ATTEMPT',
        req,
        severity: 'warn'
      });
      // Thông báo chung, không tiết lộ chi tiết trạng thái tài khoản
      return res.status(400).json({
        error: 'Không thể hoàn tất đăng ký với địa chỉ Gmail này. Nếu bạn đã có tài khoản, vui lòng đăng nhập hoặc dùng chức năng quên mật khẩu.'
      });
    }

    // Kiểm tra giới hạn gửi OTP trong cửa sổ thời gian
    const otpCountRes = await query(
      `SELECT COUNT(*)::int AS cnt, MAX(created_at) AS last_sent
       FROM otp_verifications
       WHERE email = $1 AND purpose = 'register' AND created_at > NOW() - ($2 * INTERVAL '1 minute')`,
      [email, config.otp.windowMinutes]
    );
    const otpStats = otpCountRes.rows[0];
    if (otpStats.cnt >= config.otp.maxSendPerWindow) {
      return res.status(429).json({
        error: `Bạn đã yêu cầu gửi mã OTP quá ${config.otp.maxSendPerWindow} lần. Vui lòng thử lại sau ${config.otp.windowMinutes} phút.`
      });
    }

    if (otpStats.last_sent) {
      const elapsedSec = Math.floor((Date.now() - new Date(otpStats.last_sent).getTime()) / 1000);
      if (elapsedSec < config.otp.resendCooldownSeconds) {
        const wait = config.otp.resendCooldownSeconds - elapsedSec;
        return res.status(429).json({
          error: `Vui lòng đợi ${wait} giây trước khi gửi lại mã xác thực.`
        });
      }
    }

    const passwordHash = await bcrypt.hash(password, config.security.bcryptRounds);
    const otpCode = generateOtp();
    const otpHash = await bcrypt.hash(otpCode, 8);
    const expiresAt = new Date(Date.now() + config.otp.expiryMinutes * 60 * 1000);
    const role = config.adminEmails.includes(email) ? 'ADMIN' : 'USER';

    const userId = existing ? existing.id : 'usr-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex');

    await withTransaction(async (client) => {
      if (existing) {
        await client.query(
          `UPDATE users SET full_name = $1, email = $2, password_hash = $3, role = $4, updated_at = NOW() WHERE id = $5`,
          [fullName, email, passwordHash, role, existing.id]
        );
      } else {
        await client.query(
          `INSERT INTO users (id, full_name, email, canonical_email, password_hash, role, status, verified)
           VALUES ($1, $2, $3, $4, $5, $6, 'active', FALSE)`,
          [userId, fullName, email, canonicalEmail, passwordHash, role]
        );
      }

      // Vô hiệu hóa toàn bộ OTP cũ chưa sử dụng
      await client.query(
        `UPDATE otp_verifications SET invalidated_at = NOW()
         WHERE email = $1 AND purpose = 'register' AND used_at IS NULL AND invalidated_at IS NULL`,
        [email]
      );

      // Tạo OTP mới (hiệu lực 5 phút, băm bcrypt)
      const otpId = 'otp-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex');
      await client.query(
        `INSERT INTO otp_verifications (id, email, purpose, otp_hash, expires_at, max_attempts, ip_address)
         VALUES ($1, $2, 'register', $3, $4, $5, $6)`,
        [otpId, email, otpHash, expiresAt.toISOString(), config.otp.maxAttempts, ip]
      );
    });

    const mailResult = await sendEmail({
      to: email,
      subject: `[VéViệt] Mã xác thực Gmail của bạn: ${otpCode}`,
      text: `Xin chào ${fullName}, mã xác thực tài khoản VéViệt của bạn là: ${otpCode} (hiệu lực ${config.otp.expiryMinutes} phút).`,
      html: buildVerificationEmailHtml({
        fullName,
        code: otpCode,
        expiryMinutes: config.otp.expiryMinutes
      }),
      code: otpCode
    });

    await recordAuditLog({
      userId,
      actorEmail: email,
      action: 'USER_REGISTER_OTP_SENT',
      targetType: 'user',
      targetId: userId,
      req,
      metadata: { mailMode: mailResult.mode }
    });

    res.status(201).json({
      message: `Mã xác thực 6 chữ số đã được gửi tới ${email}. Mã có hiệu lực trong ${config.otp.expiryMinutes} phút.`,
      email,
      expiresAt: expiresAt.toISOString(),
      otpExpiresInSeconds: config.otp.expiryMinutes * 60,
      resendCooldownSeconds: config.otp.resendCooldownSeconds,
      mailMode: mailResult.mode
    });
  } catch (err) {
    console.error('[Register Error]', err);
    res.status(500).json({ error: 'Có lỗi xảy ra khi đăng ký tài khoản.' });
  }
});

// Xác thực OTP Gmail
router.post('/verify-email', async (req, res) => {
  try {
    const gmailCheck = parseAndValidateGmail(req.body.email);
    const code = String(req.body.code || '').trim();

    if (!gmailCheck.valid || !/^\d{6}$/.test(code)) {
      return res.status(400).json({ error: 'Vui lòng nhập Gmail hợp lệ và mã xác thực 6 chữ số.' });
    }
    const { email, canonicalEmail } = gmailCheck;

    const userRes = await query(
      'SELECT id, full_name, email, role, status, verified FROM users WHERE email = $1 OR canonical_email = $2 LIMIT 1',
      [email, canonicalEmail]
    );
    const user = userRes.rows[0];
    if (!user) {
      return res.status(400).json({ error: 'Mã xác thực không hợp lệ hoặc đã hết hạn.' });
    }
    if (user.status === 'locked') {
      return res.status(403).json({ error: 'Tài khoản đã bị khóa.' });
    }
    if (user.verified) {
      return res.status(400).json({ error: 'Tài khoản này đã được xác thực trước đó. Vui lòng đăng nhập.' });
    }

    const otpRes = await query(
      `SELECT * FROM otp_verifications
       WHERE email = $1 AND purpose = 'register' AND used_at IS NULL AND invalidated_at IS NULL
       ORDER BY created_at DESC LIMIT 1`,
      [user.email]
    );
    const otpRow = otpRes.rows[0];
    if (!otpRow) {
      return res.status(400).json({ error: 'Không tìm thấy mã xác thực còn hiệu lực. Vui lòng gửi lại mã mới.' });
    }

    if (new Date(otpRow.expires_at).getTime() < Date.now()) {
      await query('UPDATE otp_verifications SET invalidated_at = NOW() WHERE id = $1', [otpRow.id]);
      return res.status(400).json({ error: 'Mã xác thực đã hết hạn (5 phút). Vui lòng yêu cầu gửi lại mã mới.' });
    }

    if (otpRow.attempts >= otpRow.max_attempts) {
      await query('UPDATE otp_verifications SET invalidated_at = NOW() WHERE id = $1', [otpRow.id]);
      return res.status(429).json({
        error: 'Bạn đã nhập sai OTP quá số lần cho phép. Vui lòng yêu cầu gửi lại mã mới.'
      });
    }

    const isMatch = await bcrypt.compare(code, otpRow.otp_hash);
    if (!isMatch) {
      const nextAttempts = otpRow.attempts + 1;
      const shouldInvalidate = nextAttempts >= otpRow.max_attempts;
      await query(
        `UPDATE otp_verifications SET attempts = $1, invalidated_at = CASE WHEN $2 THEN NOW() ELSE NULL END WHERE id = $3`,
        [nextAttempts, shouldInvalidate, otpRow.id]
      );
      await recordAuditLog({
        userId: user.id,
        actorEmail: user.email,
        action: 'OTP_VERIFY_FAILED',
        req,
        severity: shouldInvalidate ? 'security' : 'warn',
        metadata: { attempts: nextAttempts }
      });

      const remaining = Math.max(0, otpRow.max_attempts - nextAttempts);
      if (remaining === 0) {
        return res.status(429).json({
          error: 'Bạn đã nhập sai OTP quá số lần cho phép. Mã đã bị vô hiệu hóa, vui lòng gửi lại mã mới.'
        });
      }
      return res.status(400).json({
        error: `Mã xác thực không chính xác. Bạn còn ${remaining} lần thử.`
      });
    }

    await withTransaction(async (client) => {
      await client.query('UPDATE otp_verifications SET used_at = NOW() WHERE id = $1', [otpRow.id]);
      await client.query(
        'UPDATE users SET verified = TRUE, verified_at = NOW(), updated_at = NOW() WHERE id = $1',
        [user.id]
      );
    });

    await recordAuditLog({
      userId: user.id,
      actorEmail: user.email,
      action: 'EMAIL_VERIFIED',
      targetType: 'user',
      targetId: user.id,
      req
    });

    const token = signToken(user);
    res.json({
      message: 'Xác thực Gmail thành công! Bạn đã đăng nhập.',
      token,
      user: {
        id: user.id,
        fullName: user.full_name,
        email: user.email,
        role: user.role
      }
    });
  } catch (err) {
    console.error('[Verify Email Error]', err);
    res.status(500).json({ error: 'Có lỗi xảy ra khi xác thực email.' });
  }
});

// Gửi lại mã OTP (cho phép cả register và reset_password)
router.post('/resend-code', async (req, res) => {
  try {
    const ip = getClientIp(req);
    const gmailCheck = parseAndValidateGmail(req.body.email);
    const purpose = req.body.purpose === 'reset_password' ? 'reset_password' : 'register';

    if (!gmailCheck.valid) {
      return res.status(400).json({ error: gmailCheck.reason });
    }
    const { email, canonicalEmail } = gmailCheck;

    const userRes = await query(
      'SELECT id, full_name, email, verified, status FROM users WHERE email = $1 OR canonical_email = $2 LIMIT 1',
      [email, canonicalEmail]
    );
    const user = userRes.rows[0];
    if (!user || user.status === 'locked') {
      return res.status(400).json({ error: 'Không thể gửi mã xác thực cho tài khoản này.' });
    }
    if (purpose === 'register' && user.verified) {
      return res.status(400).json({ error: 'Tài khoản này đã được xác thực rồi.' });
    }
    if (purpose === 'reset_password' && !user.verified) {
      return res.status(400).json({ error: 'Tài khoản chưa được xác thực Gmail.' });
    }

    const otpCountRes = await query(
      `SELECT COUNT(*)::int AS cnt, MAX(created_at) AS last_sent
       FROM otp_verifications
       WHERE email = $1 AND purpose = $2 AND created_at > NOW() - ($3 * INTERVAL '1 minute')`,
      [user.email, purpose, config.otp.windowMinutes]
    );
    const stats = otpCountRes.rows[0];
    if (stats.cnt >= config.otp.maxSendPerWindow) {
      return res.status(429).json({
        error: `Bạn đã gửi lại mã quá ${config.otp.maxSendPerWindow} lần trong ${config.otp.windowMinutes} phút. Vui lòng thử lại sau.`
      });
    }
    if (stats.last_sent) {
      const elapsedSec = Math.floor((Date.now() - new Date(stats.last_sent).getTime()) / 1000);
      if (elapsedSec < config.otp.resendCooldownSeconds) {
        const wait = config.otp.resendCooldownSeconds - elapsedSec;
        return res.status(429).json({ error: `Vui lòng đợi ${wait} giây trước khi gửi lại mã.` });
      }
    }

    const otpCode = generateOtp();
    const otpHash = await bcrypt.hash(otpCode, 8);
    const expiresAt = new Date(Date.now() + config.otp.expiryMinutes * 60 * 1000);

    await withTransaction(async (client) => {
      await client.query(
        `UPDATE otp_verifications SET invalidated_at = NOW()
         WHERE email = $1 AND purpose = $2 AND used_at IS NULL AND invalidated_at IS NULL`,
        [user.email, purpose]
      );
      const otpId = 'otp-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex');
      await client.query(
        `INSERT INTO otp_verifications (id, email, purpose, otp_hash, expires_at, max_attempts, ip_address)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [otpId, user.email, purpose, otpHash, expiresAt.toISOString(), config.otp.maxAttempts, ip]
      );
    });

    const isReset = purpose === 'reset_password';
    const mailResult = await sendEmail({
      to: user.email,
      subject: isReset
        ? `[VéViệt] Mã khôi phục mật khẩu: ${otpCode}`
        : `[VéViệt] Mã xác thực Gmail mới: ${otpCode}`,
      text: `Mã OTP của bạn là: ${otpCode} (hiệu lực ${config.otp.expiryMinutes} phút).`,
      html: isReset
        ? buildPasswordResetEmailHtml({ fullName: user.full_name, code: otpCode, expiryMinutes: config.otp.expiryMinutes })
        : buildVerificationEmailHtml({ fullName: user.full_name, code: otpCode, expiryMinutes: config.otp.expiryMinutes }),
      code: otpCode
    });

    res.json({
      message: `Đã gửi lại mã xác thực mới tới ${user.email}.`,
      expiresAt: expiresAt.toISOString(),
      otpExpiresInSeconds: config.otp.expiryMinutes * 60,
      resendCooldownSeconds: config.otp.resendCooldownSeconds,
      mailMode: mailResult.mode
    });
  } catch (err) {
    console.error('[Resend Error]', err);
    res.status(500).json({ error: 'Không thể gửi lại mã xác thực.' });
  }
});

// Đăng nhập (chống brute-force & bắt buộc đã xác thực Gmail)
router.post('/login', async (req, res) => {
  try {
    const ip = getClientIp(req);
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    const captchaId = req.body.captchaId;
    const captchaAnswer = req.body.captchaAnswer;

    if (!email || !password) {
      return res.status(400).json({ error: 'Vui lòng nhập đầy đủ email và mật khẩu.' });
    }

    const ipFailKey = `login:ip:${ip}`;
    const ipFails = antiSpam.count(ipFailKey, config.security.loginWindowMinutes);
    if (ipFails >= config.security.loginMaxFailsPerIp) {
      if (!captchaId || !captchaAnswer || !antiSpam.verifyCaptcha(captchaId, captchaAnswer)) {
        const challenge = antiSpam.createCaptcha();
        return res.status(428).json({
          error: 'Phát hiện nhiều lần đăng nhập thất bại. Vui lòng nhập CAPTCHA để tiếp tục.',
          requiresCaptcha: true,
          captcha: challenge
        });
      }
    }

    const userRes = await query('SELECT * FROM users WHERE email = $1 LIMIT 1', [email]);
    const user = userRes.rows[0];
    if (!user) {
      antiSpam.hit(ipFailKey, config.security.loginWindowMinutes);
      return res.status(401).json({ error: 'Email hoặc mật khẩu không đúng.' });
    }

    if (user.status === 'locked') {
      return res.status(403).json({ error: 'Tài khoản của bạn đã bị khóa bởi quản trị viên.' });
    }

    if (user.locked_until && new Date(user.locked_until).getTime() > Date.now()) {
      const waitMin = Math.ceil((new Date(user.locked_until).getTime() - Date.now()) / 60000);
      return res.status(429).json({
        error: `Tài khoản tạm bị khóa do đăng nhập sai nhiều lần. Vui lòng thử lại sau ${waitMin} phút.`
      });
    }

    const valid = await bcrypt.compare(password, user.password_hash);
    if (!valid) {
      antiSpam.hit(ipFailKey, config.security.loginWindowMinutes);
      const nextFails = (user.failed_login_attempts || 0) + 1;
      const shouldTempLock = nextFails >= config.security.loginMaxFailsPerAccount;
      const lockedUntil = shouldTempLock
        ? new Date(Date.now() + config.security.accountLockMinutes * 60 * 1000).toISOString()
        : null;

      await query(
        `UPDATE users SET failed_login_attempts = $1, locked_until = $2, updated_at = NOW() WHERE id = $3`,
        [shouldTempLock ? 0 : nextFails, lockedUntil, user.id]
      );

      await recordAuditLog({
        userId: user.id,
        actorEmail: user.email,
        action: shouldTempLock ? 'LOGIN_TEMP_LOCKED' : 'LOGIN_FAILED',
        req,
        severity: shouldTempLock ? 'security' : 'warn',
        metadata: { nextFails }
      });

      return res.status(401).json({ error: 'Email hoặc mật khẩu không đúng.' });
    }

    if (!user.verified) {
      return res.status(403).json({
        error: 'Tài khoản chưa xác thực Gmail. Vui lòng nhập mã xác thực đã gửi về email.',
        requiresVerification: true,
        email: user.email
      });
    }

    await query(
      'UPDATE users SET failed_login_attempts = 0, locked_until = NULL, updated_at = NOW() WHERE id = $1',
      [user.id]
    );

    await recordAuditLog({
      userId: user.id,
      actorEmail: user.email,
      action: 'LOGIN_SUCCESS',
      req
    });

    const token = signToken(user);
    res.json({
      token,
      user: {
        id: user.id,
        fullName: user.full_name,
        email: user.email,
        role: user.role
      }
    });
  } catch (err) {
    console.error('[Login Error]', err);
    res.status(500).json({ error: 'Có lỗi xảy ra khi đăng nhập.' });
  }
});

// Quên mật khẩu: Gửi OTP khôi phục tới Gmail
router.post('/forgot-password', async (req, res) => {
  try {
    const ip = getClientIp(req);
    const gmailCheck = parseAndValidateGmail(req.body.email);
    if (!gmailCheck.valid) {
      return res.status(400).json({ error: gmailCheck.reason });
    }
    const { email, canonicalEmail } = gmailCheck;

    const userRes = await query(
      'SELECT id, full_name, email, verified, status FROM users WHERE email = $1 OR canonical_email = $2 LIMIT 1',
      [email, canonicalEmail]
    );
    const user = userRes.rows[0];

    // Trả thông báo trung tính nếu không tồn tại hoặc chưa verified để tránh lộ email
    if (!user || !user.verified || user.status === 'locked') {
      return res.json({
        message: 'Nếu Gmail này đã được đăng ký và xác thực, mã khôi phục đã được gửi.'
      });
    }

    const otpCountRes = await query(
      `SELECT COUNT(*)::int AS cnt, MAX(created_at) AS last_sent
       FROM otp_verifications
       WHERE email = $1 AND purpose = 'reset_password' AND created_at > NOW() - ($2 * INTERVAL '1 minute')`,
      [user.email, config.otp.windowMinutes]
    );
    const stats = otpCountRes.rows[0];
    if (stats.cnt >= config.otp.maxSendPerWindow) {
      return res.status(429).json({ error: 'Bạn đã yêu cầu khôi phục mật khẩu quá nhiều lần. Vui lòng thử lại sau.' });
    }
    if (stats.last_sent) {
      const elapsedSec = Math.floor((Date.now() - new Date(stats.last_sent).getTime()) / 1000);
      if (elapsedSec < config.otp.resendCooldownSeconds) {
        const wait = config.otp.resendCooldownSeconds - elapsedSec;
        return res.status(429).json({ error: `Vui lòng đợi ${wait} giây trước khi gửi lại.` });
      }
    }

    const otpCode = generateOtp();
    const otpHash = await bcrypt.hash(otpCode, 8);
    const expiresAt = new Date(Date.now() + config.otp.expiryMinutes * 60 * 1000);

    await withTransaction(async (client) => {
      await client.query(
        `UPDATE otp_verifications SET invalidated_at = NOW()
         WHERE email = $1 AND purpose = 'reset_password' AND used_at IS NULL AND invalidated_at IS NULL`,
        [user.email]
      );
      const otpId = 'otp-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex');
      await client.query(
        `INSERT INTO otp_verifications (id, email, purpose, otp_hash, expires_at, max_attempts, ip_address)
         VALUES ($1, $2, 'reset_password', $3, $4, $5, $6)`,
        [otpId, user.email, otpHash, expiresAt.toISOString(), config.otp.maxAttempts, ip]
      );
    });

    await sendEmail({
      to: user.email,
      subject: `[VéViệt] Mã khôi phục mật khẩu: ${otpCode}`,
      text: `Mã OTP đặt lại mật khẩu của bạn là: ${otpCode} (hiệu lực ${config.otp.expiryMinutes} phút).`,
      html: buildPasswordResetEmailHtml({
        fullName: user.full_name,
        code: otpCode,
        expiryMinutes: config.otp.expiryMinutes
      }),
      code: otpCode
    });

    await recordAuditLog({
      userId: user.id,
      actorEmail: user.email,
      action: 'PASSWORD_RESET_OTP_SENT',
      req
    });

    res.json({
      message: 'Nếu Gmail này đã được đăng ký và xác thực, mã khôi phục đã được gửi.',
      expiresAt: expiresAt.toISOString(),
      otpExpiresInSeconds: config.otp.expiryMinutes * 60
    });
  } catch (err) {
    console.error('[Forgot Password Error]', err);
    res.status(500).json({ error: 'Không thể xử lý yêu cầu khôi phục mật khẩu.' });
  }
});

// Đặt lại mật khẩu với OTP
router.post('/reset-password', async (req, res) => {
  try {
    const gmailCheck = parseAndValidateGmail(req.body.email);
    const code = String(req.body.code || '').trim();
    const newPassword = String(req.body.newPassword || '');

    if (!gmailCheck.valid || !/^\d{6}$/.test(code)) {
      return res.status(400).json({ error: 'Vui lòng nhập Gmail hợp lệ và mã OTP 6 chữ số.' });
    }
    if (newPassword.length < 6 || newPassword.length > 128) {
      return res.status(400).json({ error: 'Mật khẩu mới phải từ 6 đến 128 ký tự.' });
    }

    const userRes = await query(
      'SELECT id, email, status FROM users WHERE email = $1 OR canonical_email = $2 LIMIT 1',
      [gmailCheck.email, gmailCheck.canonicalEmail]
    );
    const user = userRes.rows[0];
    if (!user || user.status === 'locked') {
      return res.status(400).json({ error: 'Mã xác thực không hợp lệ hoặc đã hết hạn.' });
    }

    const otpRes = await query(
      `SELECT * FROM otp_verifications
       WHERE email = $1 AND purpose = 'reset_password' AND used_at IS NULL AND invalidated_at IS NULL
       ORDER BY created_at DESC LIMIT 1`,
      [user.email]
    );
    const otpRow = otpRes.rows[0];
    if (!otpRow || new Date(otpRow.expires_at).getTime() < Date.now() || otpRow.attempts >= otpRow.max_attempts) {
      return res.status(400).json({ error: 'Mã khôi phục không hợp lệ hoặc đã hết hạn.' });
    }

    const isMatch = await bcrypt.compare(code, otpRow.otp_hash);
    if (!isMatch) {
      const nextAttempts = otpRow.attempts + 1;
      await query(
        `UPDATE otp_verifications SET attempts = $1, invalidated_at = CASE WHEN $2 THEN NOW() ELSE NULL END WHERE id = $3`,
        [nextAttempts, nextAttempts >= otpRow.max_attempts, otpRow.id]
      );
      return res.status(400).json({ error: 'Mã OTP không chính xác.' });
    }

    const passwordHash = await bcrypt.hash(newPassword, config.security.bcryptRounds);
    await withTransaction(async (client) => {
      await client.query('UPDATE otp_verifications SET used_at = NOW() WHERE id = $1', [otpRow.id]);
      await client.query(
        'UPDATE users SET password_hash = $1, failed_login_attempts = 0, locked_until = NULL, updated_at = NOW() WHERE id = $2',
        [passwordHash, user.id]
      );
    });

    await recordAuditLog({
      userId: user.id,
      actorEmail: user.email,
      action: 'PASSWORD_RESET_COMPLETED',
      req,
      severity: 'info'
    });

    res.json({ message: 'Đặt lại mật khẩu thành công. Bạn có thể đăng nhập bằng mật khẩu mới.' });
  } catch (err) {
    console.error('[Reset Password Error]', err);
    res.status(500).json({ error: 'Không thể đặt lại mật khẩu.' });
  }
});

// Hồ sơ người dùng
router.get('/me', requireAuth, (req, res) => {
  res.json({ user: req.user });
});

router.patch('/me', requireAuth, async (req, res) => {
  try {
    const fullName = String(req.body.fullName || '').trim();
    if (!fullName || fullName.length < 2 || fullName.length > 80) {
      return res.status(400).json({ error: 'Họ tên phải từ 2 đến 80 ký tự.' });
    }
    await query('UPDATE users SET full_name = $1, updated_at = NOW() WHERE id = $2', [
      fullName,
      req.user.id
    ]);
    res.json({
      message: 'Đã cập nhật hồ sơ.',
      user: { ...req.user, fullName }
    });
  } catch (err) {
    console.error('[Update Profile Error]', err);
    res.status(500).json({ error: 'Không thể cập nhật hồ sơ.' });
  }
});

module.exports = router;
