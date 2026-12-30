const express = require('express');
const crypto = require('crypto');
const QRCode = require('qrcode');
const config = require('../config');
const { query, withTransaction } = require('../db/pool');
const { requireAuth } = require('../middleware/auth');
const { signQrToken, recordAuditLog } = require('../security');
const {
  sendEmail,
  buildTicketEmailHtml,
  buildCancellationEmailHtml
} = require('../mailer');

const router = express.Router();

// Đặt vé (atomic transaction với row-level lock FOR UPDATE chống race condition)
router.post('/', requireAuth, async (req, res) => {
  try {
    const eventId = String(req.body.eventId || '').trim();
    const tierId = String(req.body.tierId || '').trim();
    const qty = Number(req.body.quantity);
    const attendeeName = String(req.body.attendeeName || req.user.fullName).trim();
    const phone = String(req.body.phone || '').trim();
    const note = String(req.body.note || '').trim().slice(0, 300);

    if (!eventId || !tierId || !Number.isInteger(qty) || qty < 1 || qty > config.booking.maxTicketsPerOrder) {
      return res.status(400).json({
        error: `Số lượng vé mỗi lần đặt phải từ 1 đến ${config.booking.maxTicketsPerOrder} vé.`
      });
    }
    if (!attendeeName || attendeeName.length < 2 || attendeeName.length > 80) {
      return res.status(400).json({ error: 'Vui lòng nhập họ tên người tham dự hợp lệ.' });
    }
    if (!/^[0-9+\s()-]{8,20}$/.test(phone)) {
      return res.status(400).json({ error: 'Vui lòng nhập số điện thoại liên hệ hợp lệ (8–20 ký tự số).' });
    }

    const result = await withTransaction(async (client) => {
      // Khóa dòng hạng vé để chống 2 request đặt vượt tồn kho cùng lúc
      const tierRes = await client.query(
        `SELECT tt.*, e.title AS event_title, e.event_date, e.event_time, e.venue, e.status AS event_status
         FROM ticket_types tt
         JOIN events e ON e.id = tt.event_id
         WHERE tt.id = $1 AND tt.event_id = $2
         FOR UPDATE OF tt`,
        [tierId, eventId]
      );
      const tier = tierRes.rows[0];
      if (!tier) {
        const err = new Error('Không tìm thấy sự kiện hoặc hạng vé.');
        err.statusCode = 404;
        throw err;
      }
      if (tier.event_status !== 'published') {
        const err = new Error('Sự kiện hiện không mở đăng ký vé.');
        err.statusCode = 400;
        throw err;
      }

      // Kiểm tra tồn kho thực tế
      if (tier.remaining_quantity < qty) {
        const err = new Error(`Hạng vé "${tier.name}" chỉ còn ${tier.remaining_quantity} vé.`);
        err.statusCode = 409;
        throw err;
      }

      // Chống đặt trùng lặp bất thường (cooldown giữa 2 đơn liên tiếp cùng sự kiện)
      const recentRes = await client.query(
        `SELECT created_at FROM bookings
         WHERE user_id = $1 AND event_id = $2 AND status = 'confirmed'
           AND created_at > NOW() - ($3 * INTERVAL '1 second')
         LIMIT 1`,
        [req.user.id, eventId, config.booking.duplicateOrderCooldownSeconds]
      );
      if (recentRes.rows.length > 0) {
        const err = new Error(
          `Bạn vừa đặt vé cho sự kiện này. Vui lòng đợi ${config.booking.duplicateOrderCooldownSeconds} giây trước khi tạo đơn tiếp theo.`
        );
        err.statusCode = 429;
        throw err;
      }

      // Giới hạn tổng số vé đang giữ trên mỗi sự kiện / tài khoản
      const activeSumRes = await client.query(
        `SELECT COALESCE(SUM(quantity), 0)::int AS total_active
         FROM bookings
         WHERE user_id = $1 AND event_id = $2 AND status = 'confirmed'`,
        [req.user.id, eventId]
      );
      const activeCount = activeSumRes.rows[0].total_active;
      if (activeCount + qty > config.booking.maxActiveTicketsPerUserEvent) {
        const err = new Error(
          `Mỗi tài khoản chỉ được giữ tối đa ${config.booking.maxActiveTicketsPerUserEvent} vé cho mỗi sự kiện (hiện bạn đã giữ ${activeCount} vé).`
        );
        err.statusCode = 400;
        throw err;
      }

      // Trừ tồn kho an toàn
      await client.query(
        `UPDATE ticket_types SET remaining_quantity = remaining_quantity - $1, updated_at = NOW() WHERE id = $2`,
        [qty, tier.id]
      );

      const bookingId = 'bk-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex');
      const bookingCode = 'BK-' + crypto.randomBytes(3).toString('hex').toUpperCase();
      const totalPrice = tier.price * qty;

      await client.query(
        `INSERT INTO bookings (id, booking_code, user_id, event_id, ticket_type_id, attendee_name, phone, note, quantity, unit_price, total_price, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'confirmed')`,
        [bookingId, bookingCode, req.user.id, eventId, tier.id, attendeeName, phone, note, qty, tier.price, totalPrice]
      );

      // Tạo từng vé điện tử riêng lẻ kèm QR token ký số
      const createdTickets = [];
      for (let i = 1; i <= qty; i++) {
        const ticketId = 'tkt-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex');
        const ticketCode = 'VE-' + crypto.randomBytes(4).toString('hex').toUpperCase();
        const qrToken = signQrToken({ ticketCode, eventId });
        await client.query(
          `INSERT INTO tickets (id, ticket_code, booking_id, event_id, ticket_type_id, user_id, attendee_name, qr_token, status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'valid')`,
          [ticketId, ticketCode, bookingId, eventId, tier.id, req.user.id, attendeeName, qrToken]
        );
        createdTickets.push({
          id: ticketId,
          ticketCode,
          qrToken,
          status: 'valid',
          attendeeName
        });
      }

      return {
        booking: {
          id: bookingId,
          bookingCode,
          eventId,
          eventTitle: tier.event_title,
          eventDate: tier.event_date,
          eventTime: tier.event_time,
          eventVenue: tier.venue,
          tierId: tier.id,
          tierName: tier.name,
          attendeeName,
          phone,
          note,
          quantity: qty,
          unitPrice: tier.price,
          totalPrice,
          status: 'confirmed',
          createdAt: new Date().toISOString()
        },
        tickets: createdTickets
      };
    });

    // Sinh QR DataURL cho response
    for (const t of result.tickets) {
      t.qrDataUrl = await QRCode.toDataURL(t.qrToken, { width: 240, margin: 1 });
    }

    await recordAuditLog({
      userId: req.user.id,
      actorEmail: req.user.email,
      action: 'BOOKING_CREATED',
      targetType: 'booking',
      targetId: result.booking.id,
      req,
      metadata: { eventId, quantity: qty, bookingCode: result.booking.bookingCode }
    });

    await sendEmail({
      to: req.user.email,
      subject: `[VéViệt] Xác nhận đơn vé ${result.booking.bookingCode} - ${result.booking.eventTitle}`,
      text: `Bạn đã đăng ký thành công ${qty} vé (${result.booking.tierName}) cho sự kiện ${result.booking.eventTitle}. Mã đơn: ${result.booking.bookingCode}.`,
      html: buildTicketEmailHtml({
        fullName: attendeeName,
        booking: result.booking,
        event: {
          title: result.booking.eventTitle,
          eventDate: result.booking.eventDate,
          eventTime: result.booking.eventTime,
          venue: result.booking.eventVenue
        },
        tickets: result.tickets
      })
    });

    res.status(201).json({
      message: 'Đăng ký vé thành công! Vé điện tử QR đã được gửi về Gmail của bạn.',
      booking: { ...result.booking, tickets: result.tickets }
    });
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    console.error('[Booking Create Error]', err);
    res.status(500).json({ error: 'Có lỗi xảy ra khi đăng ký vé.' });
  }
});

