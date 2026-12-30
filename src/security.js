const crypto = require('crypto');
const svgCaptcha = require('svg-captcha');
const config = require('./config');
const { query } = require('./db/pool');

// Gmail validation & canonicalization
function parseAndValidateGmail(rawEmail) {
  const email = String(rawEmail || '').trim().toLowerCase();
  const parts = email.split('@');
  if (parts.length !== 2) {
    return { valid: false, reason: 'Địa chỉ email không hợp lệ.' };
  }
  const [localPart, domain] = parts;
  if (domain !== 'gmail.com') {
    return { valid: false, reason: 'Hệ thống chỉ chấp nhận địa chỉ Gmail (@gmail.com).' };
  }
  if (!/^[a-z0-9.+_-]{1,64}$/.test(localPart) || localPart.startsWith('.') || localPart.endsWith('.') || localPart.includes('..')) {
    return { valid: false, reason: 'Tên tài khoản Gmail không hợp lệ.' };
  }
  // Gmail ignores dots and +aliases in local-part
  const baseLocal = localPart.split('+')[0].replace(/\./g, '');
  if (!baseLocal) {
    return { valid: false, reason: 'Tên tài khoản Gmail không hợp lệ.' };
  }
  return {
    valid: true,
    email,
    canonicalEmail: `${baseLocal}@gmail.com`
  };
}

function normalizeGmailForMigration(rawEmail) {
  const parsed = parseAndValidateGmail(rawEmail);
  if (parsed.valid) return parsed.canonicalEmail;
  return String(rawEmail || '').trim().toLowerCase();
}

// Signed QR token (no personal sensitive info in payload)
function signQrToken({ ticketCode, eventId }) {
  const payload = `${ticketCode}.${eventId}`;
  const sig = crypto
    .createHmac('sha256', config.qrSigningSecret)
    .update(payload)
    .digest('hex')
    .slice(0, 24);
  return `VV1.${payload}.${sig}`;
}

function verifyQrToken(qrToken) {
  const raw = String(qrToken || '').trim();
  const parts = raw.split('.');
  if (parts.length !== 4 || parts[0] !== 'VV1') {
    return { valid: false, reason: 'Định dạng mã QR không hợp lệ.' };
  }
  const [, ticketCode, eventId, providedSig] = parts;
  const expectedToken = signQrToken({ ticketCode, eventId });
  const expectedSig = expectedToken.split('.')[3];

  const a = Buffer.from(providedSig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { valid: false, reason: 'Chữ ký mã QR không hợp lệ hoặc đã bị chỉnh sửa.' };
  }
  return { valid: true, ticketCode, eventId };
}

// Sliding window rate limiter & CAPTCHA challenge store
class AntiSpamStore {
  constructor() {
    this.windows = new Map();
    this.captchas = new Map();
    this.lockedKeys = new Map();
  }

  _prune(arr, windowMs, now) {
    return arr.filter((ts) => now - ts < windowMs);
  }

  hit(key, windowMinutes) {
    const now = Date.now();
    const windowMs = windowMinutes * 60 * 1000;
    const arr = this._prune(this.windows.get(key) || [], windowMs, now);
    arr.push(now);
    this.windows.set(key, arr);
    return arr.length;
  }

  count(key, windowMinutes) {
    const now = Date.now();
    const windowMs = windowMinutes * 60 * 1000;
    const arr = this._prune(this.windows.get(key) || [], windowMs, now);
    this.windows.set(key, arr);
    return arr.length;
  }

  reset(key) {
    this.windows.delete(key);
    this.lockedKeys.delete(key);
  }

  lock(key, minutes) {
    this.lockedKeys.set(key, Date.now() + minutes * 60 * 1000);
  }

  getLockRemainingSeconds(key) {
    const until = this.lockedKeys.get(key);
    if (!until) return 0;
    const left = Math.ceil((until - Date.now()) / 1000);
    if (left <= 0) {
      this.lockedKeys.delete(key);
      return 0;
    }
    return left;
  }

  createCaptcha() {
    // Prune expired captchas
    const now = Date.now();
    for (const [id, item] of this.captchas.entries()) {
      if (item.expiresAt < now) this.captchas.delete(id);
    }

    const captcha = svgCaptcha.create({
      size: 5,
      noise: 2,
      color: true,
      background: '#f2efe9',
      ignoreChars: '0o1ilIO'
    });
    const id = 'cap-' + crypto.randomBytes(8).toString('hex');
    this.captchas.set(id, {
      answer: captcha.text.toLowerCase(),
      expiresAt: now + config.security.captchaTtlMinutes * 60 * 1000
    });
    return { captchaId: id, svg: captcha.data };
  }

  verifyCaptcha(captchaId, userInput) {
    if (!captchaId || !userInput) return false;
    const entry = this.captchas.get(captchaId);
    this.captchas.delete(captchaId); // Single-use
    if (!entry || entry.expiresAt < Date.now()) return false;
    return entry.answer === String(userInput).trim().toLowerCase();
  }
}

const antiSpam = new AntiSpamStore();

function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length > 0) {
    return fwd.split(',')[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

async function recordAuditLog({
  userId = null,
  actorEmail = null,
  action,
  targetType = null,
  targetId = null,
  req = null,
  severity = 'info',
  metadata = {}
}) {
  try {
    const id = 'aud-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex');
    const ip = req ? getClientIp(req) : null;
    const ua = req ? String(req.headers['user-agent'] || '').slice(0, 250) : null;
    await query(
      `INSERT INTO audit_logs (id, user_id, actor_email, action, target_type, target_id, ip_address, user_agent, severity, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)`,
      [id, userId, actorEmail, action, targetType, targetId, ip, ua, severity, JSON.stringify(metadata)]
    );
  } catch (err) {
    console.error('[AuditLog Error]', err.message);
  }
}

module.exports = {
  parseAndValidateGmail,
  normalizeGmailForMigration,
  signQrToken,
  verifyQrToken,
  antiSpam,
  getClientIp,
  recordAuditLog
};
