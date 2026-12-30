const state = {
  token: localStorage.getItem('veviet_token') || null,
  user: null,
  events: [],
  bookings: [],
  activeCategory: 'all',
  activeTicketFilter: 'all',
  activeView: 'events',
  pendingVerifyEmail: null,
  pendingEventIdAfterAuth: null,
  selectedEvent: null,
  selectedTierId: null,
  devInboxEnabled: false,
  resendTimer: null,
  otpExpiryTimer: null,
  regCaptchaId: null,
  loginCaptchaId: null,
  forgotStep: 1,
  cameraStream: null
};

const $ = (id) => document.getElementById(id);

function formatVnd(amount) {
  return new Intl.NumberFormat('vi-VN').format(amount) + ' đ';
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function isStrictGmail(email) {
  return /^[a-z0-9.+_-]{1,64}@gmail\.com$/i.test(String(email || '').trim());
}

function showToast(msg, duration = 3800) {
  const el = $('toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => {
    el.hidden = true;
  }, duration);
}

async function api(path, options = {}) {
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (state.token) {
    headers.Authorization = `Bearer ${state.token}`;
  }
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 20000);
  try {
    const res = await fetch(path, { ...options, headers, signal: controller.signal });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || 'Đã có lỗi xảy ra.');
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  } catch (err) {
    if (err.name === 'AbortError') {
      throw new Error('Máy chủ phản hồi quá lâu. Vui lòng thử lại.');
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }
}

// Health
async function checkHealth() {
  try {
    const health = await api('/api/health');
    state.devInboxEnabled = Boolean(health.devInboxEnabled);
    $('open-inbox-btn').hidden = !state.devInboxEnabled;
    $('open-inbox-from-verify-btn').hidden = !state.devInboxEnabled;
    $('mailer-status-text').textContent = health.smtpConfigured
      ? 'Email: Đang gửi qua Gmail/HTTPS · CSDL: PostgreSQL'
      : 'Email: Chế độ Dev Inbox · CSDL: PostgreSQL';
  } catch {
    $('mailer-status-text').textContent = 'Không thể kết nối máy chủ.';
  }
}

// Auth State
async function loadCurrentUser() {
  if (!state.token) {
    state.user = null;
    renderAuthHeader();
    return;
  }
  try {
    const data = await api('/api/auth/me');
    state.user = data.user;
    renderAuthHeader();
    await loadMyBookings();
  } catch {
    state.token = null;
    state.user = null;
    localStorage.removeItem('veviet_token');
    renderAuthHeader();
  }
}

function renderAuthHeader() {
  const loggedIn = Boolean(state.user);
  const isAdmin = loggedIn && state.user.role === 'ADMIN';

  $('auth-logged-out').hidden = loggedIn;
  $('auth-logged-in').hidden = !loggedIn;
  $('hero-auth-btn').hidden = loggedIn;
  $('nav-profile-btn').hidden = !loggedIn;
  $('nav-admin-btn').hidden = !isAdmin;

  if (loggedIn) {
    $('user-display-name').textContent = state.user.fullName;
    $('user-avatar-initial').textContent = state.user.fullName.charAt(0).toUpperCase();
    $('user-role-label').textContent = isAdmin ? 'Quản trị viên (ADMIN)' : 'Đã xác thực Gmail';
    renderProfileView();
  } else {
    $('my-tickets-count').hidden = true;
    if (state.activeView === 'profile' || state.activeView === 'admin') {
      switchView('events');
    }
  }
}

// Views
function switchView(view) {
  if (view === 'admin' && (!state.user || state.user.role !== 'ADMIN')) {
    showToast('Bạn không có quyền truy cập trang quản trị.');
    return;
  }
  state.activeView = view;
  $('hero-section').hidden = view !== 'events';
  $('events-section').hidden = view !== 'events';
  $('tickets-section').hidden = view !== 'tickets';
  $('profile-section').hidden = view !== 'profile';
  $('admin-section').hidden = view !== 'admin';

  $('nav-events-btn').classList.toggle('active', view === 'events');
  $('nav-tickets-btn').classList.toggle('active', view === 'tickets');
  $('nav-profile-btn').classList.toggle('active', view === 'profile');
  $('nav-admin-btn').classList.toggle('active', view === 'admin');

  if (view === 'tickets') renderMyTickets();
  if (view === 'profile') renderProfileView();
  if (view === 'admin') loadAdminDashboard();
}

// Events
async function loadEvents() {
  try {
    const data = await api('/api/events');
    state.events = data.events || [];
    renderEvents();
  } catch (err) {
    $('events-grid').innerHTML = `<div class="empty-state">${escapeHtml(err.message)}</div>`;
  }
}

function renderEvents() {
  const grid = $('events-grid');
  const filtered =
    state.activeCategory === 'all'
      ? state.events
      : state.events.filter((e) => e.category === state.activeCategory);

  if (filtered.length === 0) {
    grid.innerHTML = '<div class="empty-state">Không có sự kiện nào trong danh mục này.</div>';
    return;
  }

  grid.innerHTML = filtered
    .map((evt) => {
      const prices = evt.tiers.map((t) => t.price);
      const minPrice = prices.length ? Math.min(...prices) : 0;
      const totalRemaining = evt.tiers.reduce((s, t) => s + t.remaining, 0);
      return `
        <article class="event-card">
          <div class="event-cover-wrap">
            <img class="event-cover" src="${escapeHtml(evt.image)}" alt="${escapeHtml(evt.title)}" loading="lazy" />
            <span class="event-cat-badge">${escapeHtml(evt.category)}</span>
          </div>
          <div class="event-body">
            <div class="event-date-row">${escapeHtml(evt.date)} · ${escapeHtml(evt.time)}</div>
            <h3 class="event-title">${escapeHtml(evt.title)}</h3>
            <p class="event-venue">${escapeHtml(evt.venue)}</p>
            <p class="event-desc">${escapeHtml(evt.description)}</p>
            <div class="event-footer">
              <div class="event-price">
                <span>Từ ${totalRemaining} vé còn lại</span>
                <strong>${formatVnd(minPrice)}</strong>
              </div>
              <div class="event-btn-group">
                <button type="button" class="btn btn-outline btn-sm detail-event-btn" data-event-id="${escapeHtml(evt.id)}">Chi tiết</button>
                <button type="button" class="btn btn-primary btn-sm book-event-btn" data-event-id="${escapeHtml(evt.id)}" id="book-btn-${escapeHtml(evt.id)}">Đăng ký vé</button>
              </div>
            </div>
          </div>
        </article>
      `;
    })
    .join('');

  grid.querySelectorAll('.detail-event-btn').forEach((btn) => {
    btn.addEventListener('click', () => openEventDetailModal(btn.dataset.eventId));
  });
  grid.querySelectorAll('.book-event-btn').forEach((btn) => {
    btn.addEventListener('click', () => handleBookClick(btn.dataset.eventId));
  });
}

