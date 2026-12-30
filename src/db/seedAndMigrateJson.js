const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { withTransaction, query } = require('./pool');
const config = require('../config');
const { normalizeGmailForMigration, signQrToken } = require('../security');

const DEFAULT_EVENTS = [
  {
    id: 'evt-symphony-2026',
    title: 'Đêm Nhạc Giao Hưởng & Acoustic: Chạm',
    category: 'Âm nhạc',
    date: '2026-05-16',
    time: '19:30 - 22:00',
    venue: 'Nhà Hát Thành Phố, Quận 1, TP.HCM',
    image: '/images/concert.jpg',
    description:
      'Hòa mình vào không gian âm nhạc thính phòng kết hợp acoustic mộc mạc với dàn nhạc dây 24 nghệ sĩ và các khách mời đặc biệt.',
    tiers: [
      { id: 'tier-early', name: 'Vé Sớm (Early Bird)', price: 450000, total: 60, remaining: 18, perks: 'Khu vực khán đài B, nước uống chào mừng' },
      { id: 'tier-std', name: 'Vé Tiêu Chuẩn', price: 750000, total: 120, remaining: 74, perks: 'Khu vực trung tâm tầng trệt, chương trình lưu niệm' },
      { id: 'tier-vip', name: 'Vé VIP Hạng Nhất', price: 1450000, total: 40, remaining: 12, perks: 'Hàng ghế đầu sát sân khấu, lối vào riêng & lounge' }
    ]
  },
  {
    id: 'evt-tech-summit-2026',
    title: 'Diễn Đàn Công Nghệ & Thiết Kế Sản Phẩm 2026',
    category: 'Hội thảo',
    date: '2026-06-06',
    time: '08:30 - 17:00',
    venue: 'Trung Tâm Hội Nghị GEM Center, TP.HCM',
    image: '/images/summit.jpg',
    description:
      'Quy tụ 15 diễn giả đầu ngành về AI ứng dụng, kiến trúc hệ thống và thiết kế trải nghiệm người dùng thế hệ mới.',
    tiers: [
      { id: 'tier-std', name: 'Vé Tham Dự Cá Nhân', price: 590000, total: 200, remaining: 112, perks: 'Toàn bộ phiên thảo luận, teabreak & tài liệu số' },
      { id: 'tier-pro', name: 'Vé Workshop Chuyên Sâu', price: 1190000, total: 80, remaining: 29, perks: 'Bao gồm ăn trưa networking & 2 phiên thực hành cùng chuyên gia' }
    ]
  },
  {
    id: 'evt-light-art-2026',
    title: 'Triển Lãm Nghệ Thuật Ánh Sáng: Không Gian Tĩnh',
    category: 'Triển lãm',
    date: '2026-06-20',
    time: '10:00 - 20:00',
    venue: 'Bảo Tàng Nghệ Thuật Đương Đại, Thủ Đức',
    image: '/images/exhibition.jpg',
    description:
      'Trải nghiệm 12 tác phẩm điêu khắc ánh sáng tương tác và kiến trúc gỗ đương đại trong không gian mở yên tĩnh.',
    tiers: [
      { id: 'tier-day', name: 'Vé Tham Quan Theo Khung Giờ', price: 280000, total: 150, remaining: 95, perks: 'Tham quan tự do trong 2 giờ, hướng dẫn âm thanh (Audio Guide)' },
      { id: 'tier-curator', name: 'Vé Trải Nghiệm Cùng Giám Tuyển', price: 650000, total: 30, remaining: 9, perks: 'Tour riêng cùng giám tuyển lúc 17:00 & sách ảnh triển lãm' }
    ]
  }
];

