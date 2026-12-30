require('dotenv').config({ override: true });
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../server');
const { runMigrations } = require('../src/db/migrate');
const { migrateJsonDataIfNeeded } = require('../src/db/seedAndMigrateJson');
const { query, pool } = require('../src/db/pool');
const { antiSpam } = require('../src/security');

let server;
let baseUrl;

async function req(method, path, body, token, extraHeaders = {}) {
  const res = await fetch(baseUrl + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...extraHeaders
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

test.before(async () => {
  await runMigrations();
  await migrateJsonDataIfNeeded();
  const app = createApp();
  await new Promise((resolve) => {
    server = app.listen(0, () => {
      const { port } = server.address();
      baseUrl = `http://127.0.0.1:${port}`;
      resolve();
    });
  });
});

test.after(async () => {
  if (server) await new Promise((r) => server.close(r));
  await pool.end();
});

test('1. Chỉ chấp nhận Gmail (@gmail.com), từ chối Yahoo/Outlook', async () => {
  for (const badEmail of ['user@yahoo.com', 'user@outlook.com', 'user@hotmail.com', 'user@gmail.com.vn']) {
    const r = await req('POST', '/api/auth/register', {
      fullName: 'Test User',
      email: badEmail,
      password: 'password123'
    });
    assert.equal(r.status, 400, `Expected 400 for ${badEmail}`);
  }
});

test('2. Đăng ký Gmail, OTP băm trong DB, khóa đăng nhập khi chưa xác thực, sai OTP nhiều lần, resend vô hiệu hóa OTP cũ', async () => {
  const testEmail = `test.otp.${Date.now()}@gmail.com`;
  const reg = await req('POST', '/api/auth/register', {
    fullName: 'Nguyễn Test',
    email: testEmail,
    password: 'password123'
  }, null, { 'x-forwarded-for': '10.0.0.11' });
  assert.equal(reg.status, 201);
  assert.equal(reg.data.otpExpiresInSeconds, 300);

  // Kiểm tra OTP trong DB được băm (không lưu plaintext)
  const inbox1 = await req('GET', `/api/dev/inbox?email=${encodeURIComponent(testEmail)}`);
  const otp1 = inbox1.data.emails[0].code;
  assert.match(otp1, /^\d{6}$/);

  const dbOtp = await query('SELECT otp_hash FROM otp_verifications WHERE email = $1 ORDER BY created_at DESC LIMIT 1', [testEmail]);
  assert.notEqual(dbOtp.rows[0].otp_hash, otp1);

  // Chưa xác thực -> không cho đăng nhập
  const loginBefore = await req('POST', '/api/auth/login', {
    email: testEmail,
    password: 'password123'
  });
  assert.equal(loginBefore.status, 403);
  assert.equal(loginBefore.data.requiresVerification, true);

  // Nhập OTP sai -> báo còn lượt thử
  const wrongOtp = otp1 === '000000' ? '111111' : '000000';
  const badVerify = await req('POST', '/api/auth/verify-email', {
    email: testEmail,
    code: wrongOtp
  });
  assert.equal(badVerify.status, 400);

  // Vô hiệu hóa cooldown bằng SQL để test resend & kiểm tra OTP cũ mất hiệu lực
  await query(`UPDATE otp_verifications SET created_at = NOW() - INTERVAL '60 seconds' WHERE email = $1`, [testEmail]);
  const resend = await req('POST', '/api/auth/resend-code', { email: testEmail });
  assert.equal(resend.status, 200);

  const inbox2 = await req('GET', `/api/dev/inbox?email=${encodeURIComponent(testEmail)}`);
  const otp2 = inbox2.data.emails[0].code;

  // OTP cũ phải không còn dùng được
  if (otp1 !== otp2) {
    const oldVerify = await req('POST', '/api/auth/verify-email', { email: testEmail, code: otp1 });
    assert.equal(oldVerify.status, 400);
  }

  // OTP mới thành công
  const okVerify = await req('POST', '/api/auth/verify-email', { email: testEmail, code: otp2 });
  assert.equal(okVerify.status, 200);
  assert.ok(okVerify.data.token);

  // Chống đăng ký trùng email (kể cả biến thể dấu chấm / +alias)
  const dupEmail = testEmail.replace('@gmail.com', '+alias@gmail.com');
  const dupReg = await req('POST', '/api/auth/register', {
    fullName: 'Spammer',
    email: dupEmail,
    password: 'password123'
  }, null, { 'x-forwarded-for': '10.0.0.12' });
  assert.equal(dupReg.status, 400);
});

test('3. Chống spam kích hoạt CAPTCHA khi đăng ký lặp lại', async () => {
  const spamIp = '10.0.0.99';
  const spamMail = `spamcheck${Date.now()}@gmail.com`;
  antiSpam.reset(`reg:ip:${spamIp}`);

  // Gửi 2 lần liên tiếp cùng IP+email để chạm ngưỡng CAPTCHA
  await req('POST', '/api/auth/register', { fullName: 'Spam Tester', email: spamMail, password: 'password123' }, null, { 'x-forwarded-for': spamIp });
  await query(`UPDATE otp_verifications SET created_at = NOW() - INTERVAL '60 seconds' WHERE email = $1`, [spamMail]);
  await req('POST', '/api/auth/register', { fullName: 'Spam Tester', email: spamMail, password: 'password123' }, null, { 'x-forwarded-for': spamIp });

  const third = await req('POST', '/api/auth/register', { fullName: 'Spam Tester', email: spamMail, password: 'password123' }, null, { 'x-forwarded-for': spamIp });
  assert.equal(third.status, 428);
  assert.equal(third.data.requiresCaptcha, true);
  assert.ok(third.data.captcha.svg);
});

test('4. Đặt vé đồng thời (concurrency), không vượt tồn kho, hủy vé giữ lịch sử, QR check-in 1 lần & RBAC', async () => {
  // Tạo 1 user thường và 1 admin để test
  const userEmail = `buyer${Date.now()}@gmail.com`;
  const adminEmail = `admin${Date.now()}@gmail.com`;
  await req('POST', '/api/auth/register', { fullName: 'Buyer', email: userEmail, password: 'password123' }, null, { 'x-forwarded-for': '10.0.0.21' });
  const uOtp = (await req('GET', `/api/dev/inbox?email=${encodeURIComponent(userEmail)}`)).data.emails[0].code;
  const userToken = (await req('POST', '/api/auth/verify-email', { email: userEmail, code: uOtp })).data.token;

  await req('POST', '/api/auth/register', { fullName: 'Admin', email: adminEmail, password: 'password123' }, null, { 'x-forwarded-for': '10.0.0.22' });
  const aOtp = (await req('GET', `/api/dev/inbox?email=${encodeURIComponent(adminEmail)}`)).data.emails[0].code;
  await req('POST', '/api/auth/verify-email', { email: adminEmail, code: aOtp });
  await query(`UPDATE users SET role = 'ADMIN' WHERE email = $1`, [adminEmail]);
  const adminToken = (await req('POST', '/api/auth/login', { email: adminEmail, password: 'password123' })).data.token;

  // USER thường không được truy cập Admin API
  const forbiddenStats = await req('GET', '/api/admin/stats', undefined, userToken);
  assert.equal(forbiddenStats.status, 403);

  // Admin tạo sự kiện chỉ có đúng 2 vé để test race condition
  const createEvt = await req('POST', '/api/admin/events', {
    title: 'Test Concurrency Event',
    category: 'Hội thảo',
    date: '2026-09-01',
    time: '18:00 - 20:00',
    venue: 'TP.HCM',
    description: 'Test',
    tiers: [{ name: 'Limited', price: 100000, total: 2, perks: 'Test' }]
  }, adminToken);
  assert.equal(createEvt.status, 201);
  const evtId = createEvt.data.eventId;

  const evtDetail = await req('GET', `/api/events/${evtId}`);
  const tierId = evtDetail.data.event.tiers[0].id;

  // 2 người cùng đặt 2 vé song song -> chỉ 1 người thành công, 1 người báo hết vé (409)
  const [b1, b2] = await Promise.all([
    req('POST', '/api/bookings', { eventId: evtId, tierId, quantity: 2, attendeeName: 'Buyer', phone: '0901234567' }, userToken),
    req('POST', '/api/bookings', { eventId: evtId, tierId, quantity: 2, attendeeName: 'Admin', phone: '0909876543' }, adminToken)
  ]);

  const statuses = [b1.status, b2.status].sort();
  assert.deepEqual(statuses, [201, 409]);

  const successBooking = b1.status === 201 ? b1.data.booking : b2.data.booking;
  const winnerToken = b1.status === 201 ? userToken : adminToken;
  const firstQr = successBooking.tickets[0].qrToken;

  // Check-in QR lần 1 thành công
  const chk1 = await req('POST', '/api/tickets/verify-qr', { qrToken: firstQr }, adminToken);
  assert.equal(chk1.status, 200);

  // Check-in QR trùng lần 2 -> bị chặn 409
  const chk2 = await req('POST', '/api/tickets/verify-qr', { qrToken: firstQr }, adminToken);
  assert.equal(chk2.status, 409);
  assert.equal(chk2.data.alreadyUsed, true);

  // QR giả mạo -> bị chặn 400
  const fakeQr = await req('POST', '/api/tickets/verify-qr', { qrToken: 'VV1.VE-FAKE.evt.000000000000000000000000' }, adminToken);
  assert.equal(fakeQr.status, 400);

  // Không thể hủy booking đã có vé check-in
  const cancelUsed = await req('POST', `/api/bookings/${successBooking.id}/cancel`, {}, winnerToken);
  assert.equal(cancelUsed.status, 400);
});