function openEventDetailModal(eventId) {
  const evt = state.events.find((e) => e.id === eventId);
  if (!evt) return;
  $('detail-event-img').src = evt.image;
  $('detail-event-cat').textContent = evt.category;
  $('detail-event-title').textContent = evt.title;
  $('detail-event-meta').textContent = `${evt.date} · ${evt.time} · ${evt.venue}`;
  $('detail-event-desc').textContent = evt.description;
  $('detail-tiers-list').innerHTML = evt.tiers
    .map(
      (t) => `
      <div class="tier-option">
        <div>
          <div class="tier-name">${escapeHtml(t.name)}</div>
          <div class="tier-perks">${escapeHtml(t.perks)}</div>
        </div>
        <div class="tier-price-col">
          <div class="tier-price">${formatVnd(t.price)}</div>
          <div class="tier-rem">Còn ${t.remaining}/${t.total} vé</div>
        </div>
      </div>`
    )
    .join('');
  $('detail-book-now-btn').onclick = () => {
    $('event-detail-modal').hidden = true;
    handleBookClick(evt.id);
  };
  $('event-detail-modal').hidden = false;
}

function handleBookClick(eventId) {
  if (!state.user) {
    state.pendingEventIdAfterAuth = eventId;
    openAuthModal('login', 'Vui lòng đăng nhập tài khoản Gmail đã xác thực để tiếp tục đăng ký vé.');
    return;
  }
  openBookingModal(eventId);
}

// Auth Modal + OTP + CAPTCHA + Forgot Password
function openAuthModal(mode = 'login', contextMessage = '') {
  const banner = $('auth-context-banner');
  if (contextMessage) {
    banner.textContent = contextMessage;
    banner.hidden = false;
  } else {
    banner.hidden = true;
  }
  setAuthView(mode);
  $('auth-modal').hidden = false;
}

function closeAuthModal() {
  $('auth-modal').hidden = true;
  $('login-error').hidden = true;
  $('register-error').hidden = true;
  $('verify-error').hidden = true;
  $('verify-success').hidden = true;
  $('forgot-error').hidden = true;
  $('forgot-success').hidden = true;
}

function setAuthView(view) {
  const showTabs = view === 'login' || view === 'register';
  $('auth-tabs').hidden = !showTabs;
  $('login-form').hidden = view !== 'login';
  $('register-form').hidden = view !== 'register';
  $('verify-form').hidden = view !== 'verify';
  $('forgot-form').hidden = view !== 'forgot';

  $('tab-login-btn').classList.toggle('active', view === 'login');
  $('tab-register-btn').classList.toggle('active', view === 'register');
}

async function refreshCaptcha(target) {
  const data = await api('/api/auth/captcha');
  if (target === 'register') {
    state.regCaptchaId = data.captchaId;
    $('reg-captcha-svg').innerHTML = data.svg;
    $('reg-captcha-input').value = '';
    $('reg-captcha-box').hidden = false;
  } else {
    state.loginCaptchaId = data.captchaId;
    $('login-captcha-svg').innerHTML = data.svg;
    $('login-captcha-input').value = '';
    $('login-captcha-box').hidden = false;
  }
}

function startOtpExpiryCountdown(seconds = 300) {
  clearInterval(state.otpExpiryTimer);
  let left = seconds;
  const el = $('otp-expiry-countdown');
  const render = () => {
    const mm = String(Math.floor(left / 60)).padStart(2, '0');
    const ss = String(left % 60).padStart(2, '0');
    el.textContent = left > 0 ? `Thời gian còn lại của OTP: ${mm}:${ss}` : 'Mã OTP đã hết hạn. Vui lòng gửi lại mã mới.';
  };
  render();
  state.otpExpiryTimer = setInterval(() => {
    left -= 1;
    render();
    if (left <= 0) clearInterval(state.otpExpiryTimer);
  }, 1000);
}

function startResendCooldown(seconds = 45) {
  const btn = $('resend-code-btn');
  clearInterval(state.resendTimer);
  let left = seconds;
  btn.disabled = true;
  btn.textContent = `Gửi lại mã (${left}s)`;
  state.resendTimer = setInterval(() => {
    left -= 1;
    if (left <= 0) {
      clearInterval(state.resendTimer);
      btn.disabled = false;
      btn.textContent = 'Gửi lại mã';
    } else {
      btn.textContent = `Gửi lại mã (${left}s)`;
    }
  }, 1000);
}

async function onAuthSuccess(token, user) {
  state.token = token;
  state.user = user;
  localStorage.setItem('veviet_token', token);
  clearInterval(state.otpExpiryTimer);
  renderAuthHeader();
  closeAuthModal();
  await loadMyBookings();

  if (state.pendingEventIdAfterAuth) {
    const evtId = state.pendingEventIdAfterAuth;
    state.pendingEventIdAfterAuth = null;
    openBookingModal(evtId);
  }
}

