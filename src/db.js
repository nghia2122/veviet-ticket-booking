const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_PATH = path.join(DATA_DIR, 'db.json');

const SEED_EVENTS = [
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

function ensureDb() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(DB_PATH)) {
    const initial = {
      users: [],
      events: SEED_EVENTS,
      bookings: [],
      devEmails: []
    };
    fs.writeFileSync(DB_PATH, JSON.stringify(initial, null, 2), 'utf8');
  }
}

function readDb() {
  ensureDb();
  const raw = fs.readFileSync(DB_PATH, 'utf8');
  return JSON.parse(raw);
}

function writeDb(data) {
  ensureDb();
  const tmpPath = DB_PATH + '.tmp';
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, DB_PATH);
}

module.exports = {
  readDb,
  writeDb
};
