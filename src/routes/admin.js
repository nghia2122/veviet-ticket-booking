const express = require('express');
const crypto = require('crypto');
const { query, withTransaction } = require('../db/pool');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { recordAuditLog } = require('../security');
const { sendEmail, buildEventUpdateEmailHtml, buildCancellationEmailHtml } = require('../mailer');

const router = express.Router();
router.use(requireAuth, requireAdmin);

// 1. Thống kê tổng quan & theo sự kiện/thời gian
router.get('/stats', async (req, res) => {
  try {
    const [usersAgg, eventsAgg, bookingsAgg, tiersAgg, ticketsAgg, eventBreakdown, dailyStats] =
      await Promise.all([
        query(`
          SELECT
            COUNT(*)::int AS total_users,
            COUNT(*) FILTER (WHERE verified = TRUE)::int AS verified_users,
            COUNT(*) FILTER (WHERE status = 'locked')::int AS locked_users
          FROM users
        `),
        query(`SELECT COUNT(*)::int AS total_events FROM events`),
        query(`
          SELECT
            COALESCE(SUM(quantity) FILTER (WHERE status = 'confirmed'), 0)::int AS total_booked_tickets,
            COALESCE(SUM(quantity) FILTER (WHERE status = 'cancelled'), 0)::int AS total_cancelled_tickets,
            COUNT(*) FILTER (WHERE status = 'confirmed')::int AS confirmed_orders,
            COUNT(*) FILTER (WHERE status = 'cancelled')::int AS cancelled_orders
          FROM bookings
        `),
        query(`SELECT COALESCE(SUM(remaining_quantity), 0)::int AS total_remaining_tickets FROM ticket_types`),
        query(`SELECT COUNT(*) FILTER (WHERE status = 'used')::int AS total_checkins FROM tickets`),
        query(`
          SELECT
            e.id, e.title, e.event_date, e.status,
            COALESCE(SUM(tt.total_quantity), 0)::int AS total_capacity,
            COALESCE(SUM(tt.remaining_quantity), 0)::int AS remaining_tickets,
            COALESCE((SELECT SUM(b.quantity) FROM bookings b WHERE b.event_id = e.id AND b.status = 'confirmed'), 0)::int AS booked_tickets,
            COALESCE((SELECT SUM(b.quantity) FROM bookings b WHERE b.event_id = e.id AND b.status = 'cancelled'), 0)::int AS cancelled_tickets,
            COALESCE((SELECT COUNT(*) FROM tickets t WHERE t.event_id = e.id AND t.status = 'used'), 0)::int AS checked_in_tickets
          FROM events e
          LEFT JOIN ticket_types tt ON tt.event_id = e.id
          GROUP BY e.id
          ORDER BY e.event_date ASC
        `),
        query(`
          SELECT
            TO_CHAR(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
            COALESCE(SUM(quantity) FILTER (WHERE status = 'confirmed'), 0)::int AS booked,
            COALESCE(SUM(quantity) FILTER (WHERE status = 'cancelled'), 0)::int AS cancelled
          FROM bookings
          WHERE created_at > NOW() - INTERVAL '14 days'
          GROUP BY day
          ORDER BY day ASC
        `)
      ]);

    res.json({
      overview: {
        ...usersAgg.rows[0],
        ...eventsAgg.rows[0],
        ...bookingsAgg.rows[0],
        ...tiersAgg.rows[0],
        ...ticketsAgg.rows[0]
      },
      eventBreakdown: eventBreakdown.rows,
      dailyStats: dailyStats.rows
    });
  } catch (err) {
    console.error('[Admin Stats Error]', err);
    res.status(500).json({ error: 'Không thể tải thống kê.' });
  }
});

// 2. Quản lý người dùng
router.get('/users', async (req, res) => {
  try {
    const q = String(req.query.q || '').trim().toLowerCase();
    const sql = q
      ? `SELECT u.id, u.full_name, u.email, u.role, u.status, u.verified, u.created_at, u.verified_at,
                (SELECT COUNT(*)::int FROM bookings b WHERE b.user_id = u.id) AS booking_count
         FROM users u
         WHERE LOWER(u.email) LIKE $1 OR LOWER(u.full_name) LIKE $1
         ORDER BY u.created_at DESC LIMIT 100`
      : `SELECT u.id, u.full_name, u.email, u.role, u.status, u.verified, u.created_at, u.verified_at,
                (SELECT COUNT(*)::int FROM bookings b WHERE b.user_id = u.id) AS booking_count
         FROM users u
         ORDER BY u.created_at DESC LIMIT 100`;

    const result = await query(sql, q ? [`%${q}%`] : []);
    res.json({ users: result.rows });
  } catch (err) {
    console.error('[Admin Users Error]', err);
    res.status(500).json({ error: 'Không thể tải danh sách người dùng.' });
  }
});