// Login
$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = $('login-error');
  errEl.hidden = true;

  const email = $('login-email').value.trim();
  const password = $('login-password').value;

  try {
    const payload = { email, password };
    if (!$('login-captcha-box').hidden) {
      payload.captchaId = state.loginCaptchaId;
      payload.captchaAnswer = $('login-captcha-input').value.trim();
    }
    const data = await api('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    $('login-captcha-box').hidden = true;
    showToast(`Chào mừng ${data.user.fullName}!`);
    await onAuthSuccess(data.token, data.user);
  } catch (err) {
    if (err.data?.requiresCaptcha && err.data?.captcha) {
      state.loginCaptchaId = err.data.captcha.captchaId;
      $('login-captcha-svg').innerHTML = err.data.captcha.svg;
      $('login-captcha-input').value = '';
      $('login-captcha-box').hidden = false;
    }
    if (err.data?.requiresVerification) {
      state.pendingVerifyEmail = err.data.email;
      $('verify-email-display').textContent = err.data.email;
      setAuthView('verify');
      showToast('Tài khoản chưa xác thực Gmail. Vui lòng nhập mã OTP.');
      return;
    }
    errEl.textContent = err.message;
    errEl.hidden = false;
  }
});

// Register (Gmail-only check on Frontend + Backend)
$('register-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = $('register-error');
  errEl.hidden = true;

  const fullName = $('reg-fullname').value.trim();
  const email = $('reg-email').value.trim().toLowerCase();
  const password = $('reg-password').value;

  if (!isStrictGmail(email)) {
    errEl.textContent = 'Hệ thống chỉ chấp nhận đăng ký bằng địa chỉ Gmail (@gmail.com).';
    errEl.hidden = false;
    return;
  }

  const btn = $('register-submit-btn');
  btn.disabled = true;
  btn.textContent = 'Đang gửi mã...';

  try {
    const payload = { fullName, email, password };
    if (!$('reg-captcha-box').hidden) {
      payload.captchaId = state.regCaptchaId;
      payload.captchaAnswer = $('reg-captcha-input').value.trim();
    }
    const data = await api('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    $('reg-captcha-box').hidden = true;
    state.pendingVerifyEmail = data.email;
    $('verify-email-display').textContent = data.email;
    $('verify-code-input').value = '';
    setAuthView('verify');
    startOtpExpiryCountdown(data.otpExpiresInSeconds || 300);
    startResendCooldown(data.resendCooldownSeconds || 45);
    if (state.devInboxEnabled) $('inbox-badge').hidden = false;
    showToast('Đã gửi mã OTP 6 số tới Gmail của bạn!');
  } catch (err) {
    if (err.data?.requiresCaptcha && err.data?.captcha) {
      state.regCaptchaId = err.data.captcha.captchaId;
      $('reg-captcha-svg').innerHTML = err.data.captcha.svg;
      $('reg-captcha-input').value = '';
      $('reg-captcha-box').hidden = false;
    }
    errEl.textContent = err.message;
    errEl.hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Đăng ký & Gửi mã OTP';
  }
});

// Verify OTP
$('verify-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = $('verify-error');
  const okEl = $('verify-success');
  errEl.hidden = true;
  okEl.hidden = true;

  const code = $('verify-code-input').value.trim();
  try {
    const data = await api('/api/auth/verify-email', {
      method: 'POST',
      body: JSON.stringify({ email: state.pendingVerifyEmail, code })
    });
    okEl.textContent = data.message;
    okEl.hidden = false;
    showToast('Xác thực Gmail thành công!');
    setTimeout(() => onAuthSuccess(data.token, data.user), 500);
  } catch (err) {
    errEl.textContent = err.message;
    errEl.hidden = false;
  }
});

// Resend OTP
$('resend-code-btn').addEventListener('click', async () => {
  const errEl = $('verify-error');
  errEl.hidden = true;
  try {
    const data = await api('/api/auth/resend-code', {
      method: 'POST',
      body: JSON.stringify({ email: state.pendingVerifyEmail, purpose: 'register' })
    });
    startOtpExpiryCountdown(data.otpExpiresInSeconds || 300);
    startResendCooldown(data.resendCooldownSeconds || 45);
    if (state.devInboxEnabled) $('inbox-badge').hidden = false;
    showToast('Đã gửi lại mã OTP mới.');
  } catch (err) {
    errEl.textContent = err.message;
    errEl.hidden = false;
  }
});

// Forgot Password
$('open-forgot-btn').addEventListener('click', () => {
  state.forgotStep = 1;
  $('forgot-step-2').hidden = true;
  $('forgot-submit-btn').textContent = 'Gửi mã khôi phục';
  $('forgot-error').hidden = true;
  $('forgot-success').hidden = true;
  setAuthView('forgot');
});
$('back-to-login-btn').addEventListener('click', () => setAuthView('login'));

$('forgot-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = $('forgot-error');
  const okEl = $('forgot-success');
  errEl.hidden = true;
  okEl.hidden = true;

  const email = $('forgot-email').value.trim().toLowerCase();
  if (!isStrictGmail(email)) {
    errEl.textContent = 'Vui lòng nhập địa chỉ Gmail (@gmail.com) hợp lệ.';
    errEl.hidden = false;
    return;
  }

  try {
    if (state.forgotStep === 1) {
      const data = await api('/api/auth/forgot-password', {
        method: 'POST',
        body: JSON.stringify({ email })
      });
      state.forgotStep = 2;
      $('forgot-step-2').hidden = false;
      $('forgot-submit-btn').textContent = 'Đặt lại mật khẩu';
      okEl.textContent = data.message;
      okEl.hidden = false;
      if (state.devInboxEnabled) $('inbox-badge').hidden = false;
    } else {
      const code = $('forgot-code').value.trim();
      const newPassword = $('forgot-new-password').value;
      const data = await api('/api/auth/reset-password', {
        method: 'POST',
        body: JSON.stringify({ email, code, newPassword })
      });
      okEl.textContent = data.message;
      okEl.hidden = false;
      setTimeout(() => setAuthView('login'), 1000);
    }
  } catch (err) {
    errEl.textContent = err.message;
    errEl.hidden = false;
  }
});

// Booking Modal
function openBookingModal(eventId) {
  const evt = state.events.find((e) => e.id === eventId);
  if (!evt) return;
  state.selectedEvent = evt;
  const firstAvailable = evt.tiers.find((t) => t.remaining > 0) || evt.tiers[0];
  state.selectedTierId = firstAvailable.id;

  $('booking-event-category').textContent = evt.category;
  $('booking-modal-title').textContent = evt.title;
  $('booking-event-meta').textContent = `${evt.date} · ${evt.time} · ${evt.venue}`;
  $('booking-attendee').value = state.user ? state.user.fullName : '';
  $('booking-quantity').value = 1;
  $('booking-error').hidden = true;

  renderBookingTiers();
  updateBookingTotal();
  $('booking-modal').hidden = false;
}

