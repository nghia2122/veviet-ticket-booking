const express = require('express');
const { query } = require('../db/pool');

const router = express.Router();

function formatEventRows(eventsRows, tiersRows) {
  const tiersByEvent = new Map();
  for (const t of tiersRows) {
    if (!tiersByEvent.has(t.event_id)) tiersByEvent.set(t.event_id, []);
    tiersByEvent.get(t.event_id).push({
      id: t.id,
      name: t.name,
      price: t.price,
      total: t.total_quantity,
      remaining: t.remaining_quantity,
      perks: t.perks
    });
  }

  return eventsRows.map((e) => ({
    id: e.id,
    title: e.title,
    category: e.category,
    date: e.event_date,
    time: e.event_time,
    venue: e.venue,
    image: e.image_url,
    description: e.description,
    status: e.status,
    tiers: tiersByEvent.get(e.id) || []
  }));
}

router.get('/', async (req, res) => {
  try {
    const eventsRes = await query(
      `SELECT * FROM events WHERE status = 'published' ORDER BY event_date ASC, created_at ASC`
    );
    const eventIds = eventsRes.rows.map((e) => e.id);
    let tiersRows = [];
    if (eventIds.length > 0) {
      const tiersRes = await query(
        `SELECT * FROM ticket_types WHERE event_id = ANY($1::text[]) ORDER BY sort_order ASC, price ASC`,
        [eventIds]
      );
      tiersRows = tiersRes.rows;
    }
    res.json({ events: formatEventRows(eventsRes.rows, tiersRows) });
  } catch (err) {
    console.error('[Events List Error]', err);
    res.status(500).json({ error: 'Không thể tải danh sách sự kiện.' });
  }
});

router.get('/:id', async (req, res) => {
  try {
    const eventRes = await query(
      `SELECT * FROM events WHERE id = $1 AND status = 'published' LIMIT 1`,
      [req.params.id]
    );
    const event = eventRes.rows[0];
    if (!event) {
      return res.status(404).json({ error: 'Không tìm thấy sự kiện.' });
    }
    const tiersRes = await query(
      `SELECT * FROM ticket_types WHERE event_id = $1 ORDER BY sort_order ASC, price ASC`,
      [event.id]
    );
    res.json({ event: formatEventRows([event], tiersRes.rows)[0] });
  } catch (err) {
    console.error('[Event Detail Error]', err);
    res.status(500).json({ error: 'Không thể tải chi tiết sự kiện.' });
  }
});

module.exports = router;
