const state = {
  token: localStorage.getItem('veviet_token') || null,
  user: null,
  events: [],
  bookings: [],
  activeCategory: 'all',
  activeView: 'events',
  pendingVerifyEmail: null,
  pendingEventIdAfterAuth: null,
  selectedEvent: null,
  selectedTierId: null,
  devInboxEnabled: false,
  resendTimer: null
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
      throw new Error('Máy chủ phản hồi quá lâu (có thể đang khởi động hoặc bị chặn cổng SMTP). Vui lòng thử lại.');
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }
}

// Health & Mailer Mode
async function checkHealth() {
  try {
    const health = await api('/api/health');
    state.devInboxEnabled = Boolean(health.devInboxEnabled);
    $('open-inbox-btn').hidden = !state.devInboxEnabled;
    $('open-inbox-from-verify-btn').hidden = !state.devInboxEnabled;
    $('mailer-status-text').textContent = health.smtpConfigured
      ? 'Email: Đang sử dụng SMTP thật'
      : 'Email: Chế độ Hộp thư thử nghiệm (Dev Inbox)';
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
  $('auth-logged-out').hidden = loggedIn;
  $('auth-logged-in').hidden = !loggedIn;
  $('hero-auth-btn').hidden = loggedIn;

  if (loggedIn) {
    $('user-display-name').textContent = state.user.fullName;
    $('user-avatar-initial').textContent = state.user.fullName.charAt(0).toUpperCase();
  } else {
    $('my-tickets-count').hidden = true;
  }
}

// Views
function switchView(view) {
  state.activeView = view;
  const isEvents = view === 'events';
  $('events-section').hidden = !isEvents;
  $('hero-section').hidden = !isEvents;
  $('tickets-section').hidden = isEvents;

  $('nav-events-btn').classList.toggle('active', isEvents);
  $('nav-tickets-btn').classList.toggle('active', !isEvents);

  if (!isEvents) {
    renderMyTickets();
  }
}

// Events
async function loadEvents() {
  const data = await api('/api/events');
  state.events = data.events || [];
  renderEvents();
}

function renderEvents() {
  const grid = $('events-grid');
  const filtered =
    state.activeCategory === 'all'
      ? state.events
      : state.events.filter((e) => e.category === state.activeCategory);

  grid.innerHTML = filtered
    .map((evt) => {
      const minPrice = Math.min(...evt.tiers.map((t) => t.price));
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
              <button type="button" class="btn btn-primary btn-sm book-event-btn" data-event-id="${escapeHtml(evt.id)}" id="book-btn-${escapeHtml(evt.id)}">
                Đăng ký vé
              </button>
            </div>
          </div>
        </article>
      `;
    })
    .join('');

  grid.querySelectorAll('.book-event-btn').forEach((btn) => {
    btn.addEventListener('click', () => handleBookClick(btn.dataset.eventId));
  });
}

function handleBookClick(eventId) {
  if (!state.user) {
    state.pendingEventIdAfterAuth = eventId;
    openAuthModal('login', 'Vui lòng đăng nhập tài khoản đã xác thực email để tiếp tục đăng ký vé.');
    return;
  }
  openBookingModal(eventId);
}

// Auth Modal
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
}

function setAuthView(view) {
  const isVerify = view === 'verify';
  $('auth-tabs').hidden = isVerify;
  $('login-form').hidden = view !== 'login';
  $('register-form').hidden = view !== 'register';
  $('verify-form').hidden = !isVerify;

  $('tab-login-btn').classList.toggle('active', view === 'login');
  $('tab-register-btn').classList.toggle('active', view === 'register');
}

function startResendCooldown(seconds = 20) {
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
  renderAuthHeader();
  closeAuthModal();
  await loadMyBookings();

  if (state.pendingEventIdAfterAuth) {
    const evtId = state.pendingEventIdAfterAuth;
    state.pendingEventIdAfterAuth = null;
    openBookingModal(evtId);
  }
}

// Login submit
$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = $('login-error');
  errEl.hidden = true;

  const email = $('login-email').value.trim();
  const password = $('login-password').value;

  try {
    const data = await api('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password })
    });
    showToast(`Chào mừng ${data.user.fullName} quay trở lại!`);
    await onAuthSuccess(data.token, data.user);
  } catch (err) {
    if (err.data && err.data.requiresVerification) {
      state.pendingVerifyEmail = err.data.email;
      $('verify-email-display').textContent = err.data.email;
      setAuthView('verify');
      showToast('Tài khoản chưa xác thực email. Vui lòng nhập mã OTP.');
      return;
    }
    errEl.textContent = err.message;
    errEl.hidden = false;
  }
});

// Register submit
$('register-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = $('register-error');
  errEl.hidden = true;

  const fullName = $('reg-fullname').value.trim();
  const email = $('reg-email').value.trim();
  const password = $('reg-password').value;

  const btn = $('register-submit-btn');
  btn.disabled = true;
  btn.textContent = 'Đang gửi mã...';

  try {
    const data = await api('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ fullName, email, password })
    });
    state.pendingVerifyEmail = data.email;
    $('verify-email-display').textContent = data.email;
    $('verify-code-input').value = '';
    setAuthView('verify');
    startResendCooldown(20);
    if (state.devInboxEnabled) {
      $('inbox-badge').hidden = false;
    }
    showToast('Đã gửi mã xác thực 6 số về email của bạn!');
  } catch (err) {
    errEl.textContent = err.message;
    errEl.hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Đăng ký & Gửi mã xác thực';
  }
});

// Verify OTP submit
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
    showToast('Xác thực email thành công!');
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
    await api('/api/auth/resend-code', {
      method: 'POST',
      body: JSON.stringify({ email: state.pendingVerifyEmail })
    });
    startResendCooldown(20);
    if (state.devInboxEnabled) {
      $('inbox-badge').hidden = false;
    }
    showToast('Đã gửi lại mã xác thực mới.');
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
  const total = tier ? tier.price * qty : 0;
  $('booking-total-price').textContent = formatVnd(total);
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
    showToast(`Đặt vé thành công! Mã vé: ${data.booking.ticketCode}`);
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

// My Tickets
async function loadMyBookings() {
  if (!state.user) {
    state.bookings = [];
    return;
  }
  try {
    const data = await api('/api/bookings/my');
    state.bookings = data.bookings || [];
    const countEl = $('my-tickets-count');
    countEl.textContent = state.bookings.length;
    countEl.hidden = state.bookings.length === 0;
    if (state.activeView === 'tickets') {
      renderMyTickets();
    }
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
  if (state.bookings.length === 0) {
    empty.hidden = false;
    list.innerHTML = '';
    return;
  }

  empty.hidden = true;
  list.innerHTML = state.bookings
    .map(
      (b) => `
      <article class="ticket-card">
        <div class="ticket-top">
          <div>
            <span class="ticket-code">${escapeHtml(b.ticketCode)}</span>
          </div>
          <span class="ticket-status">Đã xác nhận</span>
        </div>
        <div>
          <h3 class="ticket-title">${escapeHtml(b.eventTitle)}</h3>
          <div class="ticket-details">
            <div><strong>Thời gian:</strong> ${escapeHtml(b.eventDate)} · ${escapeHtml(b.eventTime)}</div>
            <div><strong>Hạng vé:</strong> ${escapeHtml(b.tierName)} × ${b.quantity}</div>
            <div><strong>Người tham dự:</strong> ${escapeHtml(b.attendeeName)}</div>
            <div><strong>Tổng tiền:</strong> ${formatVnd(b.totalPrice)}</div>
          </div>
        </div>
        <div class="ticket-actions">
          <span style="font-size:0.82rem;color:var(--ink-subtle)">${escapeHtml(b.eventVenue)}</span>
          <button type="button" class="btn btn-danger-outline btn-sm cancel-booking-btn" data-booking-id="${escapeHtml(b.id)}">
            Hủy vé
          </button>
        </div>
      </article>
    `
    )
    .join('');

  list.querySelectorAll('.cancel-booking-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await api(`/api/bookings/${btn.dataset.bookingId}`, { method: 'DELETE' });
        showToast('Đã hủy vé thành công.');
        await loadEvents();
        await loadMyBookings();
      } catch (err) {
        showToast(err.message);
      }
    });
  });
}

// Dev Inbox
async function openDevInbox() {
  $('inbox-badge').hidden = true;
  $('inbox-modal').hidden = false;
  await refreshDevInbox();
}

async function refreshDevInbox() {
  const list = $('inbox-list');
  list.innerHTML = '<p style="color:var(--ink-muted)">Đang tải hộp thư...</p>';
  try {
    const data = await api('/api/dev/inbox');
    if (!data.emails || data.emails.length === 0) {
      list.innerHTML = '<p style="color:var(--ink-muted)">Chưa có email nào được gửi. Hãy thử đăng ký tài khoản mới.</p>';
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
          <div style="font-size:0.86rem;color:var(--ink-muted)">${escapeHtml(m.text)}</div>
          ${
            m.code
              ? `
            <div class="inbox-otp-bar">
              <span class="inbox-otp-code">${escapeHtml(m.code)}</span>
              <button type="button" class="btn btn-primary btn-sm use-otp-btn" data-otp="${escapeHtml(m.code)}" data-email="${escapeHtml(m.to)}">
                Điền mã này
              </button>
            </div>
          `
              : ''
          }
        </div>
      `
      )
      .join('');

    list.querySelectorAll('.use-otp-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const otp = btn.dataset.otp;
        const email = btn.dataset.email;
        $('inbox-modal').hidden = true;
        if (!state.pendingVerifyEmail) {
          state.pendingVerifyEmail = email;
          $('verify-email-display').textContent = email;
        }
        setAuthView('verify');
        $('auth-modal').hidden = false;
        $('verify-code-input').value = otp;
        showToast(`Đã điền mã ${otp}. Nhấn "Xác nhận mã & Đăng nhập" để hoàn tất.`);
      });
    });
  } catch (err) {
    list.innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
  }
}