// Lịch sử đặt vé của người dùng (bao gồm cả confirmed và cancelled + QR tickets)
router.get('/my', requireAuth, async (req, res) => {
  try {
    const bookingsRes = await query(
      `SELECT b.*, e.title AS event_title, e.event_date, e.event_time, e.venue AS event_venue,
              tt.name AS tier_name
       FROM bookings b
       JOIN events e ON e.id = b.event_id
       JOIN ticket_types tt ON tt.id = b.ticket_type_id
       WHERE b.user_id = $1
       ORDER BY b.created_at DESC`,
      [req.user.id]
    );

    const bookingIds = bookingsRes.rows.map((b) => b.id);
    const ticketsByBooking = new Map();

    if (bookingIds.length > 0) {
      const ticketsRes = await query(
        `SELECT * FROM tickets WHERE booking_id = ANY($1::text[]) ORDER BY created_at ASC`,
        [bookingIds]
      );
      for (const t of ticketsRes.rows) {
        if (!ticketsByBooking.has(t.booking_id)) ticketsByBooking.set(t.booking_id, []);
        const qrDataUrl = await QRCode.toDataURL(t.qr_token, { width: 220, margin: 1 });
        ticketsByBooking.get(t.booking_id).push({
          id: t.id,
          ticketCode: t.ticket_code,
          attendeeName: t.attendee_name,
          status: t.status,
          checkedInAt: t.checked_in_at,
          qrToken: t.qr_token,
          qrDataUrl
        });
      }
    }

    const bookings = bookingsRes.rows.map((b) => ({
      id: b.id,
      bookingCode: b.booking_code,
      ticketCode: b.booking_code,
      eventId: b.event_id,
      eventTitle: b.event_title,
      eventDate: b.event_date,
      eventTime: b.event_time,
      eventVenue: b.event_venue,
      tierId: b.ticket_type_id,
      tierName: b.tier_name,
      attendeeName: b.attendee_name,
      phone: b.phone,
      note: b.note,
      quantity: b.quantity,
      unitPrice: b.unit_price,
      totalPrice: b.total_price,
      status: b.status,
      cancelledAt: b.cancelled_at,
      cancelReason: b.cancel_reason,
      createdAt: b.created_at,
      tickets: ticketsByBooking.get(b.id) || []
    }));

    res.json({ bookings });
  } catch (err) {
    console.error('[My Bookings Error]', err);
    res.status(500).json({ error: 'Không thể tải danh sách vé của bạn.' });
  }
});