router.get('/users/:id/activity', async (req, res) => {
  try {
    const [userRes, logsRes, bookingsRes] = await Promise.all([
      query(
        `SELECT id, full_name, email, role, status, verified, created_at, verified_at, failed_login_attempts, locked_until
         FROM users WHERE id = $1`,
        [req.params.id]
      ),
      query(
        `SELECT id, action, target_type, target_id, ip_address, severity, metadata, created_at
         FROM audit_logs WHERE user_id = $1 OR actor_email = (SELECT email FROM users WHERE id = $1)
         ORDER BY created_at DESC LIMIT 30`,
        [req.params.id]
      ),
      query(
        `SELECT b.id, b.booking_code, b.quantity, b.total_price, b.status, b.created_at, b.cancelled_at, e.title AS event_title
         FROM bookings b JOIN events e ON e.id = b.event_id
         WHERE b.user_id = $1 ORDER BY b.created_at DESC LIMIT 20`,
        [req.params.id]
      )
    ]);

    if (!userRes.rows[0]) {
      return res.status(404).json({ error: 'Không tìm thấy người dùng.' });
    }
    res.json({
      user: userRes.rows[0],
      logs: logsRes.rows,
      bookings: bookingsRes.rows
    });
  } catch (err) {
    console.error('[Admin User Activity Error]', err);
    res.status(500).json({ error: 'Không thể tải lịch sử người dùng.' });
  }
});

router.patch('/users/:id/status', async (req, res) => {
  try {
    const status = req.body.status === 'locked' ? 'locked' : 'active';
    if (req.params.id === req.user.id && status === 'locked') {
      return res.status(400).json({ error: 'Bạn không thể tự khóa tài khoản quản trị của chính mình.' });
    }
    const upd = await query(
      `UPDATE users SET status = $1, updated_at = NOW() WHERE id = $2 RETURNING id, email, status`,
      [status, req.params.id]
    );
    if (!upd.rows[0]) {
      return res.status(404).json({ error: 'Không tìm thấy người dùng.' });
    }
    await recordAuditLog({
      userId: req.user.id,
      actorEmail: req.user.email,
      action: status === 'locked' ? 'ADMIN_LOCKED_USER' : 'ADMIN_UNLOCKED_USER',
      targetType: 'user',
      targetId: req.params.id,
      req,
      severity: 'security'
    });
    res.json({ message: status === 'locked' ? 'Đã khóa tài khoản.' : 'Đã mở khóa tài khoản.', user: upd.rows[0] });
  } catch (err) {
    console.error('[Admin User Status Error]', err);
    res.status(500).json({ error: 'Không thể cập nhật trạng thái tài khoản.' });
  }
});

// 3. Quản lý sự kiện & hạng vé
router.get('/events', async (req, res) => {
  try {
    const eventsRes = await query(`SELECT * FROM events ORDER BY event_date ASC, created_at DESC`);
    const tiersRes = await query(`SELECT * FROM ticket_types ORDER BY sort_order ASC, price ASC`);
    const tiersByEvt = new Map();
    for (const t of tiersRes.rows) {
      if (!tiersByEvt.has(t.event_id)) tiersByEvt.set(t.event_id, []);
      tiersByEvt.get(t.event_id).push({
        id: t.id,
        name: t.name,
        price: t.price,
        total: t.total_quantity,
        remaining: t.remaining_quantity,
        sold: t.total_quantity - t.remaining_quantity,
        perks: t.perks
      });
    }
    const events = eventsRes.rows.map((e) => ({
      id: e.id,
      title: e.title,
      category: e.category,
      date: e.event_date,
      time: e.event_time,
      venue: e.venue,
      image: e.image_url,
      description: e.description,
      status: e.status,
      tiers: tiersByEvt.get(e.id) || []
    }));
    res.json({ events });
  } catch (err) {
    console.error('[Admin Events Error]', err);
    res.status(500).json({ error: 'Không thể tải danh sách sự kiện.' });
  }
});