function renderBookingTiers() {
  const container = $('booking-tiers-list');
  container.innerHTML = state.selectedEvent.tiers
    .map((tier) => {
      const checked = tier.id === state.selectedTierId;
      const soldOut = tier.remaining <= 0;
      return `
        <label class="tier-option ${checked ? 'selected' : ''}">
          <div class="tier-option-left">
            <input type="radio" name="tier" value="${escapeHtml(tier.id)}" ${checked ? 'checked' : ''} ${soldOut ? 'disabled' : ''} />
            <div>
              <div class="tier-name">${escapeHtml(tier.name)}</div>
              <div class="tier-perks">${escapeHtml(tier.perks)}</div>
            </div>
          </div>
          <div class="tier-price-col">
            <div class="tier-price">${formatVnd(tier.price)}</div>
            <div class="tier-rem">${soldOut ? 'Hết vé' : `Còn ${tier.remaining} vé`}</div>
          </div>
        </label>
      `;
    })
    .join('');

  container.querySelectorAll('input[name="tier"]').forEach((radio) => {
    radio.addEventListener('change', (e) => {
      state.selectedTierId = e.target.value;
      renderBookingTiers();
      updateBookingTotal();
    });
  });
}

function updateBookingTotal() {
  if (!state.selectedEvent) return;
  const tier = state.selectedEvent.tiers.find((t) => t.id === state.selectedTierId);
  const qty = Math.max(1, Number($('booking-quantity').value || 1));
  $('booking-total-price').textContent = formatVnd(tier ? tier.price * qty : 0);
}

$('booking-quantity').addEventListener('input', updateBookingTotal);

$('booking-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = $('booking-error');
  errEl.hidden = true;
  const btn = $('confirm-booking-btn');
  btn.disabled = true;
  btn.textContent = 'Đang xử lý...';

  try {
    const data = await api('/api/bookings', {
      method: 'POST',
      body: JSON.stringify({
        eventId: state.selectedEvent.id,
        tierId: state.selectedTierId,
        quantity: Number($('booking-quantity').value),
        attendeeName: $('booking-attendee').value.trim(),
        phone: $('booking-phone').value.trim(),
        note: $('booking-note').value.trim()
      })
    });
    $('booking-modal').hidden = true;
    showToast(`Đặt vé thành công! Mã đơn: ${data.booking.bookingCode}`);
    await loadEvents();
    await loadMyBookings();
    switchView('tickets');
  } catch (err) {
    errEl.textContent = err.message;
    errEl.hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Xác nhận đăng ký vé';
  }
});

// My Tickets & QR E-Tickets
async function loadMyBookings() {
  if (!state.user) {
    state.bookings = [];
    return;
  }
  try {
    const data = await api('/api/bookings/my');
    state.bookings = data.bookings || [];
    const activeCount = state.bookings.filter((b) => b.status === 'confirmed').length;
    const countEl = $('my-tickets-count');
    countEl.textContent = activeCount;
    countEl.hidden = activeCount === 0;
    if (state.activeView === 'tickets') renderMyTickets();
  } catch {
    state.bookings = [];
  }
}

function renderMyTickets() {
  const unauth = $('tickets-unauth-notice');
  const empty = $('tickets-empty-notice');
  const list = $('tickets-list');

  if (!state.user) {
    unauth.hidden = false;
    empty.hidden = true;
    list.innerHTML = '';
    return;
  }
  unauth.hidden = true;

  const filtered =
    state.activeTicketFilter === 'all'
      ? state.bookings
      : state.bookings.filter((b) => b.status === state.activeTicketFilter);

  if (filtered.length === 0) {
    empty.hidden = false;
    list.innerHTML = '';
    return;
  }
  empty.hidden = true;

  list.innerHTML = filtered
    .map((b) => {
      const isCancelled = b.status === 'cancelled';
      const hasUsedTicket = (b.tickets || []).some((t) => t.status === 'used');
      const statusBadge = isCancelled
        ? '<span class="badge badge-danger">Đã hủy</span>'
        : '<span class="badge badge-success">Đã xác nhận</span>';

      const qrRowsHtml = (b.tickets || [])
        .map((t) => {
          const tBadge =
            t.status === 'used'
              ? '<span class="badge badge-warn">Đã check-in</span>'
              : t.status === 'cancelled'
              ? '<span class="badge badge-danger">Đã hủy</span>'
              : '<span class="badge badge-success">Hợp lệ</span>';
          return `
            <div class="qr-ticket-row">
              <div style="display:flex; align-items:center; gap:10px;">
                <img class="qr-thumb" src="${escapeHtml(t.qrDataUrl)}" alt="QR ${escapeHtml(t.ticketCode)}" />
                <div>
                  <div style="font-family:var(--font-mono); font-weight:700; font-size:0.88rem;">${escapeHtml(t.ticketCode)}</div>
                  ${tBadge}
                </div>
              </div>
              <button type="button" class="btn btn-outline btn-sm view-eticket-btn" data-ticket-id="${escapeHtml(t.id)}">Xem / In QR</button>
            </div>`;
        })
        .join('');

      return `
        <article class="ticket-card ${isCancelled ? 'cancelled' : ''}">
          <div class="ticket-top">
            <span class="ticket-code">${escapeHtml(b.bookingCode)}</span>
            ${statusBadge}
          </div>
          <div>
            <h3 class="ticket-title">${escapeHtml(b.eventTitle)}</h3>
            <div class="ticket-details">
              <div><strong>Thời gian:</strong> ${escapeHtml(b.eventDate)} · ${escapeHtml(b.eventTime)}</div>
              <div><strong>Hạng vé:</strong> ${escapeHtml(b.tierName)} × ${b.quantity}</div>
              <div><strong>Người tham dự:</strong> ${escapeHtml(b.attendeeName)}</div>
              <div><strong>Tổng giá trị:</strong> ${formatVnd(b.totalPrice)}</div>
            </div>
          </div>
          <div class="qr-tickets-grid">${qrRowsHtml}</div>
          <div class="ticket-actions">
            <span style="font-size:0.8rem; color:var(--ink-subtle)">
              ${isCancelled ? `Đã hủy lúc ${new Date(b.cancelledAt).toLocaleString('vi-VN')}` : escapeHtml(b.eventVenue)}
            </span>
            ${
              !isCancelled && !hasUsedTicket
                ? `<button type="button" class="btn btn-danger-outline btn-sm cancel-booking-btn" data-booking-id="${escapeHtml(b.id)}" data-booking-code="${escapeHtml(b.bookingCode)}">Hủy đơn vé</button>`
                : ''
            }
          </div>
        </article>`;
    })
    .join('');

  list.querySelectorAll('.view-eticket-btn').forEach((btn) => {
    btn.addEventListener('click', () => openETicketModal(btn.dataset.ticketId));
  });
  list.querySelectorAll('.cancel-booking-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      openConfirmModal(
        `Hủy đơn vé ${btn.dataset.bookingCode}`,
        'Toàn bộ mã QR thuộc đơn này sẽ bị vô hiệu hóa và ghế sẽ được hoàn về kho. Bạn chắc chắn muốn hủy?',
        async () => {
          try {
            await api(`/api/bookings/${btn.dataset.bookingId}/cancel`, { method: 'POST', body: '{}' });
            showToast('Đã hủy vé thành công.');
            await loadEvents();
            await loadMyBookings();
          } catch (err) {
            showToast(err.message);
          }
        }
      );
    });
  });
}