async function migrateJsonDataIfNeeded() {
  const jsonPath = path.join(__dirname, '..', '..', 'data', 'db.json');
  const existingEvents = await query('SELECT COUNT(*)::int AS cnt FROM events');
  const hasEventsInPg = existingEvents.rows[0].cnt > 0;

  if (fs.existsSync(jsonPath)) {
    const raw = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));

    await withTransaction(async (client) => {
      // 1. Migrate users (giữ nguyên toàn bộ user hiện có)
      for (const u of raw.users || []) {
        const email = String(u.email || '').trim().toLowerCase();
        if (!email) continue;
        const canonicalEmail = normalizeGmailForMigration(email);
        const role = config.adminEmails.includes(email) ? 'ADMIN' : 'USER';
        await client.query(
          `INSERT INTO users (id, full_name, email, canonical_email, password_hash, role, status, verified, verified_at, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, 'active', $7, $8, $9)
           ON CONFLICT (email) DO NOTHING`,
          [
            u.id,
            u.fullName || 'Người dùng',
            email,
            canonicalEmail,
            u.passwordHash,
            role,
            Boolean(u.verified),
            u.verifiedAt || null,
            u.createdAt || new Date().toISOString()
          ]
        );
      }

      // 2. Migrate events & ticket_types
      const eventsSource = (raw.events && raw.events.length > 0) ? raw.events : DEFAULT_EVENTS;
      for (const evt of eventsSource) {
        await client.query(
          `INSERT INTO events (id, title, category, event_date, event_time, venue, image_url, description, status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'published')
           ON CONFLICT (id) DO NOTHING`,
          [evt.id, evt.title, evt.category, evt.date, evt.time, evt.venue, evt.image, evt.description]
        );

        let sortIdx = 0;
        for (const t of evt.tiers || []) {
          const globalTierId = t.id.startsWith(evt.id) ? t.id : `${evt.id}__${t.id}`;
          await client.query(
            `INSERT INTO ticket_types (id, event_id, name, price, total_quantity, remaining_quantity, perks, sort_order)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
             ON CONFLICT (id) DO NOTHING`,
            [globalTierId, evt.id, t.name, t.price, t.total, t.remaining, t.perks || '', sortIdx++]
          );
        }
      }

      // 3. Migrate bookings & create individual QR tickets
      for (const b of raw.bookings || []) {
        const globalTierId = b.tierId.startsWith(b.eventId) ? b.tierId : `${b.eventId}__${b.tierId}`;
        const bookingStatus = b.status === 'cancelled' ? 'cancelled' : 'confirmed';
        await client.query(
          `INSERT INTO bookings (id, booking_code, user_id, event_id, ticket_type_id, attendee_name, phone, note, quantity, unit_price, total_price, status, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
           ON CONFLICT (id) DO NOTHING`,
          [
            b.id,
            b.ticketCode || ('BK-' + crypto.randomBytes(3).toString('hex').toUpperCase()),
            b.userId,
            b.eventId,
            globalTierId,
            b.attendeeName,
            b.phone || '',
            b.note || '',
            b.quantity || 1,
            b.unitPrice || 0,
            b.totalPrice || 0,
            bookingStatus,
            b.createdAt || new Date().toISOString()
          ]
        );

        const qty = Number(b.quantity || 1);
        for (let i = 1; i <= qty; i++) {
          const ticketId = `tkt-${b.id}-${i}`;
          const ticketCode = qty === 1 && b.ticketCode ? b.ticketCode : `${b.ticketCode || 'VE'}-${i}`;
          const qrToken = signQrToken({ ticketCode, eventId: b.eventId });
          await client.query(
            `INSERT INTO tickets (id, ticket_code, booking_id, event_id, ticket_type_id, user_id, attendee_name, qr_token, status, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
             ON CONFLICT (id) DO NOTHING`,
            [
              ticketId,
              ticketCode,
              b.id,
              b.eventId,
              globalTierId,
              b.userId,
              b.attendeeName,
              qrToken,
              bookingStatus === 'cancelled' ? 'cancelled' : 'valid',
              b.createdAt || new Date().toISOString()
            ]
          );
        }
      }
    });
  } else if (!hasEventsInPg) {
    await withTransaction(async (client) => {
      for (const evt of DEFAULT_EVENTS) {
        await client.query(
          `INSERT INTO events (id, title, category, event_date, event_time, venue, image_url, description, status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'published')
           ON CONFLICT (id) DO NOTHING`,
          [evt.id, evt.title, evt.category, evt.date, evt.time, evt.venue, evt.image, evt.description]
        );
        let sortIdx = 0;
        for (const t of evt.tiers) {
          const globalTierId = `${evt.id}__${t.id}`;
          await client.query(
            `INSERT INTO ticket_types (id, event_id, name, price, total_quantity, remaining_quantity, perks, sort_order)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
             ON CONFLICT (id) DO NOTHING`,
            [globalTierId, evt.id, t.name, t.price, t.total, t.remaining, t.perks || '', sortIdx++]
          );
        }
      }
    });
  }

  // Ensure configured ADMIN_EMAILS always have ADMIN role if registered
  if (config.adminEmails.length > 0) {
    await query(
      `UPDATE users SET role = 'ADMIN' WHERE email = ANY($1::text[]) AND role <> 'ADMIN'`,
      [config.adminEmails]
    );
  }
}

module.exports = { migrateJsonDataIfNeeded };