router.post('/events', async (req, res) => {
  try {
    const title = String(req.body.title || '').trim();
    const category = String(req.body.category || 'Âm nhạc').trim();
    const date = String(req.body.date || '').trim();
    const time = String(req.body.time || '').trim();
    const venue = String(req.body.venue || '').trim();
    const image = String(req.body.image || '/images/concert.jpg').trim();
    const description = String(req.body.description || '').trim();
    const status = ['published', 'draft', 'hidden'].includes(req.body.status) ? req.body.status : 'published';
    const tiers = Array.isArray(req.body.tiers) ? req.body.tiers : [];

    if (!title || !date || !time || !venue) {
      return res.status(400).json({ error: 'Vui lòng nhập đầy đủ tên sự kiện, ngày, giờ và địa điểm.' });
    }

    const eventId = 'evt-' + Date.now() + '-' + crypto.randomBytes(2).toString('hex');

    await withTransaction(async (client) => {
      await client.query(
        `INSERT INTO events (id, title, category, event_date, event_time, venue, image_url, description, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [eventId, title, category, date, time, venue, image, description, status]
      );

      const defaultTiers =
        tiers.length > 0
          ? tiers
          : [{ name: 'Vé Tiêu Chuẩn', price: 300000, total: 100, perks: 'Vé tham dự sự kiện' }];

      let idx = 0;
      for (const t of defaultTiers) {
        const tName = String(t.name || 'Vé Tiêu Chuẩn').trim();
        const tPrice = Math.max(0, Number(t.price || 0));
        const tTotal = Math.max(1, Number(t.total || 50));
        const tId = `${eventId}__tier-${idx + 1}-${crypto.randomBytes(2).toString('hex')}`;
        await client.query(
          `INSERT INTO ticket_types (id, event_id, name, price, total_quantity, remaining_quantity, perks, sort_order)
           VALUES ($1, $2, $3, $4, $5, $5, $6, $7)`,
          [tId, eventId, tName, tPrice, tTotal, String(t.perks || ''), idx++]
        );
      }
    });

    await recordAuditLog({
      userId: req.user.id,
      actorEmail: req.user.email,
      action: 'ADMIN_CREATED_EVENT',
      targetType: 'event',
      targetId: eventId,
      req
    });

    res.status(201).json({ message: 'Tạo sự kiện thành công.', eventId });
  } catch (err) {
    console.error('[Admin Create Event Error]', err);
    res.status(500).json({ error: 'Không thể tạo sự kiện.' });
  }
});

router.patch('/events/:id', async (req, res) => {
  try {
    const existingRes = await query(`SELECT * FROM events WHERE id = $1`, [req.params.id]);
    const evt = existingRes.rows[0];
    if (!evt) {
      return res.status(404).json({ error: 'Không tìm thấy sự kiện.' });
    }

    const title = req.body.title !== undefined ? String(req.body.title).trim() : evt.title;
    const category = req.body.category !== undefined ? String(req.body.category).trim() : evt.category;
    const date = req.body.date !== undefined ? String(req.body.date).trim() : evt.event_date;
    const time = req.body.time !== undefined ? String(req.body.time).trim() : evt.event_time;
    const venue = req.body.venue !== undefined ? String(req.body.venue).trim() : evt.venue;
    const image = req.body.image !== undefined ? String(req.body.image).trim() : evt.image_url;
    const description = req.body.description !== undefined ? String(req.body.description).trim() : evt.description;
    const status = ['published', 'draft', 'hidden', 'cancelled'].includes(req.body.status)
      ? req.body.status
      : evt.status;

    await query(
      `UPDATE events SET title=$1, category=$2, event_date=$3, event_time=$4, venue=$5, image_url=$6, description=$7, status=$8, updated_at=NOW()
       WHERE id=$9`,
      [title, category, date, time, venue, image, description, status, evt.id]
    );

    if (req.body.notifyAttendees && req.body.changeSummary) {
      const attendeesRes = await query(
        `SELECT DISTINCT u.email, u.full_name
         FROM bookings b JOIN users u ON u.id = b.user_id
         WHERE b.event_id = $1 AND b.status = 'confirmed'`,
        [evt.id]
      );
      for (const a of attendeesRes.rows) {
        await sendEmail({
          to: a.email,
          subject: `[VéViệt] Cập nhật sự kiện: ${title}`,
          text: `Sự kiện ${title} có thay đổi: ${req.body.changeSummary}`,
          html: buildEventUpdateEmailHtml({
            fullName: a.full_name,
            event: { title, eventDate: date, eventTime: time, venue },
            changeSummary: String(req.body.changeSummary)
          })
        });
      }
    }

    await recordAuditLog({
      userId: req.user.id,
      actorEmail: req.user.email,
      action: 'ADMIN_UPDATED_EVENT',
      targetType: 'event',
      targetId: evt.id,
      req
    });

    res.json({ message: 'Đã cập nhật sự kiện.' });
  } catch (err) {
    console.error('[Admin Update Event Error]', err);
    res.status(500).json({ error: 'Không thể cập nhật sự kiện.' });
  }
});

// Quy tắc an toàn: chỉ xóa cứng nếu chưa có booking nào; nếu đã có booking thì chuyển sang hidden
router.delete('/events/:id', async (req, res) => {
  try {
    const bCountRes = await query(`SELECT COUNT(*)::int AS cnt FROM bookings WHERE event_id = $1`, [req.params.id]);
    if (bCountRes.rows[0].cnt > 0) {
      await query(`UPDATE events SET status = 'hidden', updated_at = NOW() WHERE id = $1`, [req.params.id]);
      return res.json({
        message: 'Sự kiện đã có dữ liệu đặt vé nên đã được chuyển sang trạng thái Ẩn (hidden) để bảo toàn lịch sử.',
        action: 'hidden'
      });
    }
    const del = await query(`DELETE FROM events WHERE id = $1 RETURNING id`, [req.params.id]);
    if (!del.rows[0]) {
      return res.status(404).json({ error: 'Không tìm thấy sự kiện.' });
    }
    res.json({ message: 'Đã xóa sự kiện.', action: 'deleted' });
  } catch (err) {
    console.error('[Admin Delete Event Error]', err);
    res.status(500).json({ error: 'Không thể xóa sự kiện.' });
  }
});

router.post('/events/:id/tiers', async (req, res) => {
  try {
    const name = String(req.body.name || '').trim();
    const price = Math.max(0, Number(req.body.price || 0));
    const total = Math.max(1, Number(req.body.total || 1));
    const perks = String(req.body.perks || '').trim();
    if (!name) return res.status(400).json({ error: 'Vui lòng nhập tên hạng vé.' });

    const tierId = `${req.params.id}__tier-${Date.now().toString(36)}`;
    await query(
      `INSERT INTO ticket_types (id, event_id, name, price, total_quantity, remaining_quantity, perks)
       VALUES ($1, $2, $3, $4, $5, $5, $6)`,
      [tierId, req.params.id, name, price, total, perks]
    );
    res.status(201).json({ message: 'Đã thêm hạng vé.', tierId });
  } catch (err) {
    console.error('[Admin Create Tier Error]', err);
    res.status(500).json({ error: 'Không thể thêm hạng vé.' });
  }
});

router.patch('/tiers/:tierId', async (req, res) => {
  try {
    await withTransaction(async (client) => {
      const tRes = await client.query(`SELECT * FROM ticket_types WHERE id = $1 FOR UPDATE`, [req.params.tierId]);
      const tier = tRes.rows[0];
      if (!tier) {
        const err = new Error('Không tìm thấy hạng vé.');
        err.statusCode = 404;
        throw err;
      }
      const sold = tier.total_quantity - tier.remaining_quantity;
      const newTotal = req.body.total !== undefined ? Number(req.body.total) : tier.total_quantity;
      if (!Number.isInteger(newTotal) || newTotal < sold) {
        const err = new Error(`Tổng số lượng mới (${newTotal}) không thể nhỏ hơn số vé đã bán (${sold}).`);
        err.statusCode = 400;
        throw err;
      }
      const newRemaining = newTotal - sold;
      const newName = req.body.name !== undefined ? String(req.body.name).trim() : tier.name;
      const newPrice = req.body.price !== undefined ? Math.max(0, Number(req.body.price)) : tier.price;
      const newPerks = req.body.perks !== undefined ? String(req.body.perks).trim() : tier.perks;

      await client.query(
        `UPDATE ticket_types SET name=$1, price=$2, total_quantity=$3, remaining_quantity=$4, perks=$5, updated_at=NOW() WHERE id=$6`,
        [newName, newPrice, newTotal, newRemaining, newPerks, tier.id]
      );
    });
    res.json({ message: 'Đã cập nhật hạng vé.' });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    console.error('[Admin Update Tier Error]', err);
    res.status(500).json({ error: 'Không thể cập nhật hạng vé.' });
  }
});

// 4. Quản lý booking & hủy vé
router.get('/bookings', async (req, res) => {
  try {
    const status = req.query.status;
    const eventId = req.query.eventId;
    const conditions = [];
    const params = [];
    if (status && ['confirmed', 'cancelled'].includes(status)) {
      params.push(status);
      conditions.push(`b.status = $${params.length}`);
    }
    if (eventId) {
      params.push(eventId);
      conditions.push(`b.event_id = $${params.length}`);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const result = await query(
      `SELECT b.*, u.email AS user_email, e.title AS event_title, tt.name AS tier_name
       FROM bookings b
       JOIN users u ON u.id = b.user_id
       JOIN events e ON e.id = b.event_id
       JOIN ticket_types tt ON tt.id = b.ticket_type_id
       ${where}
       ORDER BY b.created_at DESC LIMIT 150`,
      params
    );
    res.json({ bookings: result.rows });
  } catch (err) {
    console.error('[Admin Bookings Error]', err);
    res.status(500).json({ error: 'Không thể tải danh sách booking.' });
  }
});

router.post('/bookings/:id/cancel', async (req, res) => {
  try {
    const reason = String(req.body?.reason || 'Hủy bởi quản trị viên').trim();
    const cancelled = await withTransaction(async (client) => {
      const bRes = await client.query(
        `SELECT b.*, u.email AS user_email, e.title AS event_title, tt.name AS tier_name
         FROM bookings b
         JOIN users u ON u.id = b.user_id
         JOIN events e ON e.id = b.event_id
         JOIN ticket_types tt ON tt.id = b.ticket_type_id
         WHERE b.id = $1 FOR UPDATE OF b`,
        [req.params.id]
      );
      const b = bRes.rows[0];
      if (!b) {
        const err = new Error('Không tìm thấy booking.');
        err.statusCode = 404;
        throw err;
      }
      if (b.status === 'cancelled') {
        const err = new Error('Booking đã được hủy trước đó.');
        err.statusCode = 400;
        throw err;
      }
      await client.query(
        `UPDATE bookings SET status = 'cancelled', cancelled_at = NOW(), cancel_reason = $1 WHERE id = $2`,
        [reason, b.id]
      );
      await client.query(`UPDATE tickets SET status = 'cancelled' WHERE booking_id = $1`, [b.id]);
      await client.query(
        `UPDATE ticket_types SET remaining_quantity = LEAST(total_quantity, remaining_quantity + $1) WHERE id = $2`,
        [b.quantity, b.ticket_type_id]
      );
      return b;
    });

    await sendEmail({
      to: cancelled.user_email,
      subject: `[VéViệt] Đơn vé ${cancelled.booking_code} đã được hủy`,
      text: `Đơn vé ${cancelled.booking_code} đã được hủy bởi ban tổ chức.`,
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

    res.json({ message: 'Đã hủy booking và hoàn vé về kho.' });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    console.error('[Admin Cancel Booking Error]', err);
    res.status(500).json({ error: 'Không thể hủy booking.' });
  }
});

// 5. Quản lý check-in
router.get('/checkins', async (req, res) => {
  try {
    const eventId = req.query.eventId || null;
    const params = eventId ? [eventId] : [];
    const where = eventId ? `WHERE t.event_id = $1 AND t.status <> 'cancelled'` : `WHERE t.status <> 'cancelled'`;

    const ticketsRes = await query(
      `SELECT t.id, t.ticket_code, t.attendee_name, t.status, t.checked_in_at, t.qr_token,
              e.title AS event_title, tt.name AS tier_name, u.email AS user_email,
              s.email AS staff_email
       FROM tickets t
       JOIN events e ON e.id = t.event_id
       JOIN ticket_types tt ON tt.id = t.ticket_type_id
       JOIN users u ON u.id = t.user_id
       LEFT JOIN checkins c ON c.ticket_id = t.id
       LEFT JOIN users s ON s.id = c.staff_user_id
       ${where}
       ORDER BY t.checked_in_at DESC NULLS LAST, t.created_at DESC
       LIMIT 200`,
      params
    );

    const used = ticketsRes.rows.filter((t) => t.status === 'used');
    const valid = ticketsRes.rows.filter((t) => t.status === 'valid');

    res.json({
      summary: {
        totalActive: ticketsRes.rows.length,
        checkedIn: used.length,
        unused: valid.length
      },
      tickets: ticketsRes.rows
    });
  } catch (err) {
    console.error('[Admin Checkins Error]', err);
    res.status(500).json({ error: 'Không thể tải danh sách check-in.' });
  }
});

// 6. Nhật ký bảo mật & hoạt động
router.get('/audit-logs', async (req, res) => {
  try {
    const result = await query(
      `SELECT id, actor_email, action, target_type, target_id, ip_address, severity, metadata, created_at
       FROM audit_logs
       ORDER BY created_at DESC LIMIT 100`
    );
    res.json({ logs: result.rows });
  } catch (err) {
    console.error('[Admin Audit Logs Error]', err);
    res.status(500).json({ error: 'Không thể tải nhật ký hệ thống.' });
  }
});

module.exports = router;