async function openETicketModal(ticketId) {
  try {
    const data = await api(`/api/tickets/${ticketId}`);
    const t = data.ticket;
    $('eticket-title').textContent = t.eventTitle;
    $('eticket-qr-img').src = t.qrDataUrl;
    $('eticket-code').textContent = t.ticketCode;
    $('eticket-info').innerHTML = `
      <div><strong>Người tham dự:</strong> ${escapeHtml(t.attendeeName)}</div>
      <div><strong>Hạng vé:</strong> ${escapeHtml(t.tierName)}</div>
      <div><strong>Thời gian:</strong> ${escapeHtml(t.eventDate)} · ${escapeHtml(t.eventTime)}</div>
      <div><strong>Địa điểm:</strong> ${escapeHtml(t.venue)}</div>
      <div><strong>Trạng thái:</strong> ${t.status === 'valid' ? 'Hợp lệ (Chưa check-in)' : t.status === 'used' ? 'Đã check-in' : 'Đã hủy'}</div>
    `;
    $('eticket-modal').hidden = false;
  } catch (err) {
    showToast(err.message);
  }
}

function openConfirmModal(title, desc, onOk) {
  $('confirm-modal-title').textContent = title;
  $('confirm-modal-desc').textContent = desc;
  $('confirm-modal').hidden = false;
  $('confirm-ok-btn').onclick = async () => {
    $('confirm-modal').hidden = true;
    await onOk();
  };
}

// Profile View
function renderProfileView() {
  if (!state.user) return;
  $('profile-avatar-lg').textContent = state.user.fullName.charAt(0).toUpperCase();
  $('profile-name-title').textContent = state.user.fullName;
  $('profile-email-title').textContent = state.user.email;
  $('profile-role-badge').textContent = state.user.role;
  $('profile-fullname-input').value = state.user.fullName;
  $('profile-email-readonly').value = state.user.email;
}

$('profile-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const fullName = $('profile-fullname-input').value.trim();
    const data = await api('/api/auth/me', {
      method: 'PATCH',
      body: JSON.stringify({ fullName })
    });
    state.user = data.user;
    renderAuthHeader();
    showToast('Đã cập nhật hồ sơ thành công.');
  } catch (err) {
    showToast(err.message);
  }
});

// ================= ADMIN DASHBOARD =================
async function loadAdminDashboard() {
  await Promise.all([
    loadAdminStats(),
    loadAdminCheckins(),
    loadAdminEvents(),
    loadAdminUsers(),
    loadAdminBookings(),
    loadAdminLogs()
  ]);
}

async function loadAdminStats() {
  try {
    const data = await api('/api/admin/stats');
    const o = data.overview;
    $('admin-kpi-grid').innerHTML = `
      <div class="kpi-card"><div class="kpi-label">Người dùng</div><div class="kpi-value">${o.total_users}</div></div>
      <div class="kpi-card"><div class="kpi-label">Sự kiện</div><div class="kpi-value">${o.total_events}</div></div>
      <div class="kpi-card"><div class="kpi-label">Vé đã đăng ký</div><div class="kpi-value">${o.total_booked_tickets}</div></div>
      <div class="kpi-card"><div class="kpi-label">Vé đã hủy</div><div class="kpi-value">${o.total_cancelled_tickets}</div></div>
      <div class="kpi-card"><div class="kpi-label">Vé còn lại</div><div class="kpi-value">${o.total_remaining_tickets}</div></div>
      <div class="kpi-card"><div class="kpi-label">Đã check-in</div><div class="kpi-value">${o.total_checkins}</div></div>
    `;
    const tbody = $('admin-event-stats-table').querySelector('tbody');
    tbody.innerHTML = (data.eventBreakdown || [])
      .map(
        (e) => `
        <tr>
          <td><strong>${escapeHtml(e.title)}</strong></td>
          <td>${escapeHtml(e.event_date)}</td>
          <td><span class="badge badge-neutral">${escapeHtml(e.status)}</span></td>
          <td>${e.booked_tickets}</td>
          <td>${e.cancelled_tickets}</td>
          <td>${e.remaining_tickets}</td>
          <td><strong>${e.checked_in_tickets}</strong></td>
        </tr>`
      )
      .join('');
  } catch (err) {
    showToast(err.message);
  }
}

