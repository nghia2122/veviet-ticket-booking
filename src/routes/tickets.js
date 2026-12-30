const express = require('express');
const crypto = require('crypto');
const QRCode = require('qrcode');
const { query, withTransaction } = require('../db/pool');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { verifyQrToken, recordAuditLog } = require('../security');

const router = express.Router();

// Lấy thông tin 1 vé điện tử để xem hoặc in
router.get('/:id', requireAuth, async (req, res) => {
  try {
    const tRes = await query(
      `SELECT t.*, e.title AS event_title, e.event_date, e.event_time, e.venue,
              tt.name AS tier_name, tt.price, b.booking_code, b.phone
       FROM tickets t
       JOIN events e ON e.id = t.event_id
       JOIN ticket_types tt ON tt.id = t.ticket_type_id
       JOIN bookings b ON b.id = t.booking_id
       WHERE t.id = $1`,
      [req.params.id]
    );
    const t = tRes.rows[0];
    if (!t) {
      return res.status(404).json({ error: 'Không tìm thấy vé.' });
    }
    if (t.user_id !== req.user.id && req.user.role !== 'ADMIN') {
      return res.status(403).json({ error: 'Bạn không có quyền xem vé này.' });
    }
    const qrDataUrl = await QRCode.toDataURL(t.qr_token, { width: 280, margin: 1 });
    res.json({
      ticket: {
        id: t.id,
        ticketCode: t.ticket_code,
        bookingCode: t.booking_code,
        eventId: t.event_id,
        eventTitle: t.event_title,
        eventDate: t.event_date,
        eventTime: t.event_time,
        venue: t.venue,
        tierName: t.tier_name,
        price: t.price,
        attendeeName: t.attendee_name,
        status: t.status,
        checkedInAt: t.checked_in_at,
        qrDataUrl
      }
    });
  } catch (err) {
    console.error('[Get Ticket Error]', err);
    res.status(500).json({ error: 'Không thể tải thông tin vé.' });
  }
});

// Quét / Xác thực QR Code và Check-in 1 lần duy nhất (Chỉ ADMIN)
router.post('/verify-qr', requireAuth, requireAdmin, async (req, res) => {
  try {
    const rawCode = String(req.body.qrToken || req.body.code || '').trim();
    const notes = String(req.body.notes || '').trim().slice(0, 200);
    if (!rawCode) {
      return res.status(400).json({ error: 'Vui lòng cung cấp mã QR hoặc mã vé.' });
    }

    let lookupBy = 'ticket_code';
    let lookupVal = rawCode.toUpperCase();

    if (rawCode.startsWith('VV1.')) {
      const check = verifyQrToken(rawCode);
      if (!check.valid) {
        await recordAuditLog({
          userId: req.user.id,
          actorEmail: req.user.email,
          action: 'QR_INVALID_SIGNATURE',
          req,
          severity: 'security',
          metadata: { rawCode: rawCode.slice(0, 40) }
        });
        return res.status(400).json({ error: check.reason });
      }
      lookupBy = 'qr_token';
      lookupVal = rawCode;
    }

    const checkinResult = await withTransaction(async (client) => {
      const sql =
        lookupBy === 'qr_token'
          ? `SELECT t.*, e.title AS event_title, e.event_date, e.event_time, tt.name AS tier_name
             FROM tickets t
             JOIN events e ON e.id = t.event_id
             JOIN ticket_types tt ON tt.id = t.ticket_type_id
             WHERE t.qr_token = $1
             FOR UPDATE OF t`
          : `SELECT t.*, e.title AS event_title, e.event_date, e.event_time, tt.name AS tier_name
             FROM tickets t
             JOIN events e ON e.id = t.event_id
             JOIN ticket_types tt ON tt.id = t.ticket_type_id
             WHERE t.ticket_code = $1
             FOR UPDATE OF t`;

      const tRes = await client.query(sql, [lookupVal]);
      const ticket = tRes.rows[0];
      if (!ticket) {
        const err = new Error('Không tìm thấy vé khớp với mã QR này.');
        err.statusCode = 404;
        throw err;
      }
      if (ticket.status === 'cancelled') {
        const err = new Error(`Vé ${ticket.ticket_code} đã bị hủy, không có giá trị check-in.`);
        err.statusCode = 409;
        throw err;
      }
      if (ticket.status === 'used') {
        const timeStr = ticket.checked_in_at
          ? new Date(ticket.checked_in_at).toLocaleString('vi-VN')
          : 'trước đó';
        const err = new Error(
          `CẢNH BÁO: Vé ${ticket.ticket_code} (${ticket.attendee_name}) ĐÃ ĐƯỢC CHECK-IN lúc ${timeStr}!`
        );
        err.statusCode = 409;
        err.alreadyUsed = true;
        throw err;
      }

      const nowIso = new Date().toISOString();
      await client.query(
        `UPDATE tickets SET status = 'used', checked_in_at = $1 WHERE id = $2`,
        [nowIso, ticket.id]
      );

      const checkinId = 'chk-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex');
      await client.query(
        `INSERT INTO checkins (id, ticket_id, event_id, staff_user_id, checked_in_at, notes)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [checkinId, ticket.id, ticket.event_id, req.user.id, nowIso, notes]
      );

      return {
        checkinId,
        ticketCode: ticket.ticket_code,
        attendeeName: ticket.attendee_name,
        eventTitle: ticket.event_title,
        eventDate: ticket.event_date,
        tierName: ticket.tier_name,
        checkedInAt: nowIso,
        staffEmail: req.user.email
      };
    });

    await recordAuditLog({
      userId: req.user.id,
      actorEmail: req.user.email,
      action: 'TICKET_CHECKED_IN',
      targetType: 'ticket',
      targetId: checkinResult.ticketCode,
      req
    });

    res.json({
      message: `Check-in thành công vé ${checkinResult.ticketCode}!`,
      checkin: checkinResult
    });
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({
        error: err.message,
        alreadyUsed: Boolean(err.alreadyUsed)
      });
    }
    console.error('[Verify QR Error]', err);
    res.status(500).json({ error: 'Có lỗi xảy ra khi kiểm tra mã QR.' });
  }
});

module.exports = router;