// Event Listeners
$('nav-events-btn').addEventListener('click', () => switchView('events'));
$('nav-tickets-btn').addEventListener('click', () => switchView('tickets'));
$('back-to-events-btn').addEventListener('click', () => switchView('events'));
$('tickets-explore-btn').addEventListener('click', () => switchView('events'));
$('tickets-login-prompt-btn').addEventListener('click', () => openAuthModal('login'));

$('open-login-btn').addEventListener('click', () => openAuthModal('login'));
$('open-register-btn').addEventListener('click', () => openAuthModal('register'));
$('hero-auth-btn').addEventListener('click', () => openAuthModal('register'));
$('close-auth-modal').addEventListener('click', closeAuthModal);
$('tab-login-btn').addEventListener('click', () => setAuthView('login'));
$('tab-register-btn').addEventListener('click', () => setAuthView('register'));

$('close-booking-modal').addEventListener('click', () => {
  $('booking-modal').hidden = true;
});

$('open-inbox-btn').addEventListener('click', openDevInbox);
$('open-inbox-from-verify-btn').addEventListener('click', openDevInbox);
$('refresh-inbox-btn').addEventListener('click', refreshDevInbox);
$('close-inbox-modal').addEventListener('click', () => {
  $('inbox-modal').hidden = true;
});

$('logout-btn').addEventListener('click', () => {
  state.token = null;
  state.user = null;
  state.bookings = [];
  localStorage.removeItem('veviet_token');
  renderAuthHeader();
  if (state.activeView === 'tickets') {
    renderMyTickets();
  }
  showToast('Bạn đã đăng xuất.');
});

document.querySelectorAll('.filter-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.activeCategory = btn.dataset.category;
    document.querySelectorAll('.filter-btn').forEach((b) => b.classList.toggle('active', b === btn));
    renderEvents();
  });
});

// Init
(async function init() {
  await Promise.all([checkHealth(), loadEvents(), loadCurrentUser()]);
})();