async function loadAdminCheckins() {
  try {
    const data = await api('/api/admin/checkins');
    $('checkin-summary-badge').textContent = `Đã check-in: ${data.summary.checkedIn} / ${data.summary.totalActive}`;
    const tbody = $('admin-checkin-table').querySelector('tbody');
    tbody.innerHTML = (data.tickets || [])
      .map(
        (t) => `
        <tr>
          <td><code>${escapeHtml(t.ticket_code)}</code></td>
          <td>${escapeHtml(t.attendee_name)}<br><small class="muted-text">${escapeHtml(t.user_email)}</small></td>
          <td>${escapeHtml(t.event_title)}<br><small class="muted-text">${escapeHtml(t.tier_name)}</small></td>
          <td>${t.status === 'used' ? '<span class="badge badge-success">Đã check-in</span>' : '<span class="badge badge-warn">Chưa sử dụng</span>'}</td>
          <td>${
            t.status === 'valid'
              ? `<button type="button" class="btn btn-primary btn-sm quick-checkin-btn" data-qr="${escapeHtml(t.qr_token)}">Check-in</button>`
              : `<small class="muted-text">${t.checked_in_at ? new Date(t.checked_in_at).toLocaleTimeString('vi-VN') : ''}</small>`
          }</td>
        </tr>`
      )
      .join('');

    tbody.querySelectorAll('.quick-checkin-btn').forEach((btn) => {
      btn.addEventListener('click', () => submitQrCheckin(btn.dataset.qr));
    });
  } catch (err) {
    showToast(err.message);
  }
}

async function submitQrCheckin(code) {
  const resBox = $('checkin-result-box');
  resBox.hidden = false;
  try {
    const data = await api('/api/tickets/verify-qr', {
      method: 'POST',
      body: JSON.stringify({
        qrToken: code,
        notes: $('checkin-notes-input').value.trim()
      })
    });
    resBox.className = 'checkin-result ok';
    resBox.innerHTML = `<strong>✓ ${escapeHtml(data.message)}</strong><br>Khách: ${escapeHtml(data.checkin.attendeeName)} · ${escapeHtml(data.checkin.tierName)}`;
    $('checkin-code-input').value = '';
    await loadAdminCheckins();
    await loadAdminStats();
  } catch (err) {
    resBox.className = 'checkin-result err';
    resBox.innerHTML = `<strong>✕ ${escapeHtml(err.message)}</strong>`;
  }
}

$('checkin-verify-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  await submitQrCheckin($('checkin-code-input').value.trim());
});

// Camera QR scanner (BarcodeDetector API nếu trình duyệt hỗ trợ)
$('toggle-camera-btn').addEventListener('click', async () => {
  const box = $('camera-scanner-box');
  if (!box.hidden) {
    stopCamera();
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    showToast('Trình duyệt không hỗ trợ truy cập camera.');
    return;
  }
  try {
    state.cameraStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
    $('camera-video').srcObject = state.cameraStream;
    await $('camera-video').play();
    box.hidden = false;
    $('toggle-camera-btn').textContent = 'Tắt Camera';

    if ('BarcodeDetector' in window) {
      const detector = new window.BarcodeDetector({ formats: ['qr_code'] });
      $('camera-status').textContent = 'Đang quét mã QR... Đưa mã QR vào khung hình.';
      const scanLoop = async () => {
        if (box.hidden) return;
        try {
          const codes = await detector.detect($('camera-video'));
          if (codes.length > 0) {
            const raw = codes[0].rawValue;
            $('checkin-code-input').value = raw;
            stopCamera();
            await submitQrCheckin(raw);
            return;
          }
        } catch {}
        requestAnimationFrame(scanLoop);
      };
      requestAnimationFrame(scanLoop);
    } else {
      $('camera-status').textContent = 'Trình duyệt chưa hỗ trợ BarcodeDetector. Vui lòng nhập hoặc dán mã QR vào ô bên trên.';
    }
  } catch {
    showToast('Không thể mở camera (hãy cấp quyền camera cho trình duyệt).');
  }
});

function stopCamera() {
  if (state.cameraStream) {
    state.cameraStream.getTracks().forEach((t) => t.stop());
    state.cameraStream = null;
  }
  $('camera-scanner-box').hidden = true;
  $('toggle-camera-btn').textContent = 'Quét bằng Camera';
}

async function loadAdminEvents() {
  try {
    const data = await api('/api/admin/events');
    const list = $('admin-events-list');
    list.innerHTML = (data.events || [])
      .map(
        (e) => `
        <div class="admin-event-row">
          <div class="admin-event-head">
            <div>
              <strong>${escapeHtml(e.title)}</strong> <span class="badge badge-neutral">${escapeHtml(e.status)}</span>
              <div class="muted-text">${escapeHtml(e.date)} · ${escapeHtml(e.time)} · ${escapeHtml(e.venue)}</div>
            </div>
            <div style="display:flex; gap:6px;">
              <button type="button" class="btn btn-outline btn-sm adm-toggle-evt-btn" data-id="${escapeHtml(e.id)}" data-status="${e.status === 'published' ? 'hidden' : 'published'}">
                ${e.status === 'published' ? 'Ẩn sự kiện' : 'Mở bán'}
              </button>
              <button type="button" class="btn btn-danger-outline btn-sm adm-del-evt-btn" data-id="${escapeHtml(e.id)}">Xóa / Ẩn</button>
            </div>
          </div>
          <div class="muted-text">
            Hạng vé: ${e.tiers.map((t) => `${escapeHtml(t.name)} (${t.remaining}/${t.total} · ${formatVnd(t.price)})`).join(' | ')}
          </div>
        </div>`
      )
      .join('');

    list.querySelectorAll('.adm-toggle-evt-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await api(`/api/admin/events/${btn.dataset.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ status: btn.dataset.status })
        });
        showToast('Đã cập nhật trạng thái sự kiện.');
        await loadAdminEvents();
        await loadEvents();
      });
    });

    list.querySelectorAll('.adm-del-evt-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const res = await api(`/api/admin/events/${btn.dataset.id}`, { method: 'DELETE' });
        showToast(res.message);
        await loadAdminEvents();
        await loadEvents();
      });
    });
  } catch (err) {
    showToast(err.message);
  }
}

