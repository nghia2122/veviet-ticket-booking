const isProd = process.env.NODE_ENV === 'production';

function intEnv(name, fallback) {
  const val = process.env[name];
  if (val === undefined || val === '') return fallback;
  const parsed = Number(val);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function resolveJwtSecret() {
  const secret = process.env.JWT_SECRET;
  if (isProd && (!secret || secret.length < 32 || secret.includes('dev_secret'))) {
    throw new Error(
      'SECURITY ERROR: JWT_SECRET must be set to a strong (>=32 chars) secret in production.'
    );
  }
  return secret || 'veviet_local_dev_only_secret_change_me_32chars';
}

function resolveQrSecret() {
  const secret = process.env.QR_SIGNING_SECRET || process.env.JWT_SECRET;
  if (isProd && (!secret || secret.length < 32)) {
    throw new Error('SECURITY ERROR: QR_SIGNING_SECRET or strong JWT_SECRET is required in production.');
  }
  return secret || 'veviet_local_qr_signing_secret_dev_only_32c';
}

const config = {
  env: process.env.NODE_ENV || 'development',
  isProd,
  port: intEnv('PORT', 3000),
  databaseUrl:
    process.env.DATABASE_URL ||
    'postgresql://veviet:veviet_local_pass@localhost:5432/veviet',
  pgSsl: process.env.PGSSL === 'true' || (isProd && process.env.PGSSL !== 'false'),

  jwtSecret: resolveJwtSecret(),
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '7d',
  qrSigningSecret: resolveQrSecret(),

  // Admin accounts bootstrapped by email (comma-separated)
  adminEmails: String(process.env.ADMIN_EMAILS || 'yahoohed@gmail.com')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),

  // OTP policy (strictly 5 minutes, 6 digits, hashed, limited attempts)
  otp: {
    expiryMinutes: intEnv('OTP_EXPIRY_MINUTES', 5),
    maxAttempts: intEnv('OTP_MAX_ATTEMPTS', 5),
    resendCooldownSeconds: intEnv('OTP_RESEND_COOLDOWN_SECONDS', 45),
    windowMinutes: intEnv('OTP_WINDOW_MINUTES', 15),
    maxSendPerWindow: intEnv('OTP_MAX_SEND_PER_WINDOW', 4)
  },

  // Multi-layer anti-spam & brute force limits (configurable via env)
  security: {
    maxJsonBodySize: process.env.MAX_JSON_BODY_SIZE || '100kb',
    bcryptRounds: intEnv('BCRYPT_ROUNDS', 10),
    ipRegisterWindowMinutes: intEnv('IP_REGISTER_WINDOW_MINUTES', 15),
    ipRegisterMax: intEnv('IP_REGISTER_MAX', 12),
    ipEmailPairMax: intEnv('IP_EMAIL_PAIR_MAX', 5),
    captchaTriggerThreshold: intEnv('CAPTCHA_TRIGGER_THRESHOLD', 2),
    captchaTtlMinutes: intEnv('CAPTCHA_TTL_MINUTES', 10),
    loginWindowMinutes: intEnv('LOGIN_WINDOW_MINUTES', 15),
    loginMaxFailsPerAccount: intEnv('LOGIN_MAX_FAILS_PER_ACCOUNT', 5),
    loginMaxFailsPerIp: intEnv('LOGIN_MAX_FAILS_PER_IP', 20),
    accountLockMinutes: intEnv('ACCOUNT_LOCK_MINUTES', 15),
    allowDevInbox: !isProd && process.env.ENABLE_DEV_INBOX !== 'false'
  },

  // Booking rules
  booking: {
    maxTicketsPerOrder: intEnv('MAX_TICKETS_PER_ORDER', 10),
    maxActiveTicketsPerUserEvent: intEnv('MAX_ACTIVE_TICKETS_PER_USER_EVENT', 10),
    duplicateOrderCooldownSeconds: intEnv('DUPLICATE_ORDER_COOLDOWN_SECONDS', 15)
  }
};

module.exports = config;