async function handleCancelBooking(req, res) {
  try {
    const bookingId = req.params.id;
    const reason = String(req.body?.reason || 'Người dùng chủ động hủy vé').trim().slice(0, 200);

    const cancelled = await withTransaction(async (client) => {
      const bRes = await client.query(
        `SELECT b.*, e.title AS event_title, e.event_date, e.event_time, e.venue AS event_venue, tt.name AS tier_name
         FROM bookings b
         JOIN events e ON e.id = b.event_id
         JOIN ticket_types tt ON tt.id = b.ticket_type_id
         WHERE b.id = $1 AND b.user_id = $2
         FOR UPDATE OF b`,
        [bookingId, req.user.id]
      );
      const booking = bRes.rows[0];
      if (!booking) {
        const err = new Error('Không tìm thấy đơn vé cần hủy.');
        err.statusCode = 404;
        throw err;
      }
      if (booking.status === 'cancelled') {
        const err = new Error('Đơn vé này đã được hủy trước đó.');
        err.statusCode = 400;
        throw err;
      }

      // Không cho hủy nếu có vé đã check-in
      const usedRes = await client.query(
        `SELECT COUNT(*)::int AS used_cnt FROM tickets WHERE booking_id = $1 AND status = 'used'`,
        [bookingId]
      );
      if (usedRes.rows[0].used_cnt > 0) {
        const err = new Error('Không thể hủy đơn vì đã có vé được check-in tại sự kiện.');
        err.statusCode = 400;
        throw err;
      }

      // Soft-cancel: giữ nguyên lịch sử booking & lưu cancelled_at
      await client.query(
        `UPDATE bookings SET status = 'cancelled', cancelled_at = NOW(), cancel_reason = $1 WHERE id = $2`,
        [reason, bookingId]
      );
      await client.query(
        `UPDATE tickets SET status = 'cancelled' WHERE booking_id = $1`,
        [bookingId]
      );
      await client.query(
        `UPDATE ticket_types
         SET remaining_quantity = LEAST(total_quantity, remaining_quantity + $1), updated_at = NOW()
         WHERE id = $2`,
        [booking.quantity, booking.ticket_type_id]
      );

      return booking;
    });

    await recordAuditLog({
      userId: req.user.id,
      actorEmail: req.user.email,
      action: 'BOOKING_CANCELLED',
      targetType: 'booking',
      targetId: bookingId,
      req,
      metadata: { reason }
    });

    await sendEmail({
      to: req.user.email,
      subject: `[VéViệt] Xác nhận hủy đơn vé ${cancelled.booking_code}`,
      text: `Đơn vé ${cancelled.booking_code} cho sự kiện ${cancelled.event_title} đã được hủy.`,
      html: buildCancellationEmailHtml({
        fullName: cancelled.attendee_name,
        booking: {
          bookingCode: cancelled.booking_code,
          tierName: cancelled.tier_name,
          quantity: cancelled.quantity
        },
        event: { title: cancelled.event_title }
      })
    });

    res.json({ message: 'Đã hủy vé thành công và hoàn lại số lượng ghế.' });
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    console.error('[Cancel Booking Error]', err);
    res.status(500).json({ error: 'Không thể hủy vé.' });
  }
}

router.post('/:id/cancel', requireAuth, handleCancelBooking);
router.delete('/:id', requireAuth, handleCancelBooking);

module.exports = router;