$('open-create-event-btn').addEventListener('click', () => {
  $('adm-evt-id').value = '';
  $('admin-event-form').reset();
  $('admin-event-modal').hidden = false;
});
$('close-admin-event-modal').addEventListener('click', () => {
  $('admin-event-modal').hidden = true;
});

$('admin-event-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/admin/events', {
      method: 'POST',
      body: JSON.stringify({
        title: $('adm-evt-title').value.trim(),
        category: $('adm-evt-category').value.trim(),
        status: $('adm-evt-status').value,
        date: $('adm-evt-date').value.trim(),
        time: $('adm-evt-time').value.trim(),
        venue: $('adm-evt-venue').value.trim(),
        image: $('adm-evt-image').value.trim(),
        description: $('adm-evt-desc').value.trim(),
        tiers: [
          {
            name: 'Vé Tiêu Chuẩn',
            price: Number($('adm-evt-tier-price').value),
            total: Number($('adm-evt-tier-total').value),
            perks: 'Vé tham dự tiêu chuẩn'
          }
        ]
      })
    });
    $('admin-event-modal').hidden = true;
    showToast('Tạo sự kiện thành công!');
    await loadAdminEvents();
    await loadEvents();
    await loadAdminStats();
  } catch (err) {
    showToast(err.message);
  }
});

async function loadAdminUsers(q = '') {
  try {
    const data = await api(`/api/admin/users${q ? `?q=${encodeURIComponent(q)}` : ''}`);
    const tbody = $('admin-users-table').querySelector('tbody');
    tbody.innerHTML = (data.users || [])
      .map(
        (u) => `
        <tr>
          <td>${escapeHtml(u.full_name)}</td>
          <td>${escapeHtml(u.email)}</td>
          <td><span class="badge badge-neutral">${escapeHtml(u.role)}</span></td>
          <td>${u.verified ? '<span class="badge badge-success">Đã xác thực</span>' : '<span class="badge badge-warn">Chưa xác thực</span>'}</td>
          <td>${u.status === 'locked' ? '<span class="badge badge-danger">Đã khóa</span>' : '<span class="badge badge-success">Hoạt động</span>'}</td>
          <td>${u.booking_count}</td>
          <td style="display:flex; gap:6px;">
            <button type="button" class="btn btn-outline btn-sm adm-view-user-btn" data-id="${escapeHtml(u.id)}">Chi tiết</button>
            <button type="button" class="btn btn-danger-outline btn-sm adm-lock-user-btn" data-id="${escapeHtml(u.id)}" data-next="${u.status === 'locked' ? 'active' : 'locked'}">
              ${u.status === 'locked' ? 'Mở khóa' : 'Khóa'}
            </button>
          </td>
        </tr>`
      )
      .join('');

    tbody.querySelectorAll('.adm-view-user-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const detail = await api(`/api/admin/users/${btn.dataset.id}/activity`);
        $('admin-user-detail-body').innerHTML = `
          <p><strong>${escapeHtml(detail.user.full_name)}</strong> (${escapeHtml(detail.user.email)})</p>
          <p class="muted-text">Đơn vé gần đây (${detail.bookings.length}): ${detail.bookings.map((b) => `${escapeHtml(b.booking_code)} (${b.status})`).join(', ') || 'Chưa có'}</p>
          <p class="muted-text">Hoạt động gần đây:</p>
          <ul style="font-size:0.84rem; max-height:200px; overflow:auto;">
            ${detail.logs.map((l) => `<li>[${new Date(l.created_at).toLocaleString('vi-VN')}] ${escapeHtml(l.action)} (${escapeHtml(l.ip_address || '')})</li>`).join('') || '<li>Chưa có log</li>'}
          </ul>`;
        $('admin-user-modal').hidden = false;
      });
    });

    tbody.querySelectorAll('.adm-lock-user-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          const res = await api(`/api/admin/users/${btn.dataset.id}/status`, {
            method: 'PATCH',
            body: JSON.stringify({ status: btn.dataset.next })
          });
          showToast(res.message);
          await loadAdminUsers($('admin-user-search').value.trim());
        } catch (err) {
          showToast(err.message);
        }
      });
    });
  } catch (err) {
    showToast(err.message);
  }
}

$('admin-user-search').addEventListener('input', (e) => {
  loadAdminUsers(e.target.value.trim());
});

async function loadAdminBookings() {
  try {
    const status = $('admin-booking-status-filter').value;
    const data = await api(`/api/admin/bookings${status ? `?status=${status}` : ''}`);
    const tbody = $('admin-bookings-table').querySelector('tbody');
    tbody.innerHTML = (data.bookings || [])
      .map(
        (b) => `
        <tr>
          <td><code>${escapeHtml(b.booking_code)}</code></td>
          <td>${escapeHtml(b.attendee_name)}<br><small class="muted-text">${escapeHtml(b.user_email)}</small></td>
          <td>${escapeHtml(b.event_title)}<br><small class="muted-text">${escapeHtml(b.tier_name)}</small></td>
          <td>${b.quantity}</td>
          <td>${b.status === 'cancelled' ? '<span class="badge badge-danger">Đã hủy</span>' : '<span class="badge badge-success">Xác nhận</span>'}</td>
          <td><small>${new Date(b.created_at).toLocaleString('vi-VN')}</small></td>
          <td>${
            b.status === 'confirmed'
              ? `<button type="button" class="btn btn-danger-outline btn-sm adm-cancel-bk-btn" data-id="${escapeHtml(b.id)}">Hủy vé</button>`
              : '—'
          }</td>
        </tr>`
      )
      .join('');

    tbody.querySelectorAll('.adm-cancel-bk-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await api(`/api/admin/bookings/${btn.dataset.id}/cancel`, { method: 'POST', body: '{}' });
        showToast('Đã hủy booking và hoàn vé.');
        await loadAdminBookings();
        await loadAdminStats();
      });
    });
  } catch (err) {
    showToast(err.message);
  }
}

$('admin-booking-status-filter').addEventListener('change', loadAdminBookings);

