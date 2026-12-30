const jwt = require('jsonwebtoken');
const config = require('../config');
const { query } = require('../db/pool');
const { recordAuditLog } = require('../security');

async function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
  if (!token) {
    return res.status(401).json({ error: 'Vui lòng đăng nhập để thực hiện thao tác này.' });
  }

  try {
    const payload = jwt.verify(token, config.jwtSecret);
    const result = await query(
      'SELECT id, full_name, email, role, status, verified, created_at, verified_at FROM users WHERE id = $1',
      [payload.sub]
    );
    const user = result.rows[0];
    if (!user) {
      return res.status(401).json({ error: 'Phiên đăng nhập không hợp lệ.' });
    }
    if (user.status === 'locked') {
      return res.status(403).json({ error: 'Tài khoản của bạn đã bị khóa. Vui lòng liên hệ quản trị viên.' });
    }
    if (!user.verified) {
      return res.status(403).json({
        error: 'Tài khoản chưa được xác thực Gmail.',
        requiresVerification: true,
        email: user.email
      });
    }

    req.user = {
      id: user.id,
      fullName: user.full_name,
      email: user.email,
      role: user.role,
      status: user.status,
      verified: user.verified,
      createdAt: user.created_at,
      verifiedAt: user.verified_at
    };
    next();
  } catch {
    return res.status(401).json({ error: 'Phiên đăng nhập đã hết hạn, vui lòng đăng nhập lại.' });
  }
}

async function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'ADMIN') {
    await recordAuditLog({
      userId: req.user?.id || null,
      actorEmail: req.user?.email || null,
      action: 'UNAUTHORIZED_ADMIN_ACCESS',
      targetType: 'route',
      targetId: req.originalUrl,
      req,
      severity: 'security'
    });
    return res.status(403).json({ error: 'Bạn không có quyền quản trị viên để truy cập tài nguyên này.' });
  }
  next();
}

module.exports = { requireAuth, requireAdmin };