async function loadAdminLogs() {
  try {
    const data = await api('/api/admin/audit-logs');
    const tbody = $('admin-logs-table').querySelector('tbody');
    tbody.innerHTML = (data.logs || [])
      .map(
        (l) => `
        <tr>
          <td><small>${new Date(l.created_at).toLocaleString('vi-VN')}</small></td>
          <td><span class="badge ${l.severity === 'security' ? 'badge-danger' : l.severity === 'warn' ? 'badge-warn' : 'badge-neutral'}">${escapeHtml(l.severity)}</span></td>
          <td><code>${escapeHtml(l.action)}</code></td>
          <td>${escapeHtml(l.actor_email || '—')}</td>
          <td><small>${escapeHtml(l.ip_address || '—')}</small></td>
        </tr>`
      )
      .join('');
  } catch {}
}

// Dev Inbox
async function openDevInbox() {
  $('inbox-badge').hidden = true;
  $('inbox-modal').hidden = false;
  await refreshDevInbox();
}

async function refreshDevInbox() {
  const list = $('inbox-list');
  list.innerHTML = '<p class="muted-text">Đang tải hộp thư...</p>';
  try {
    const data = await api('/api/dev/inbox');
    if (!data.emails || data.emails.length === 0) {
      list.innerHTML = '<p class="muted-text">Chưa có email nào được gửi.</p>';
      return;
    }
    list.innerHTML = data.emails
      .map(
        (m) => `
        <div class="inbox-item">
          <div class="inbox-item-top">
            <span>Tới: <strong>${escapeHtml(m.to)}</strong></span>
            <span>${new Date(m.sentAt).toLocaleTimeString('vi-VN')}</span>
          </div>
          <div class="inbox-subject">${escapeHtml(m.subject)}</div>
          <div class="muted-text">${escapeHtml(m.text)}</div>
          ${
            m.code
              ? `<div class="inbox-otp-bar">
                  <span class="inbox-otp-code">${escapeHtml(m.code)}</span>
                  <button type="button" class="btn btn-primary btn-sm use-otp-btn" data-otp="${escapeHtml(m.code)}" data-email="${escapeHtml(m.to)}">Điền mã này</button>
                </div>`
              : ''
          }
        </div>`
      )
      .join('');

    list.querySelectorAll('.use-otp-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        $('inbox-modal').hidden = true;
        if (!state.pendingVerifyEmail) {
          state.pendingVerifyEmail = btn.dataset.email;
          $('verify-email-display').textContent = btn.dataset.email;
        }
        setAuthView('verify');
        $('auth-modal').hidden = false;
        $('verify-code-input').value = btn.dataset.otp;
        showToast(`Đã điền mã ${btn.dataset.otp}.`);
      });
    });
  } catch (err) {
    list.innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
  }
}

// Navigation & Global Listeners
$('nav-events-btn').addEventListener('click', () => switchView('events'));
$('nav-tickets-btn').addEventListener('click', () => switchView('tickets'));
$('nav-profile-btn').addEventListener('click', () => switchView('profile'));
$('nav-admin-btn').addEventListener('click', () => switchView('admin'));
$('header-profile-trigger').addEventListener('click', () => switchView('profile'));
$('back-to-events-btn').addEventListener('click', () => switchView('events'));
$('tickets-explore-btn').addEventListener('click', () => switchView('events'));
$('tickets-login-prompt-btn').addEventListener('click', () => openAuthModal('login'));

$('open-login-btn').addEventListener('click', () => openAuthModal('login'));
$('open-register-btn').addEventListener('click', () => openAuthModal('register'));
$('hero-auth-btn').addEventListener('click', () => openAuthModal('register'));
$('close-auth-modal').addEventListener('click', closeAuthModal);
$('tab-login-btn').addEventListener('click', () => setAuthView('login'));
$('tab-register-btn').addEventListener('click', () => setAuthView('register'));
$('reg-captcha-refresh').addEventListener('click', () => refreshCaptcha('register'));
$('login-captcha-refresh').addEventListener('click', () => refreshCaptcha('login'));

$('close-detail-modal').addEventListener('click', () => ($('event-detail-modal').hidden = true));
$('close-booking-modal').addEventListener('click', () => ($('booking-modal').hidden = true));
$('close-eticket-modal').addEventListener('click', () => ($('eticket-modal').hidden = true));
$('print-eticket-btn').addEventListener('click', () => window.print());
$('confirm-cancel-btn').addEventListener('click', () => ($('confirm-modal').hidden = true));
$('close-admin-user-modal').addEventListener('click', () => ($('admin-user-modal').hidden = true));

$('open-inbox-btn').addEventListener('click', openDevInbox);
$('open-inbox-from-verify-btn').addEventListener('click', openDevInbox);
$('refresh-inbox-btn').addEventListener('click', refreshDevInbox);
$('close-inbox-modal').addEventListener('click', () => ($('inbox-modal').hidden = true));
$('admin-refresh-btn').addEventListener('click', loadAdminDashboard);

$('logout-btn').addEventListener('click', () => {
  state.token = null;
  state.user = null;
  state.bookings = [];
  localStorage.removeItem('veviet_token');
  renderAuthHeader();
  if (state.activeView === 'tickets') renderMyTickets();
  showToast('Bạn đã đăng xuất.');
});

document.querySelectorAll('.filter-btn[data-category]').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.activeCategory = btn.dataset.category;
    document.querySelectorAll('.filter-btn[data-category]').forEach((b) => b.classList.toggle('active', b === btn));
    renderEvents();
  });
});

document.querySelectorAll('.filter-btn[data-ticket-filter]').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.activeTicketFilter = btn.dataset.ticketFilter;
    document.querySelectorAll('.filter-btn[data-ticket-filter]').forEach((b) => b.classList.toggle('active', b === btn));
    renderMyTickets();
  });
});

document.querySelectorAll('.admin-tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    const target = tab.dataset.adminTab;
    document.querySelectorAll('.admin-tab').forEach((t) => t.classList.toggle('active', t === tab));
    document.querySelectorAll('.admin-panel').forEach((p) => {
      p.hidden = p.id !== `admin-panel-${target}`;
    });
    if (target !== 'checkin') stopCamera();
  });
});

(async function init() {
  await Promise.all([checkHealth(), loadEvents(), loadCurrentUser()]);
})();
