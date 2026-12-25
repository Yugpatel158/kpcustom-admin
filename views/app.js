const $ = (id) => document.getElementById(id);
const PAGE = document.body.dataset.page || 'overview';
const PREF_KEY = 'xyz_studio_prefs';
const ONE_TIME_SERVICE = 'DentingPainting';
const ONE_TIME_SERVICES = ['Wrap', 'Restoration', ONE_TIME_SERVICE];
const SERVICES_WITH_REQUIRED_TENURE = ['CeramicCoating', 'Coating', 'BoropheneCoating', 'PPF'];
const SERVICE_OPTIONS = {
  CeramicCoating: 'Ceramic Coating',
  Coating: 'Graphene Coating',
  BoropheneCoating: 'Borophene Coating',
  PPF: 'Paint Protection Film (PPF)',
  Wrap: 'Vinyl Wraps',
  Restoration: 'Restoration',
  [ONE_TIME_SERVICE]: 'Denting / Painting',
};
const LEGACY_SERVICE_NAMES = {
  Modification: 'Modification',
  BuffingPolishing: 'Buffing & Polishing',
  DeepCleaning: 'Deep Cleaning',
  AccidentalWorks: 'Accidental Works',
  PremiumWash: 'Premium Wash',
};
const SERVICE_DISPLAY_NAMES = {
  ...SERVICE_OPTIONS,
  ...LEGACY_SERVICE_NAMES,
};

let state = null;
let lastStateHash = '';
let prefsMigrationTried = false;
let serviceFilter = 'ALL';
let maintenanceStatusFilter = 'ALL';
let msgFilter = 'ALL';
let messageDateFilter = 'ALL';
let customerServiceFilter = 'ALL';
let customerTenureFilter = 'ALL';
let customerPage = 1;
const CUSTOMERS_PER_PAGE = 25;
let maintenancePage = 1;
const MAINTENANCE_PER_PAGE = 20;
let messagePage = 1;
const MESSAGES_PER_PAGE = 40;
let lastDataVersion = '';
let statusPollInFlight = false;
const searchDebounceTimers = {};
let noticeTimer = null;

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) =>
    ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[c])
  );

const DEFAULT_PREFS = { advisorName: 'Studio Admin', defaultYears: '3' };

function cleanPrefs(raw) {
  raw = raw && typeof raw === 'object' ? raw : {};
  return {
    advisorName: String(raw.advisorName || '').trim().slice(0, 40) || DEFAULT_PREFS.advisorName,
    defaultYears: ['3', '5'].includes(String(raw.defaultYears))
      ? String(raw.defaultYears)
      : DEFAULT_PREFS.defaultYears,
  };
}

// Source of truth = database (state.prefs), so every phone/tablet/PC shows the same values.
// localStorage is only a cache so the name does not flash on first paint.
function getPrefs() {
  if (state && state.prefs) return cleanPrefs(state.prefs);
  try {
    return cleanPrefs(JSON.parse(localStorage.getItem(PREF_KEY) || '{}'));
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

function cachePrefs(prefs) {
  try {
    localStorage.setItem(PREF_KEY, JSON.stringify(prefs));
  } catch {}
}

const CACHE_SHARED_KEY = 'kpcustom_cache_shared';
const CACHE_PAGE_PREFIX = 'kpcustom_cache_page_';

function saveCachedState(nextState) {
  if (!nextState || typeof sessionStorage === 'undefined') return;
  try {
    sessionStorage.setItem(
      CACHE_SHARED_KEY,
      JSON.stringify({
        status: nextState.status,
        qr: nextState.qr,
        qrGeneratedAt: nextState.qrGeneratedAt,
        account: nextState.account,
        lastError: nextState.lastError,
        workerOnline: nextState.workerOnline,
        prefs: nextState.prefs,
        notifications: nextState.notifications,
        storage: nextState.storage,
        environment: nextState.environment,
        database: nextState.database,
      })
    );
    const hasSearchOrFilter =
      (PAGE === 'customers' &&
        (Boolean($('customerSearch')?.value?.trim()) ||
          customerServiceFilter !== 'ALL' ||
          customerTenureFilter !== 'ALL' ||
          customerPage !== 1)) ||
      (PAGE === 'maintenance' &&
        (Boolean($('search')?.value?.trim()) ||
          serviceFilter !== 'ALL' ||
          maintenanceStatusFilter !== 'ALL' ||
          maintenancePage !== 1)) ||
      (PAGE === 'messages' &&
        (Boolean($('messageSearch')?.value?.trim()) ||
          msgFilter !== 'ALL' ||
          messageDateFilter !== 'ALL' ||
          messagePage !== 1));
    if (!hasSearchOrFilter) {
      sessionStorage.setItem(CACHE_PAGE_PREFIX + PAGE, JSON.stringify(nextState));
    }
  } catch {}
}

function hydrateCachedState() {
  if (typeof sessionStorage === 'undefined') return null;
  try {
    const sharedRaw = sessionStorage.getItem(CACHE_SHARED_KEY);
    const pageRaw = sessionStorage.getItem(CACHE_PAGE_PREFIX + PAGE);
    if (!sharedRaw && !pageRaw) return null;
    const shared = sharedRaw ? JSON.parse(sharedRaw) : {};
    const pageData = pageRaw ? JSON.parse(pageRaw) : {};
    return { ...pageData, ...shared };
  } catch {
    return null;
  }
}

function clearCachedState() {
  if (typeof sessionStorage === 'undefined') return;
  try {
    Object.keys(sessionStorage)
      .filter((k) => k === CACHE_SHARED_KEY || k.startsWith(CACHE_PAGE_PREFIX))
      .forEach((k) => sessionStorage.removeItem(k));
  } catch {}
}

const studioSelectRegistry = new WeakMap();
let activeStudioSelect = null;

function closeStudioSelect(restoreFocus = false) {
  if (!activeStudioSelect) return;
  const inst = activeStudioSelect;
  activeStudioSelect = null;
  inst.root.classList.remove('open');
  inst.trigger.setAttribute('aria-expanded', 'false');
  inst.menu.hidden = true;
  inst.backdrop.hidden = true;
  if (inst.menu.parentNode === document.body) {
    inst.root.append(inst.backdrop, inst.menu);
  }
  document.body.classList.remove('studio-select-modal-open');
  if (restoreFocus) inst.trigger.focus();
}

function syncStudioSelect(selectEl) {
  if (!selectEl) return;
  const inst = studioSelectRegistry.get(selectEl);
  if (!inst) return;

  const options = Array.from(selectEl.options);
  const selectedOpt = options.find((opt) => opt.value === selectEl.value) || options.find((opt) => opt.selected);
  const isPlaceholder = !selectedOpt || selectedOpt.disabled || selectedOpt.value === '';

  inst.labelEl.textContent = selectedOpt ? selectedOpt.textContent.trim() : 'Select an option';
  inst.trigger.classList.toggle('is-placeholder', isPlaceholder);
  inst.trigger.classList.toggle('is-invalid', selectEl.classList.contains('is-invalid'));

  const tagText = !isPlaceholder && selectedOpt?.dataset?.tag ? selectedOpt.dataset.tag : '';
  const tagTone = !isPlaceholder && selectedOpt?.dataset?.tone ? selectedOpt.dataset.tone : '';
  if (tagText) {
    inst.triggerTag.textContent = tagText;
    inst.triggerTag.dataset.tone = tagTone;
    inst.triggerTag.hidden = false;
  } else {
    inst.triggerTag.hidden = true;
    inst.triggerTag.textContent = '';
  }

  inst.list.innerHTML = options
    .filter((opt) => !(opt.disabled && opt.value === ''))
    .map((opt) => {
      const selected = opt.value === selectEl.value && opt.value !== '';
      const disabled = opt.disabled;
      const optTag = opt.dataset?.tag || '';
      const optTone = opt.dataset?.tone || '';
      return `
        <button
          type="button"
          class="studio-select-option${selected ? ' is-selected' : ''}"
          role="option"
          data-value="${esc(opt.value)}"
          aria-selected="${selected ? 'true' : 'false'}"
          ${disabled ? 'disabled' : ''}
        >
          <span class="studio-option-main">
            <span class="studio-option-label">${esc(opt.textContent.trim())}</span>
            ${optTag ? `<span class="studio-option-tag" data-tone="${esc(optTone)}">${esc(optTag)}</span>` : ''}
          </span>
          <span class="studio-option-radio" aria-hidden="true"></span>
        </button>
      `;
    })
    .join('');
}

function initStudioSelect(selectEl) {
  if (!selectEl || studioSelectRegistry.has(selectEl)) return;

  const title = selectEl.dataset.studioTitle || 'Select an option';
  const root = document.createElement('div');
  root.className = 'studio-select';

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'studio-select-trigger';
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');

  const labelWrap = document.createElement('span');
  labelWrap.className = 'studio-select-trigger-value';
  const labelEl = document.createElement('span');
  labelEl.className = 'studio-select-trigger-text';
  const triggerTag = document.createElement('span');
  triggerTag.className = 'studio-option-tag';
  triggerTag.hidden = true;
  labelWrap.append(labelEl, triggerTag);

  const chevron = document.createElement('span');
  chevron.className = 'studio-select-chevron';
  chevron.setAttribute('aria-hidden', 'true');
  chevron.innerHTML =
    '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="6 9 12 15 18 9"/></svg>';
  trigger.append(labelWrap, chevron);

  const backdrop = document.createElement('div');
  backdrop.className = 'studio-select-backdrop';
  backdrop.hidden = true;

  const menu = document.createElement('div');
  menu.className = 'studio-select-menu';
  menu.hidden = true;

  const head = document.createElement('div');
  head.className = 'studio-select-modal-head';
  head.innerHTML = `
    <strong>${esc(title)}</strong>
    <button type="button" class="studio-select-close" aria-label="Close options">&times;</button>
  `;

  const list = document.createElement('div');
  list.className = 'studio-select-options';
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', title);

  menu.append(head, list);
  root.append(trigger, backdrop, menu);

  selectEl.classList.add('studio-native-select');
  selectEl.tabIndex = -1;
  selectEl.setAttribute('aria-hidden', 'true');
  selectEl.insertAdjacentElement('afterend', root);

  const inst = { selectEl, root, trigger, labelEl, triggerTag, backdrop, menu, list };
  studioSelectRegistry.set(selectEl, inst);
  syncStudioSelect(selectEl);

  const openMenu = () => {
    if (activeStudioSelect && activeStudioSelect !== inst) {
      closeStudioSelect(false);
    }
    syncStudioSelect(selectEl);
    activeStudioSelect = inst;
    root.classList.add('open');
    trigger.setAttribute('aria-expanded', 'true');
    const isMobileModal = window.matchMedia && window.matchMedia('(max-width: 768px)').matches;
    if (isMobileModal) {
      document.body.append(backdrop, menu);
      document.body.classList.add('studio-select-modal-open');
    }
    backdrop.hidden = false;
    menu.hidden = false;
    const selectedBtn = list.querySelector('.studio-select-option.is-selected');
    selectedBtn?.scrollIntoView({ block: 'nearest' });
  };

  trigger.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (activeStudioSelect === inst) closeStudioSelect(false);
    else openMenu();
  });

  trigger.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (activeStudioSelect !== inst) openMenu();
    }
  });

  backdrop.addEventListener('click', () => closeStudioSelect(false));
  head.querySelector('.studio-select-close')?.addEventListener('click', () => closeStudioSelect(true));

  list.addEventListener('click', (e) => {
    const optBtn = e.target.closest('.studio-select-option');
    if (!optBtn || optBtn.disabled) return;
    const val = optBtn.dataset.value;
    selectEl.value = val;
    closeStudioSelect(true);
    selectEl.dispatchEvent(new Event('change', { bubbles: true }));
    syncStudioSelect(selectEl);
  });

  selectEl.addEventListener('change', () => syncStudioSelect(selectEl));
}

document.addEventListener('click', (e) => {
  if (
    activeStudioSelect &&
    !activeStudioSelect.root.contains(e.target) &&
    !activeStudioSelect.menu.contains(e.target)
  ) {
    closeStudioSelect(false);
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && activeStudioSelect) {
    e.stopImmediatePropagation();
    closeStudioSelect(true);
  }
});

document.querySelectorAll('select[data-studio-title]').forEach((el) => initStudioSelect(el));

async function savePrefs(prefs) {
  const clean = cleanPrefs(prefs);
  const res = await api('prefs', clean);
  const saved = cleanPrefs(res?.prefs || clean);
  if (state) state.prefs = saved;
  cachePrefs(saved);
  applyAdvisorUI();
  return saved;
}

function applyAdvisorUI() {
  const prefs = getPrefs();
  const initials = prefs.advisorName
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0].toUpperCase())
    .join('') || 'KP';

  if ($('sideAdvisorName')) $('sideAdvisorName').textContent = prefs.advisorName;
  if ($('sideAvatar')) $('sideAvatar').textContent = initials;
  if ($('profileAvatarLg')) $('profileAvatarLg').textContent = initials;
  if ($('profileDisplayHeading')) $('profileDisplayHeading').textContent = prefs.advisorName;
}

function setNotice(message = '', type = 'error', targetId = 'notice') {
  const el = $(targetId);
  if (!el) return;
  if (noticeTimer) {
    clearTimeout(noticeTimer);
    noticeTimer = null;
  }
  if (!message) {
    el.textContent = '';
    el.removeAttribute('data-type');
    return;
  }
  el.dataset.type = type;
  el.textContent = message;
  if (type === 'success' || type === 'info') {
    noticeTimer = setTimeout(() => {
      el.textContent = '';
      el.removeAttribute('data-type');
    }, 4500);
  }
}

async function api(url, body) {
  const options =
    body === undefined
      ? {
          credentials: 'same-origin',
          headers: { 'X-KP-Request': '1' },
        }
      : {
          method: 'POST',
          credentials: 'same-origin',
          headers: {
            'Content-Type': 'application/json',
            'X-KP-Request': '1',
          },
          body: JSON.stringify(body),
        };

  const r = await fetch('/api/' + url, options);
  if (r.status === 401) {
    const nextPath = location.pathname === '/' ? '' : '?next=' + encodeURIComponent(location.pathname);
    location.replace('/' + nextPath);
    const authErr = new Error('Session expired. Please sign in again.');
    authErr.status = 401;
    throw authErr;
  }
  if (!r.ok) {
    const err = await r.json().catch(() => ({}));
    const reqErr = new Error(err.error || `Request failed (${r.status})`);
    reqErr.status = r.status;
    throw reqErr;
  }
  return r.json();
}

function askConfirm({ title, message, confirmLabel = 'Confirm', danger = false }) {
  return new Promise((resolve) => {
    const modal = $('confirmModal');
    if (!modal) {
      resolve(window.confirm(message));
      return;
    }
    const titleEl = $('modalTitle');
    const msgEl = $('modalMessage');
    const okBtn = $('modalConfirm');
    const cancelBtn = $('modalCancel');

    titleEl.textContent = title;
    msgEl.textContent = message;
    okBtn.textContent = confirmLabel;
    okBtn.className = danger ? 'ghost-danger' : 'btn-primary';
    modal.hidden = false;

    const cleanup = (result) => {
      modal.hidden = true;
      okBtn.removeEventListener('click', onOk);
      cancelBtn.removeEventListener('click', onCancel);
      modal.removeEventListener('click', onBackdrop);
      document.removeEventListener('keydown', onKey);
      resolve(result);
    };

    const onOk = () => cleanup(true);
    const onCancel = () => cleanup(false);
    const onBackdrop = (e) => {
      if (e.target === modal) cleanup(false);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') cleanup(false);
    };

    okBtn.addEventListener('click', onOk);
    cancelBtn.addEventListener('click', onCancel);
    modal.addEventListener('click', onBackdrop);
    document.addEventListener('keydown', onKey);
  });
}

function getStatusMeta(statusText) {
  const s = String(statusText || 'Disconnected');
  if (s === 'Connected') {
    return { tone: 'connected', pillClass: 'sent', pillLabel: 'Live', shortLabel: 'Live' };
  }
  if (s === 'Starting' || s === 'Scan QR' || s === 'Syncing session') {
    const pillLabel =
      s === 'Scan QR'
        ? 'Awaiting Scan'
        : s === 'Syncing session'
        ? 'Syncing'
        : 'Initializing';
    return { tone: 'pending', pillClass: 'pending', pillLabel, shortLabel: pillLabel };
  }
  if (s.includes('failed')) {
    return { tone: 'error', pillClass: 'review', pillLabel: 'Attention', shortLabel: 'Attention' };
  }
  if (s === 'Worker offline' || s.includes('Desktop worker')) {
    return { tone: 'idle', pillClass: 'cancelled', pillLabel: 'Worker Offline', shortLabel: 'Worker Offline' };
  }
  return { tone: 'idle', pillClass: 'cancelled', pillLabel: 'Offline', shortLabel: s };
}

function todayIST() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function dateIST(value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

function formatMessageTimestamp(value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return 'Sent time unavailable';
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}

function yesterdayIST() {
  return addDaysToISTDate(-1);
}

function addDaysToISTDate(days) {
  const date = new Date(`${todayIST()}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function getQueueMessages() {
  const today = todayIST();
  return (state?.messages || []).filter(
    (m) => ['sent', 'sending', 'review'].includes(m.status) || String(m.due || '') <= today
  );
}

function shiftISODate(value, days) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return '';
  const date = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) return '';
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function formatNotificationDate(value) {
  const date = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(date.getTime())) return value;
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(date);
}

function getHeaderNotifications() {
  if (Array.isArray(state?.notifications)) {
    return state.notifications;
  }
  const today = todayIST();
  const messages = state?.messages || [];
  const notifications = [];

  (state?.jobs || []).forEach((job) => {
    (job.maintenance || []).forEach((visit) => {
      if (visit.completed || !visit.due) return;

      if (visit.due === today) {
        notifications.push({
          id: `due:${job.id}:${visit.due}`,
          priority: 0,
          title: 'Maintenance due today',
          detail: `${job.name} · ${job.vehicle}`,
          time: formatNotificationDate(visit.due),
          read: false,
        });
      }

      const reminderDate = shiftISODate(visit.due, -7);
      if (!reminderDate || visit.due < today) return;
      const sentReminder = messages.find(
        (message) =>
          message.jobId === job.id &&
          message.status === 'sent' &&
          message.due === reminderDate &&
          /Annual Maintenance Reminder/i.test(String(message.text || '')) &&
          message.sentAt &&
          dateIST(message.sentAt) <= today
      );
      if (!sentReminder) return;

      notifications.push({
        id: `rem:${job.id}:${visit.due}`,
        priority: 1,
        title: '7-day reminder sent',
        detail: `${job.name} · ${job.vehicle} — Visit due ${formatNotificationDate(visit.due)}`,
        time: formatMessageTimestamp(sentReminder.sentAt),
        read: false,
      });
    });
  });

  return notifications.sort((a, b) => a.priority - b.priority);
}

async function handleNotificationAction(actionType, id = '') {
  if (!state) return;
  const current = Array.isArray(state.notifications) ? state.notifications.slice() : getHeaderNotifications();
  if (actionType === 'read') {
    state.notifications = current.map((n) => (n.id === id ? { ...n, read: true } : n));
  } else if (actionType === 'read_all') {
    state.notifications = current.map((n) => ({ ...n, read: true }));
  } else if (actionType === 'delete') {
    state.notifications = current.filter((n) => n.id !== id);
  } else if (actionType === 'clear_all') {
    state.notifications = [];
  }
  saveCachedState(state);
  updateSharedHeader();

  try {
    const res = await api('notifications/action', id ? { action: actionType, id } : { action: actionType });
    if (Array.isArray(res?.notifications)) {
      state.notifications = res.notifications;
      saveCachedState(state);
      updateSharedHeader();
    }
  } catch (err) {
    setNotice(err?.message || 'Unable to update notification.', 'error');
  }
}

function updateSharedHeader() {
  if (!state) return;

  const topbarRight = document.querySelector('.topbar-right');
  if (topbarRight && !$('headerNotifications')) {
    topbarRight.insertAdjacentHTML(
      'beforeend',
      `<div id="headerNotifications" class="header-notifications">
        <button id="notificationToggle" type="button" class="notification-toggle" aria-label="Open notifications" aria-expanded="false" aria-controls="notificationPanel">
          <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
            <path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9"/>
            <path d="M10 21h4"/>
          </svg>
          <span id="notificationCount" class="notification-count" hidden></span>
        </button>
        <div id="notificationPanel" class="notification-panel" hidden>
          <div class="notification-panel-head">
            <div class="notification-head-title">
              <strong>Notifications</strong>
              <span id="notificationSummary"></span>
            </div>
            <div id="notificationBulkActions" class="notification-panel-actions"></div>
          </div>
          <div id="notificationList" class="notification-list" aria-live="polite"></div>
        </div>
      </div>`
    );

    $('notificationPanel')?.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-notif-action]');
      if (!btn) return;
      event.preventDefault();
      event.stopPropagation();
      const actionType = btn.dataset.notifAction;
      const id = btn.dataset.notifId || '';
      handleNotificationAction(actionType, id);
    });
  }

  const meta = getStatusMeta(state.status);
  if ($('headerWaPill')) {
    $('headerWaPill').dataset.tone = meta.tone;
    const accLabel =
      state.status === 'Connected' && (state.account?.name || state.account?.phone)
        ? ` — ${[state.account?.name, state.account?.phone ? formatPhoneDisplay(state.account.phone) : ''].filter(Boolean).join(' · ')}`
        : '';
    $('headerWaPill').title = `WhatsApp: ${state.status}${accLabel}`;
  }
  if ($('headerWaText')) {
    const label = esc(meta.shortLabel || state.status);
    $('headerWaText').innerHTML = `<span class="wa-pill-prefix">WhatsApp: </span>${label}`;
  }

  const notifications = getHeaderNotifications();
  const unreadCount = notifications.filter((n) => !n.read).length;
  const count = $('notificationCount');
  const toggle = $('notificationToggle');
  const summary = $('notificationSummary');
  const bulk = $('notificationBulkActions');
  const list = $('notificationList');
  if (count && toggle && summary && list) {
    count.hidden = !unreadCount;
    count.textContent = unreadCount > 9 ? '9+' : String(unreadCount);
    toggle.setAttribute(
      'aria-label',
      unreadCount
        ? `Open notifications, ${unreadCount} unread`
        : notifications.length
        ? 'Open notifications, all read'
        : 'Open notifications'
    );
    summary.textContent = unreadCount
      ? `${unreadCount} unread`
      : notifications.length
      ? `${notifications.length} read`
      : 'All caught up';

    if (bulk) {
      bulk.innerHTML = notifications.length
        ? `
            ${unreadCount ? '<button type="button" class="notification-head-btn" data-notif-action="read_all">Mark all read</button>' : ''}
            <button type="button" class="notification-head-btn is-danger" data-notif-action="clear_all">Delete all</button>
          `
        : '';
    }

    list.innerHTML = notifications.length
      ? notifications
          .slice(0, 12)
          .map(
            (notification) => `
              <div class="header-notification-item${notification.read ? ' is-read' : ''}">
                <a class="header-notification-link" href="/maintenance">
                  <span class="notification-item-dot" aria-hidden="true"></span>
                  <span class="notification-item-copy">
                    <strong>${esc(notification.title)}</strong>
                    <span>${esc(notification.detail)}</span>
                    <small>${esc(notification.time)}</small>
                  </span>
                </a>
              </div>
            `
          )
          .join('')
      : `<p class="notification-empty">No upcoming reminders or visits due today.</p>`;
  }
}

document.addEventListener('click', (event) => {
  const panel = $('notificationPanel');
  const toggle = event.target.closest('#notificationToggle');
  if (!panel) return;

  if (toggle) {
    panel.hidden = !panel.hidden;
    toggle.setAttribute('aria-expanded', String(!panel.hidden));
    return;
  }

  if (!panel.contains(event.target)) {
    panel.hidden = true;
    $('notificationToggle')?.setAttribute('aria-expanded', 'false');
  }
});

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  const panel = $('notificationPanel');
  if (!panel || panel.hidden) return;
  panel.hidden = true;
  $('notificationToggle')?.setAttribute('aria-expanded', 'false');
  $('notificationToggle')?.focus();
});

/* =========================================================
   PAGE RENDERERS
   ========================================================= */
function getThisWeekRangeIST() {
  const today = todayIST();
  const base = new Date(today + 'T00:00:00Z');
  const dayOfWeek = base.getUTCDay();
  const diffToMon = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
  const start = new Date(base);
  start.setUTCDate(base.getUTCDate() + diffToMon);
  const end = new Date(start);
  end.setUTCDate(start.getUTCDate() + 6);
  return {
    start: start.toISOString().slice(0, 10),
    end: end.toISOString().slice(0, 10),
  };
}

function renderOverview() {
  const ov = state?.overview;
  const jobs = state.jobs || [];
  const messages = getQueueMessages();
  const jobStats = state?.stats?.jobs;
  const msgStats = state?.stats?.messages;

  const totalCustomers = jobStats ? jobStats.total : jobs.length;
  const pendingCount = msgStats ? msgStats.queuePending : messages.filter((m) => m.status === 'pending').length;
  const sentCount = msgStats ? msgStats.queueSent : messages.filter((m) => m.status === 'sent').length;
  const reviewCount = msgStats ? msgStats.queueReview : messages.filter((m) => m.status === 'review').length;

  const week = ov?.week || getThisWeekRangeIST();
  const weekVisits = ov?.weekVisits
    ? ov.weekVisits
    : (() => {
        const list = [];
        jobs.forEach((j) => {
          (j.maintenance || []).forEach((m, idx) => {
            if (m.due >= week.start && m.due <= week.end) {
              list.push({ job: j, milestone: m, yearNum: idx + 1 });
            }
          });
        });
        list.sort((a, b) => String(a.milestone.due).localeCompare(String(b.milestone.due)));
        return list;
      })();

  const weekTotal = ov ? ov.weekTotal : weekVisits.length;
  const weekPending = ov ? ov.weekPending : weekVisits.filter((v) => !v.milestone.completed).length;
  const weekDone = ov ? ov.weekDone : weekTotal - weekPending;

  const ppfCount = jobStats ? jobStats.ppf : jobs.filter((j) => j.service === 'PPF').length;
  const wrapCount = jobStats ? jobStats.wrap : jobs.filter((j) => j.service === 'Wrap').length;
  const coatCount = jobStats
    ? (jobStats.coatings ?? jobStats.coat)
    : jobs.filter((j) => ['CeramicCoating', 'Coating', 'BoropheneCoating'].includes(j.service)).length;
  const oneTimeCount = jobStats ? jobStats.oneTime : jobs.filter((j) => Number(j.years) === 0).length;
  const otherTenuredCount = jobStats
    ? jobStats.otherTenured
    : jobs.filter((j) => !SERVICES_WITH_REQUIRED_TENURE.includes(j.service) && Number(j.years) > 0).length;

  if ($('weekRangeLabel')) {
    $('weekRangeLabel').textContent = `Inspections due between ${week.start} and ${week.end} (${weekTotal} total · ${weekPending} pending).`;
  }

  if ($('stats')) {
    $('stats').innerHTML = `
      <div class="stat-card">
        <div class="stat-top">
          <span class="stat-label">Service records</span>
          <span class="stat-icon" aria-hidden="true">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2L20 6v6c0 5.2-3.4 9.2-8 10-4.6-.8-8-4.8-8-10V6l8-4z"/></svg>
          </span>
        </div>
        <div class="stat-value">${totalCustomers}</div>
        <div class="stat-foot">${ppfCount} PPF · ${coatCount} Coatings · ${wrapCount} Wraps · ${oneTimeCount} one-time</div>
      </div>

      <div class="stat-card">
        <div class="stat-top">
          <span class="stat-label">Pending messages</span>
          <span class="stat-icon amber" aria-hidden="true">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
          </span>
        </div>
        <div class="stat-value">${pendingCount}</div>
        <div class="stat-foot">${reviewCount ? `${reviewCount} need manual review` : 'Due today in WhatsApp queue'}</div>
      </div>

      <div class="stat-card">
        <div class="stat-top">
          <span class="stat-label">Sent messages</span>
          <span class="stat-icon emerald" aria-hidden="true">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"/></svg>
          </span>
        </div>
        <div class="stat-value">${sentCount}</div>
        <div class="stat-foot">Delivered via studio WhatsApp</div>
      </div>

      <div class="stat-card">
        <div class="stat-top">
          <span class="stat-label">This week maintenance</span>
          <span class="stat-icon sky" aria-hidden="true">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>
          </span>
        </div>
        <div class="stat-value">${weekTotal}</div>
        <div class="stat-foot">${weekPending} pending · ${weekDone} completed (${week.start.slice(5)} to ${week.end.slice(5)})</div>
      </div>
    `;
  }

  if ($('overviewWeekMaintenance')) {
    $('overviewWeekMaintenance').innerHTML = weekVisits.length
      ? weekVisits
          .map(
            ({ job: j, milestone: m, yearNum }) => `
            <article class="record-card" style="padding:16px 20px;">
              <div class="record-head" style="margin-bottom:0; align-items:center;">
                <div>
                  <h3 class="record-title" style="font-size:19px;">${esc(j.name || j.company_name || 'Customer')} · ${esc(j.vehicle || 'Vehicle')}</h3>
                  <div class="record-meta">
                    ${j.plate ? `<span class="plate-badge">${esc(j.plate)}</span>` : ''}
                    ${j.service ? `<span class="service-badge" data-service="${esc(j.service)}">${esc(SERVICE_DISPLAY_NAMES[j.service] || j.service)}</span>` : ''}
                    <span class="mono-meta">Due ${esc(m.due)} · Year ${yearNum}</span>
                  </div>
                </div>
                ${
                  m.completed
                    ? `<span class="milestone-done-pill">
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6"><polyline points="20 6 9 17 4 12"/></svg>
                        Completed
                       </span>`
                    : `<button type="button" class="secondary sm" data-action="complete" data-id="${esc(j.id)}" data-due="${esc(m.due)}">Mark complete</button>`
                }
              </div>
            </article>
          `
          )
          .join('')
      : `<div class="empty-state"><strong>No maintenance services due this week</strong><span>Scheduled visits falling between ${esc(week.start)} and ${esc(week.end)} will appear here.</span></div>`;
  }

  if ($('overviewJobs')) {
    const latest = ov?.latestJobs ? ov.latestJobs : jobs.slice(-3).reverse();
    $('overviewJobs').innerHTML = latest.length
      ? latest
          .map((j) => {
            const done = (j.maintenance || []).filter((m) => m.completed).length;
            const total = (j.maintenance || []).length;
            return `
              <article class="record-card">
                <div class="record-head" style="margin-bottom:6px;">
                  <div>
                    <h3 class="record-title">${esc(j.name || j.company_name || 'Customer')}${j.vehicle ? ` · ${esc(j.vehicle)}` : ''}</h3>
                    <div class="record-meta">
                      ${j.plate ? `<span class="plate-badge">${esc(j.plate)}</span>` : ''}
                      <span>${done}/${total} visits done</span>
                    </div>
                  </div>
                  ${j.service ? `<span class="service-badge" data-service="${esc(j.service)}">${esc(SERVICE_DISPLAY_NAMES[j.service] || j.service)}</span>` : ''}
                </div>
              </article>
            `;
          })
          .join('')
      : `<div class="empty-state"><strong>No vehicles registered yet</strong><span>Use Add Customer to onboard your first bay job.</span></div>`;
  }

  if ($('overviewMessages')) {
    const latestMsgs = ov?.latestMessages ? ov.latestMessages : messages.slice(-3).reverse();
    $('overviewMessages').innerHTML = latestMsgs.length
      ? latestMsgs
          .map((m) => {
            const statusClass = ['sent', 'pending', 'sending', 'review', 'cancelled'].includes(m.status)
              ? m.status
              : 'cancelled';
            return `
              <article class="message-card">
                <div class="message-head">
                  <span class="status-pill ${statusClass}">${esc(m.status)}</span>
                  <span class="mono-meta">Due ${esc(m.due)}</span>
                </div>
                <p class="message-text">${esc(m.text)}</p>
              </article>
            `;
          })
          .join('')
      : `<div class="empty-state"><strong>No notifications queued</strong><span>Confirmations and annual reminders appear here.</span></div>`;
  }
}

const SERVICE_FULL_NAMES = {
  ...SERVICE_DISPLAY_NAMES,
  Wrap: 'Vinyl Wraps (one-time service)',
  Restoration: 'Restoration (one-time service)',
  [ONE_TIME_SERVICE]: 'Denting / Painting (one-time service)',
};

const DEFAULT_MAINT_WORK = {
  CeramicCoating: 'Ceramic coating gloss check, decontamination wash & SiO2 topper',
  Coating: 'Graphene coating gloss check, decontamination wash & SiO2 topper',
  BoropheneCoating: 'Borophene coating gloss check, decontamination wash & hydrophobic topper',
  PPF: 'PPF edge & seam inspection, pH-neutral wash & hydrophobic top-coat',
};

function askWorkDetails(job, { due = '', existingEntry = null, additional = false } = {}) {
  return new Promise((resolve) => {
    const modal = $('completeModal');
    const form = $('completeForm');
    const cancelBtn = $('completeCancel');
    const defaultWork =
      DEFAULT_MAINT_WORK[job?.service] || 'Annual studio inspection & care completed';
    if (!modal || !form) {
      resolve({
        ...(due ? { due } : {}),
        ...(additional && existingEntry?.id ? { workId: existingEntry.id } : {}),
        workDone: existingEntry?.workDone || defaultWork,
        completedBy: existingEntry?.completedBy || getPrefs().advisorName,
        completedDate: existingEntry?.completedDate || todayIST(),
      });
      return;
    }

    $('completeModalSubtitle').textContent = `${job.name} · ${job.vehicle} (${job.plate})${
      due ? ` — Due ${due}` : ' — Additional vehicle work'
    }`;
    $('completeModalTitle').textContent = existingEntry
      ? additional
        ? 'Edit additional work'
        : 'Edit maintenance details'
      : additional
      ? 'Add additional work'
      : 'Record maintenance done';
    $('completeForm').querySelector('[type="submit"]').textContent = existingEntry
      ? 'Save changes'
      : additional
      ? 'Add work'
      : 'Save as done';
    $('completeWorkDone').value = existingEntry?.workDone || defaultWork;
    $('completeBy').value = existingEntry?.completedBy || getPrefs().advisorName;
    $('completeDate').value = existingEntry?.completedDate || todayIST();
    modal.hidden = false;

    const cleanup = (result) => {
      modal.hidden = true;
      form.removeEventListener('submit', onSubmit);
      cancelBtn.removeEventListener('click', onCancel);
      modal.removeEventListener('click', onBackdrop);
      document.removeEventListener('keydown', onKey);
      resolve(result);
    };

    const onSubmit = (e) => {
      e.preventDefault();
      const workDone = $('completeWorkDone').value.trim();
      const completedBy = $('completeBy').value.trim();
      const completedDate = $('completeDate').value;
      if (!workDone || !completedBy || !completedDate) return;
      cleanup({
        ...(due ? { due } : {}),
        ...(additional && existingEntry?.id ? { workId: existingEntry.id } : {}),
        workDone,
        completedBy,
        completedDate,
      });
    };
    const onCancel = () => cleanup(null);
    const onBackdrop = (e) => {
      if (e.target === modal) cleanup(null);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') cleanup(null);
    };

    form.addEventListener('submit', onSubmit);
    cancelBtn.addEventListener('click', onCancel);
    modal.addEventListener('click', onBackdrop);
    document.addEventListener('keydown', onKey);
  });
}

function renderMaintenance() {
  const container = $('jobs');
  if (!container) return;

  const isServerPaged = Boolean(state?.pagination);
  const metaEl = $('maintenanceCountMeta');
  const pagEl = $('maintenancePagination');
  const totalScheduled = state?.stats?.jobs
    ? Math.max(0, (state.stats.jobs.total || 0) - (state.stats.jobs.oneTime || 0))
    : (state.jobs || []).filter((job) => Number(job.years) > 0).length;

  let ordered;
  let totalFiltered;
  let totalPages;
  let pageItems;
  let startNum;
  let endNum;

  if (isServerPaged) {
    pageItems = state.jobs || [];
    totalFiltered = state.pagination.total || 0;
    totalPages = state.pagination.totalPages || 1;
    maintenancePage = state.pagination.page || 1;
    startNum = totalFiltered ? (maintenancePage - 1) * state.pagination.limit + 1 : 0;
    endNum = totalFiltered ? startNum + pageItems.length - 1 : 0;
  } else {
    const scheduledJobs = (state.jobs || []).filter((job) => Number(job.years) > 0);
    const q = ($('search')?.value || '').trim().toLowerCase();
    const filtered = scheduledJobs.filter((j) => {
      const matchesQuery =
        !q || [j.name, j.vehicle, j.plate, j.phone, formatPhoneDisplay(j.phone)].join(' ').toLowerCase().includes(q);
      const matchesService = serviceFilter === 'ALL' || j.service === serviceFilter;
      const list = j.maintenance || [];
      const matchesStatus =
        maintenanceStatusFilter === 'ALL' ||
        (maintenanceStatusFilter === 'COMPLETED' && list.some((m) => m.completed)) ||
        (maintenanceStatusFilter === 'PENDING' && list.some((m) => !m.completed));
      return matchesQuery && matchesService && matchesStatus;
    });
    ordered = filtered.slice().reverse();
    totalFiltered = ordered.length;
    totalPages = Math.max(1, Math.ceil(totalFiltered / MAINTENANCE_PER_PAGE));
    if (maintenancePage > totalPages) maintenancePage = totalPages;
    if (maintenancePage < 1) maintenancePage = 1;
    const startIdx = (maintenancePage - 1) * MAINTENANCE_PER_PAGE;
    pageItems = ordered.slice(startIdx, startIdx + MAINTENANCE_PER_PAGE);
    startNum = totalFiltered ? startIdx + 1 : 0;
    endNum = startIdx + pageItems.length;
  }

  if (!pageItems.length) {
    if (metaEl) {
      metaEl.innerHTML = `<span>Showing <strong>0</strong> of <strong>${totalScheduled}</strong> scheduled care records</span>`;
    }
    if (pagEl) {
      pagEl.hidden = true;
      pagEl.innerHTML = '';
    }
    container.innerHTML = `
      <div class="empty-state">
        <strong>${totalScheduled ? 'No matching maintenance records found' : (state?.stats?.jobs?.total || (state.jobs || []).length) ? 'No scheduled maintenance records' : 'No vehicle records yet'}</strong>
        <span>${totalScheduled ? 'Try adjusting your search query, service, or completion filter.' : (state?.stats?.jobs?.total || (state.jobs || []).length) ? 'One-time services and vehicles without an annual tenure are available in Customers and do not receive maintenance reminders.' : 'Register a completed detailing job on the Add Customer page.'}</span>
      </div>
    `;
    return;
  }

  if (metaEl) {
    metaEl.innerHTML = `
      <span>Showing <strong>${startNum}–${endNum}</strong> of <strong>${totalFiltered}</strong> care record${totalFiltered === 1 ? '' : 's'}${totalFiltered !== totalScheduled ? ` (filtered from ${totalScheduled})` : ''}</span>
      <span>Page <strong>${maintenancePage}</strong> of <strong>${totalPages}</strong> · ${MAINTENANCE_PER_PAGE} per page</span>
    `;
  }

  container.innerHTML = pageItems
    .map((j) => {
      const list = j.maintenance || [];
      const doneCount = list.filter((m) => m.completed).length;
      const pct = list.length ? Math.round((doneCount / list.length) * 100) : 0;
      const serviceFull = SERVICE_FULL_NAMES[j.service] || j.service;
      const workHistory = Array.isArray(j.workHistory) ? j.workHistory.slice().reverse() : [];
      const additionalWork = `
        <section class="vehicle-work-history" aria-label="Additional work history">
          <div class="vehicle-work-heading">
            <div>
              <strong>Additional work</strong>
              <span>Work logged outside scheduled maintenance</span>
            </div>
            <button type="button" class="secondary sm" data-action="add-work" data-id="${esc(j.id)}">Add work</button>
          </div>
          ${
            workHistory.length
              ? `<div class="vehicle-work-list">
                  ${workHistory
                    .map(
                      (entry) => `
                        <article class="vehicle-work-entry">
                          <div>
                            <strong>${esc(entry.workDone || 'Work performed')}</strong>
                            <span>${esc(entry.completedDate || 'Date not recorded')}${
                              entry.completedBy ? ` · By ${esc(entry.completedBy)}` : ''
                            }</span>
                          </div>
                          <button type="button" class="secondary sm" data-action="edit-extra-work" data-id="${esc(j.id)}" data-work-id="${esc(entry.id)}">Edit</button>
                        </article>
                      `
                    )
                    .join('')}
                 </div>`
              : `<p class="vehicle-work-empty">No additional work recorded.</p>`
          }
        </section>
      `;

      const visibleMilestones = list
        .map((m, idx) => ({ m, idx }))
        .filter(({ m }) => {
          if (maintenanceStatusFilter === 'COMPLETED') return m.completed;
          if (maintenanceStatusFilter === 'PENDING') return !m.completed;
          return true;
        });

      const milestones = visibleMilestones
        .map(
          ({ m, idx }) => `
          <div class="milestone-item ${m.completed ? 'done' : ''}">
            <div class="milestone-top">
              <div>
                <span class="milestone-date">${esc(m.due)}</span>
                <span class="milestone-tag">Year ${idx + 1} inspection</span>
              </div>
              ${
                m.completed
                  ? `<div class="milestone-actions">
                      <span class="milestone-done-pill">
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6"><polyline points="20 6 9 17 4 12"/></svg>
                        Done
                      </span>
                      <button type="button" class="secondary sm" data-action="edit-work" data-id="${esc(j.id)}" data-due="${esc(m.due)}">Edit work</button>
                     </div>`
                  : `<button type="button" class="secondary sm" data-action="complete" data-id="${esc(j.id)}" data-due="${esc(m.due)}">Mark complete</button>`
              }
            </div>
            ${
              m.completed
                ? `<div class="milestone-work-detail">
                    <span>${esc(m.workDone || DEFAULT_MAINT_WORK[j.service] || 'Annual studio inspection & care completed')}</span>
                    <span class="milestone-work-meta">
                      ${m.completedDate ? `Done on ${esc(m.completedDate)}` : 'Completed by studio'}
                      ${m.completedBy ? ` · By ${esc(m.completedBy)}` : ''}
                    </span>
                   </div>`
                : ''
            }
          </div>
        `
        )
        .join('');

      return `
        <article class="record-card">
          <div class="record-head">
            <div>
              <h3 class="record-title">${esc(j.name || j.company_name || 'Customer')}${j.company_name && j.name ? ` (${esc(j.company_name)})` : ''}${j.vehicle ? ` · ${esc(j.vehicle)}` : ''}</h3>
              <div class="record-meta">
                ${j.plate ? `<span class="plate-badge">${esc(j.plate)}</span>` : ''}
                <span>${j.years}-Year Care (${doneCount}/${list.length} done by us)</span>
                <span aria-hidden="true">·</span>
                <span class="mono-meta">${j.phone ? esc(formatPhoneDisplay(j.phone)) : 'Mobile not provided'}</span>
              </div>
            </div>
            ${j.service ? `<span class="service-badge" data-service="${esc(j.service)}">${esc(SERVICE_DISPLAY_NAMES[j.service] || j.service)}</span>` : ''}
          </div>

          <div class="studio-work-box">
            <strong>Initial Studio Work Done:</strong> ${esc(serviceFull)}
            ${j.date ? ` · Completed on <span class="mono-meta">${esc(j.date)}</span>` : ''}
            ${j.customMessage ? `<div style="margin-top:4px;"><strong>Studio Note:</strong> ${esc(j.customMessage)}</div>` : ''}
          </div>

          ${additionalWork}

          <div class="progress-track" aria-label="Care completion progress">
            <div class="progress-fill" style="width:${pct}%"></div>
          </div>

          <div class="maintenance-grid">${milestones}</div>

          <div class="record-foot">
            <span>${j.consent ? 'WhatsApp concierge notifications active' : 'Notifications opted out by customer'}</span>
            ${
              j.consent
                ? `<button type="button" class="ghost-danger sm" data-action="optout" data-id="${esc(j.id)}">Stop notifications</button>`
                : `<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                    <span class="status-pill cancelled">Opted out</span>
                    <button type="button" class="secondary sm" data-action="optin" data-id="${esc(j.id)}">Start notifications</button>
                   </div>`
            }
          </div>
        </article>
      `;
    })
    .join('');

  renderPaginationBar(pagEl, maintenancePage, totalPages, startNum, endNum, totalFiltered);
}

function renderWhatsAppPage() {
  if ($('status')) {
    const meta = getStatusMeta(state.status);
    $('status').textContent = state.status;
    if ($('waVault')) $('waVault').dataset.tone = meta.tone;
    if ($('waBadge')) {
      $('waBadge').className = `status-pill ${meta.pillClass}`;
      $('waBadge').textContent = meta.pillLabel;
    }
    const qrEl = $('qr');
    const qrStage = $('qrStage');
    const idleEl = $('waIdleState');
    const loadingEl = $('waLoadingState');
    const connectedEl = $('waConnectedState');
    const isWorkerOffline =
      state.workerOnline === false ||
      state.status === 'Worker offline' ||
      String(state.status || '').includes('Desktop worker');
    const isConnected = state.status === 'Connected';
    const isQr = state.status === 'Scan QR' && Boolean(state.qr);
    const isLoading =
      state.status === 'Starting' ||
      state.status === 'Syncing session' ||
      (state.status === 'Scan QR' && !state.qr);

    if (idleEl) idleEl.hidden = isConnected || isQr || isLoading;
    if (loadingEl) loadingEl.hidden = !isLoading;
    if (connectedEl) connectedEl.hidden = !isConnected;

    if (qrStage && qrEl) {
      if (isQr) {
        qrEl.src = state.qr;
        qrEl.hidden = false;
        qrStage.hidden = false;
        if ($('qrCountdown')) {
          const ageSec = state.qrGeneratedAt
            ? Math.max(0, Math.floor((Date.now() - Number(state.qrGeneratedAt)) / 1000))
            : 0;
          const remaining = Math.max(1, 58 - ageSec);
          $('qrCountdown').textContent = `Scan within ${remaining}s · refreshes automatically if expired`;
        }
      } else {
        qrEl.hidden = true;
        qrStage.hidden = true;
      }
    }

    if (isLoading && $('waLoadingTitle') && $('waLoadingCopy')) {
      if (state.status === 'Syncing session') {
        $('waLoadingTitle').textContent = 'Pairing verified — syncing device';
        $('waLoadingCopy').textContent = 'Loading studio WhatsApp chats and activating the concierge queue.';
      } else {
        $('waLoadingTitle').textContent = 'Initializing WhatsApp engine';
        $('waLoadingCopy').textContent = 'Preparing encrypted session handshake. Your QR code will appear shortly.';
      }
    }

    if (isConnected) {
      if ($('waAccountName')) {
        $('waAccountName').textContent = state.account?.name || 'Studio WhatsApp';
      }
      if ($('waAccountPhone')) {
        $('waAccountPhone').textContent = state.account?.phone
          ? formatPhoneDisplay(state.account.phone)
          : 'Number unavailable';
      }
    }

    if ($('waIdleSteps')) $('waIdleSteps').hidden = isWorkerOffline;
    if ($('waIdleTitle') && $('waIdleCopy')) {
      if (isWorkerOffline) {
        $('waIdleTitle').textContent = 'WhatsApp gateway unavailable';
        $('waIdleCopy').textContent =
          'Unable to reach the WhatsApp session store. Verify database connectivity and try again.';
      } else if (meta.tone === 'error') {
        $('waIdleTitle').textContent = 'WhatsApp pairing needs attention';
        $('waIdleCopy').textContent = 'The previous WhatsApp session could not be restored. Click Link WhatsApp via QR to scan a new QR code.';
      } else {
        $('waIdleTitle').textContent = 'Link your studio business phone';
        $('waIdleCopy').textContent =
          'Click Link WhatsApp via QR below, then scan the QR code from WhatsApp → Linked Devices.';
      }
    }

    if ($('waErrorBox')) {
      if (state.lastError && !isConnected) {
        $('waErrorBox').hidden = false;
        $('waErrorBox').textContent = state.lastError;
      } else {
        $('waErrorBox').hidden = true;
        $('waErrorBox').textContent = '';
      }
    }

    if ($('connect')) {
      $('connect').hidden = isConnected;
      $('connect').disabled = isConnected || isLoading || isQr || isWorkerOffline;
      $('connect').textContent = isQr
        ? 'Awaiting QR scan...'
        : isLoading
          ? 'Connecting...'
          : 'Link WhatsApp via QR';
    }
    if ($('disconnect')) {
      const showDisconnect = isConnected || isQr || isLoading;
      $('disconnect').hidden = !showDisconnect;
      $('disconnect').disabled = !showDisconnect || isWorkerOffline;
      $('disconnect').textContent = isConnected ? 'Disconnect WhatsApp' : 'Cancel pairing';
    }
  }
}

function renderMessageCards(messages) {
  const jobsById = new Map((state.jobs || []).map((job) => [job.id, job]));
  return messages
    .map((m) => {
      const canRetry = ['review', 'sending'].includes(m.status);
      const statusClass = ['sent', 'pending', 'sending', 'review', 'cancelled'].includes(m.status)
        ? m.status
        : 'cancelled';
      const job = jobsById.get(m.jobId);
      const phone = m.phone || job?.phone;
      const vehicle = job?.vehicle || m.vehicle;
      const timeLabel =
        m.status === 'sent'
          ? `Sent ${formatMessageTimestamp(m.sentAt)}`
          : `Due ${m.due || '—'}`;
      return `
        <article class="message-card">
          <div class="message-head">
            <div>
              <div class="message-recipient-line">
                <strong class="message-recipient">${esc(job?.name || m.customerName || job?.company_name || m.company_name || 'Customer')}</strong>
                ${(job?.company_name || m.company_name) && (job?.name || m.customerName) ? `<span class="cust-sub-cell">${esc(job?.company_name || m.company_name)}</span>` : ''}
                ${phone ? `<span class="mono-meta message-phone">${esc(formatPhoneDisplay(phone))}</span>` : ''}
              </div>
              <div class="message-meta">
                <span class="status-pill ${statusClass}">${esc(m.status || 'unknown')}</span>
                <span class="mono-meta">${esc(timeLabel)}</span>
                ${vehicle ? `<span class="mono-meta">${esc(vehicle)}</span>` : ''}
              </div>
            </div>
            ${
              canRetry
                ? `<button type="button" class="secondary sm" data-action="retry" data-id="${esc(m.id)}">Review / retry</button>`
                : ''
            }
          </div>
          <details class="message-content">
            <summary>
              <span class="message-open-label">View full message</span>
              <span class="message-close-label">Hide message</span>
            </summary>
            <p class="message-text">${esc(m.text || '')}</p>
          </details>
          ${m.error ? `<div class="message-error">${esc(m.error)}</div>` : ''}
        </article>
      `;
    })
    .join('');
}

function renderMessagesPage() {
  const isServerPaged = Boolean(state?.pagination);
  const msgStats = state?.stats?.messages;
  const allMessages = state.messages || [];
  const pendingHorizon = addDaysToISTDate(7);
  const visibleMessages = isServerPaged
    ? allMessages
    : allMessages.filter((message) => {
        if (message.status !== 'pending') return true;
        const due = String(message.due || '');
        return !/^\d{4}-\d{2}-\d{2}$/.test(due) || due <= pendingHorizon;
      });
  const totalVisible = msgStats ? msgStats.visibleTotal : visibleMessages.length;
  const sentCount = msgStats
    ? msgStats.visibleSent
    : visibleMessages.filter((message) => message.status === 'sent').length;
  const pendingCount = msgStats
    ? msgStats.visiblePending
    : visibleMessages.filter((message) => message.status === 'pending').length;
  const attentionCount = msgStats
    ? msgStats.visibleAttention
    : visibleMessages.filter((message) => ['sending', 'review'].includes(message.status)).length;
  const totalAllMessages = msgStats ? msgStats.total : allMessages.length;

  if ($('messageStats')) {
    $('messageStats').innerHTML = `
      <div class="stat-card">
        <div class="stat-top"><span class="stat-label">Messages in view</span></div>
        <div class="stat-value">${totalVisible}</div>
        <div class="stat-foot">Future pending beyond 7 days hidden</div>
      </div>
      <div class="stat-card">
        <div class="stat-top"><span class="stat-label">Sent</span></div>
        <div class="stat-value">${sentCount}</div>
        <div class="stat-foot">Successfully delivered</div>
      </div>
      <div class="stat-card">
        <div class="stat-top"><span class="stat-label">Pending</span></div>
        <div class="stat-value">${pendingCount}</div>
        <div class="stat-foot">Due now or within 7 days</div>
      </div>
      <div class="stat-card">
        <div class="stat-top"><span class="stat-label">Needs attention</span></div>
        <div class="stat-value">${attentionCount}</div>
        <div class="stat-foot">Sending or review required</div>
      </div>
    `;
  }

  const selectedSentDate =
    messageDateFilter === 'TODAY'
      ? todayIST()
      : messageDateFilter === 'YESTERDAY'
      ? yesterdayIST()
      : messageDateFilter === 'CUSTOM'
      ? $('messageSentDate')?.value || ''
      : '';

  let pageItems;
  let totalFiltered;
  let totalPages;
  let startNum;
  let endNum;

  if (isServerPaged) {
    pageItems = visibleMessages;
    totalFiltered = state.pagination.total || 0;
    totalPages = state.pagination.totalPages || 1;
    messagePage = state.pagination.page || 1;
    startNum = totalFiltered ? (messagePage - 1) * state.pagination.limit + 1 : 0;
    endNum = totalFiltered ? startNum + pageItems.length - 1 : 0;
  } else {
    const query = ($('messageSearch')?.value || '').trim().toLowerCase();
    const jobsById = new Map((state.jobs || []).map((job) => [job.id, job]));
    const filtered = visibleMessages
      .slice()
      .reverse()
      .filter((message) => {
        if (msgFilter !== 'ALL' && message.status !== msgFilter) return false;
        if (selectedSentDate && (!message.sentAt || dateIST(message.sentAt) !== selectedSentDate)) {
          return false;
        }
        if (!query) return true;
        const job = jobsById.get(message.jobId);
        return [
          message.text,
          message.phone,
          formatPhoneDisplay(message.phone || job?.phone),
          message.due,
          message.status,
          message.customerName,
          job?.name,
          job?.vehicle,
          job?.plate,
        ]
          .join(' ')
          .toLowerCase()
          .includes(query);
      });
    totalFiltered = filtered.length;
    totalPages = Math.max(1, Math.ceil(totalFiltered / MESSAGES_PER_PAGE));
    if (messagePage > totalPages) messagePage = totalPages;
    if (messagePage < 1) messagePage = 1;
    const startIdx = (messagePage - 1) * MESSAGES_PER_PAGE;
    pageItems = filtered.slice(startIdx, startIdx + MESSAGES_PER_PAGE);
    startNum = totalFiltered ? startIdx + 1 : 0;
    endNum = startIdx + pageItems.length;
  }

  const meta = $('messageCountMeta');
  const pagEl = $('messagesPagination');
  if (meta) {
    meta.innerHTML = pageItems.length
      ? `<span>Showing <strong>${startNum}–${endNum}</strong> of <strong>${totalFiltered}</strong> messages</span><span>Page <strong>${messagePage}</strong> of <strong>${totalPages}</strong> · ${MESSAGES_PER_PAGE} per page</span>`
      : `<span>Showing <strong>0</strong> of <strong>${totalVisible}</strong> messages</span>`;
  }
  const container = $('messages');
  if (!container) return;
  if (pageItems.length) {
    container.innerHTML = renderMessageCards(pageItems);
    renderPaginationBar(pagEl, messagePage, totalPages, startNum, endNum, totalFiltered);
    return;
  }
  if (pagEl) {
    pagEl.hidden = true;
    pagEl.innerHTML = '';
  }

  let emptyTitle = 'No messages yet';
  let emptyCopy = 'Customer confirmations and scheduled reminders will appear here.';
  if (totalAllMessages && !totalVisible) {
    emptyTitle = 'No messages due in the next 7 days';
    emptyCopy = 'Pending reminders scheduled further ahead remain queued and will appear here when they enter the 7-day window.';
  } else if (totalVisible && selectedSentDate) {
    emptyTitle = 'No messages sent on this date';
    emptyCopy = 'Choose another sent date or clear the date filter.';
  } else if (totalVisible) {
    emptyTitle = 'No matching messages';
    emptyCopy = 'Try another search or status filter.';
  }
  container.innerHTML = `<div class="empty-state"><strong>${emptyTitle}</strong><span>${emptyCopy}</span></div>`;
}

function renderProfilePage() {
  const sumEl = $('profileSummary');
  if (!sumEl) return;

  const jobStats = state?.stats?.jobs;
  const msgStats = state?.stats?.messages;
  const jobsCount = jobStats ? jobStats.total : (state.jobs || []).length;
  const messages = getQueueMessages();
  const sent = msgStats ? msgStats.queueSent : messages.filter((m) => m.status === 'sent').length;
  const pending = msgStats ? msgStats.queuePending : messages.filter((m) => m.status === 'pending').length;

  sumEl.innerHTML = `
    <div class="info-row"><span>Studio Brand</span><strong>KPCustom Detailing Studio</strong></div>
    <div class="info-row"><span>Timezone Schedule</span><strong>Asia/Kolkata (IST)</strong></div>
    <div class="info-row"><span>WhatsApp Status</span><strong>${esc(state.status)}</strong></div>
    <div class="info-row"><span>Total Protected Vehicles</span><strong>${jobsCount}</strong></div>
    <div class="info-row"><span>Messages Delivered / Pending</span><strong>${sent} sent · ${pending} pending</strong></div>
    <div class="info-row"><span>Data Persistence</span><strong>${esc(state.storage || 'MongoDB Atlas')}</strong></div>
  `;
}

function formatPhoneDisplay(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (/^91\d{10}$/.test(digits)) {
    return `+91 ${digits.slice(2)}`;
  }
  return digits ? `+${digits}` : '—';
}

function buildPageRange(current, total) {
  if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
  const pages = [1];
  const left = Math.max(2, current - 1);
  const right = Math.min(total - 1, current + 1);
  if (left > 2) pages.push('...');
  for (let i = left; i <= right; i++) pages.push(i);
  if (right < total - 1) pages.push('...');
  pages.push(total);
  return pages;
}

function renderPaginationBar(pagEl, currentPage, totalPages, startNum, endNum, totalItems) {
  if (!pagEl) return;
  if (totalPages <= 1) {
    pagEl.hidden = true;
    pagEl.innerHTML = '';
    return;
  }
  const range = buildPageRange(currentPage, totalPages);
  const buttons = range
    .map((item) =>
      item === '...'
        ? `<span class="page-ellipsis">…</span>`
        : `<button type="button" class="page-btn ${item === currentPage ? 'active' : ''}" data-page-num="${item}" ${item === currentPage ? 'aria-current="page"' : ''}>${item}</button>`
    )
    .join('');

  pagEl.hidden = false;
  pagEl.innerHTML = `
    <span class="pagination-info">Showing ${startNum}–${endNum} of ${totalItems}</span>
    <div class="pagination-controls">
      <button type="button" class="page-btn" data-page-num="${currentPage - 1}" ${currentPage === 1 ? 'disabled' : ''}>Prev</button>
      ${buttons}
      <button type="button" class="page-btn" data-page-num="${currentPage + 1}" ${currentPage === totalPages ? 'disabled' : ''}>Next</button>
    </div>
  `;
}

function renderCustomers() {
  const container = $('customersDirectory');
  if (!container) return;

  const SERVICE_NAMES = {
    ...SERVICE_DISPLAY_NAMES,
    Wrap: 'One-time Vinyl Wraps',
    Restoration: 'One-time Restoration',
    [ONE_TIME_SERVICE]: 'One-time Denting / Painting',
  };

  const isServerPaged = Boolean(state?.pagination);
  const allJobs = state.jobs || [];
  const jobStats = state?.stats?.jobs;
  const totalAll = jobStats ? jobStats.total : allJobs.length;

  if ($('customerStats')) {
    const ppfCount = jobStats ? jobStats.ppf : allJobs.filter((j) => j.service === 'PPF').length;
    const wrapCount = jobStats ? jobStats.wrap : allJobs.filter((j) => j.service === 'Wrap').length;
    const ceramicCount = jobStats ? (jobStats.ceramic || 0) : allJobs.filter((j) => j.service === 'CeramicCoating').length;
    const grapheneCount = jobStats ? (jobStats.graphene ?? jobStats.coat ?? 0) : allJobs.filter((j) => j.service === 'Coating').length;
    const boropheneCount = jobStats ? (jobStats.borophene || 0) : allJobs.filter((j) => j.service === 'BoropheneCoating').length;
    const coatCount = jobStats ? (jobStats.coatings ?? jobStats.coat ?? 0) : ceramicCount + grapheneCount + boropheneCount;
    const oneTimeCount = jobStats ? jobStats.oneTime : allJobs.filter((j) => Number(j.years) === 0).length;
    const otherTenured = jobStats
      ? (jobStats.otherTenured || 0)
      : allJobs.filter((j) => Number(j.years) > 0 && ![3, 5].includes(Number(j.years))).length;
    const y3 = jobStats ? jobStats.y3 : allJobs.filter((j) => Number(j.years) === 3).length;
    const y5 = jobStats ? jobStats.y5 : allJobs.filter((j) => Number(j.years) === 5).length;

    $('customerStats').innerHTML = `
      <div class="stat-card">
        <div class="stat-top">
          <span class="stat-label">Total customers</span>
          <span class="stat-icon" aria-hidden="true">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>
          </span>
        </div>
        <div class="stat-value">${totalAll}</div>
        <div class="stat-foot">${y3} (3-Yr) · ${y5} (5-Yr)${otherTenured ? ` · ${otherTenured} custom` : ''} · ${oneTimeCount} one-time</div>
      </div>

      <div class="stat-card">
        <div class="stat-top">
          <span class="stat-label">PPF vehicles</span>
          <span class="stat-icon" aria-hidden="true">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2L20 6v6c0 5.2-3.4 9.2-8 10-4.6-.8-8-4.8-8-10V6l8-4z"/></svg>
          </span>
        </div>
        <div class="stat-value">${ppfCount}</div>
        <div class="stat-foot">Paint Protection Film</div>
      </div>

      <div class="stat-card">
        <div class="stat-top">
          <span class="stat-label">Vinyl wrap vehicles</span>
          <span class="stat-icon sky" aria-hidden="true">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/></svg>
          </span>
        </div>
        <div class="stat-value">${wrapCount}</div>
        <div class="stat-foot">Vinyl Wraps (One-time)</div>
      </div>

      <div class="stat-card">
        <div class="stat-top">
          <span class="stat-label">Coating vehicles</span>
          <span class="stat-icon emerald" aria-hidden="true">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2.69l5.66 5.66a8 8 0 1 1-11.31 0z"/></svg>
          </span>
        </div>
        <div class="stat-value">${coatCount}</div>
        <div class="stat-foot">${ceramicCount} Ceramic · ${grapheneCount} Graphene · ${boropheneCount} Borophene</div>
      </div>
    `;
  }

  let pageItems;
  let totalFiltered;
  let totalPages;
  let startNum;
  let endNum;

  if (isServerPaged) {
    pageItems = allJobs;
    totalFiltered = state.pagination.total || 0;
    totalPages = state.pagination.totalPages || 1;
    customerPage = state.pagination.page || 1;
    startNum = totalFiltered ? (customerPage - 1) * state.pagination.limit + 1 : 0;
    endNum = totalFiltered ? startNum + pageItems.length - 1 : 0;
  } else {
    const q = ($('customerSearch')?.value || '').trim().toLowerCase();
    const filtered = allJobs.filter((j) => {
      const matchesQuery =
        !q ||
        [j.name, j.company_name, j.phone, formatPhoneDisplay(j.phone), j.vehicle, j.plate, j.service, j.serviceDetail, SERVICE_DISPLAY_NAMES[j.service]]
          .join(' ')
          .toLowerCase()
          .includes(q);
      const matchesService = customerServiceFilter === 'ALL' || j.service === customerServiceFilter;
      const matchesTenure = customerTenureFilter === 'ALL' || String(j.years) === customerTenureFilter;
      return matchesQuery && matchesService && matchesTenure;
    });
    const ordered = filtered.slice().reverse();
    totalFiltered = ordered.length;
    totalPages = Math.max(1, Math.ceil(totalFiltered / CUSTOMERS_PER_PAGE));
    if (customerPage > totalPages) customerPage = totalPages;
    if (customerPage < 1) customerPage = 1;
    const startIdx = (customerPage - 1) * CUSTOMERS_PER_PAGE;
    pageItems = ordered.slice(startIdx, startIdx + CUSTOMERS_PER_PAGE);
    startNum = totalFiltered ? startIdx + 1 : 0;
    endNum = startIdx + pageItems.length;
  }

  const metaEl = $('customerCountMeta');
  const pagEl = $('customersPagination');

  if (!pageItems.length) {
    if (metaEl) {
      metaEl.innerHTML = `<span>Showing <strong>0</strong> of <strong>${totalAll}</strong> customers</span>`;
    }
    if (pagEl) {
      pagEl.hidden = true;
      pagEl.innerHTML = '';
    }
    container.innerHTML = `
      <div class="empty-state">
        <strong>${totalAll ? 'No matching customers found' : 'No customers registered yet'}</strong>
        <span>${totalAll ? 'Try adjusting your search query or service/tenure filters.' : 'Use Add Customer to register your first customer and vehicle.'}</span>
      </div>
    `;
    return;
  }

  if (metaEl) {
    metaEl.innerHTML = `
      <span>Showing <strong>${startNum}–${endNum}</strong> of <strong>${totalFiltered}</strong> customer${totalFiltered === 1 ? '' : 's'}${totalFiltered !== totalAll ? ` (filtered from ${totalAll})` : ''}</span>
      <span>Page <strong>${customerPage}</strong> of <strong>${totalPages}</strong> · ${CUSTOMERS_PER_PAGE} per page</span>
    `;
  }

  const rows = pageItems
    .map((j) => {
      const endObj =
        j.date && Number(j.years) > 0 ? calcAnniversary(j.date, Number(j.years)) : null;
      const endDate = endObj ? endObj.toISOString().slice(0, 10) : '';
      const waRaw = String(j.whatsapp_status || (j.consent ? 'WhatsApp Active' : 'Opted Out'));
      const waPillClass =
        waRaw === 'Sent'
          ? 'sent'
          : waRaw === 'Pending'
          ? 'pending'
          : waRaw === 'Failed'
          ? 'review'
          : waRaw.startsWith('Skipped')
          ? 'cancelled'
          : j.consent
          ? 'sent'
          : 'cancelled';
      const serviceBadgeLabel = SERVICE_DISPLAY_NAMES[j.service] || j.service || '';
      const serviceSubLabel =
        j.serviceDetail && j.serviceDetail !== serviceBadgeLabel
          ? j.serviceDetail
          : SERVICE_NAMES[j.service] || '';
      const yearsNum = Number(j.years) || 0;
      const tenureDisplay =
        yearsNum > 0
          ? `${yearsNum} Years`
          : j.careTenureRaw === ''
          ? 'Not specified'
          : 'One-time';
      return `
        <tr>
          <td data-label="Customer">
            <div class="cell-stack">
              ${
                j.name
                  ? `<span class="cust-name-cell">${esc(j.name)}</span>`
                  : `<span class="cust-name-cell" style="color:var(--text-muted);font-style:italic;">(No name)</span>`
              }
              ${j.company_name ? `<span class="cust-sub-cell">${esc(j.company_name)}</span>` : ''}
              <span class="status-pill ${waPillClass}">${esc(waRaw)}</span>
            </div>
          </td>
          <td data-label="Mobile">${
            j.phone
              ? `<span class="mono-meta" style="color:var(--text-primary);font-weight:500;">${esc(formatPhoneDisplay(j.phone))}</span>`
              : `<span class="cust-sub-cell">Not provided</span>`
          }</td>
          <td data-label="Car Name">
            ${j.vehicle ? `<strong>${esc(j.vehicle)}</strong>` : `<span class="cust-sub-cell">—</span>`}
          </td>
          <td data-label="Car Number">${
            j.plate
              ? `<span class="plate-badge">${esc(j.plate)}</span>`
              : `<span class="cust-sub-cell">Not provided</span>`
          }</td>
          <td data-label="Service">
            <div class="cell-stack">
              ${
                serviceBadgeLabel
                  ? `<span class="service-badge" data-service="${esc(j.service)}">${esc(serviceBadgeLabel)}</span>`
                  : `<span class="cust-sub-cell">—</span>`
              }
              ${
                serviceSubLabel && serviceSubLabel !== serviceBadgeLabel
                  ? `<span class="cust-sub-cell">${esc(serviceSubLabel)}</span>`
                  : ''
              }
            </div>
          </td>
          <td data-label="Tenure">
            <div class="cell-stack">
              <span class="tenure-pill">${esc(tenureDisplay)}</span>
              ${j.date ? `<span class="cust-sub-cell mono-meta">${esc(j.date)}${endDate ? ` → ${esc(endDate)}` : ''}</span>` : ''}
            </div>
          </td>
          <td data-label="Actions">
            <div class="table-actions-row">
              <button type="button" class="secondary sm" data-action="edit-customer" data-id="${esc(j.id)}">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
                Edit
              </button>
              <button type="button" class="ghost-danger sm" data-action="delete-customer" data-id="${esc(j.id)}">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14H6L5 6"/><path d="M8 6V4h8v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/></svg>
                Delete
              </button>
            </div>
          </td>
        </tr>
      `;
    })
    .join('');

  container.innerHTML = `
    <div class="directory-table-wrap">
      <table class="directory-table">
        <thead>
          <tr>
            <th>Customer Name</th>
            <th>Mobile Number</th>
            <th>Car Name</th>
            <th>Car Number</th>
            <th>Service</th>
            <th>Service Tenure</th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  `;

  renderPaginationBar(pagEl, customerPage, totalPages, startNum, endNum, totalFiltered);
}

function render(force = false) {
  if (!state) return;
  updateSharedHeader();
  const nextHash = JSON.stringify({
    dataVersion: state.dataVersion,
    status: state.status,
    qr: state.qr,
    workerOnline: state.workerOnline,
    account: state.account,
    lastError: state.lastError,
    prefs: state.prefs,
    stats: state.stats,
    pagination: state.pagination,
    overview: state.overview,
    notifications: state.notifications,
    jobs: state.jobs,
    messages: state.messages,
  });
  if (!force && nextHash === lastStateHash) return;
  lastStateHash = nextHash;

  if (PAGE === 'overview') renderOverview();
  if (PAGE === 'customers') renderCustomers();
  if (PAGE === 'maintenance') renderMaintenance();
  if (PAGE === 'messages') renderMessagesPage();
  if (PAGE === 'whatsapp') renderWhatsAppPage();
  if (PAGE === 'profile') renderProfilePage();
  syncMobileFilterControls();
  if (typeof window.__fillProfileForm === 'function') window.__fillProfileForm();
}

/* =========================================================
   ADD CUSTOMER LIVE PREVIEW & FORM CONFIGURATOR
   ========================================================= */
function calcAnniversary(dateStr, n) {
  const d = new Date(dateStr + 'T00:00:00Z');
  if (!Number.isFinite(d.getTime())) return null;
  const m = d.getUTCMonth();
  d.setUTCFullYear(d.getUTCFullYear() + n);
  if (d.getUTCMonth() !== m) d.setUTCDate(0);
  return d;
}

function updateAddCustomerPreview() {
  if (PAGE !== 'add-customer' || !$('job')) return;
  const fd = new FormData($('job'));
  const name = String(fd.get('name') || '').trim() || 'Customer Name';
  const rawDigits = String(fd.get('phone') || '').replace(/\D/g, '').slice(0, 10);
  const phoneDisplay = rawDigits || '9876543210';
  const vehicle = String(fd.get('vehicle') || '').trim() || 'Vehicle Model';
  const plate = String(fd.get('plate') || '').trim().toUpperCase() || 'MH01AB1234';
  const service = String(fd.get('service') || 'PPF');
  const isOneTime = ONE_TIME_SERVICES.includes(service);
  const yearsValue = isOneTime ? '0' : String(fd.get('years') || '');
  const years = Number(yearsValue);
  const requiresTenure = SERVICES_WITH_REQUIRED_TENURE.includes(service);
  const dateStr = String(fd.get('date') || '');
  const customMessage = String(fd.get('customMessage') || '').trim();

  $('prevVehicle').textContent = vehicle;
  $('prevOwner').textContent = `${name} · +91 ${phoneDisplay}`;
  $('prevPlate').textContent = plate;
  $('prevPkg').textContent = isOneTime
    ? `${SERVICE_DISPLAY_NAMES[service] || service} · One-time service`
    : yearsValue
    ? `${SERVICE_DISPLAY_NAMES[service] || service} · ${years}-Year Annual Maintenance`
    : `${SERVICE_DISPLAY_NAMES[service] || service} · Choose annual tenure`;
  if ($('previewEyebrow')) {
    $('previewEyebrow').textContent = isOneTime
      ? 'One-Time Service Preview'
      : yearsValue
      ? 'Live Care Certificate Preview'
      : 'Service Package Preview';
  }

  const rows = [];
  if (isOneTime) {
    rows.push(`
      <div class="preview-row">
        <span>Service type</span>
        <code>One-time · No annual reminders</code>
      </div>
    `);
  } else if (requiresTenure && !yearsValue) {
    rows.push(`
      <div class="preview-row">
        <span>Annual maintenance</span>
        <code>Choose a tenure to continue</code>
      </div>
    `);
  }
  if (customMessage) {
    rows.push(`
      <div class="preview-row">
        <span>Custom Note</span>
        <code>${esc(customMessage.slice(0, 36))}${customMessage.length > 36 ? '...' : ''}</code>
      </div>
    `);
  }
  if (dateStr) {
    for (let i = 1; i <= years; i++) {
      const due = calcAnniversary(dateStr, i);
      if (due) {
        const remind = new Date(due.getTime());
        remind.setUTCDate(remind.getUTCDate() - 7);
        rows.push(`
          <div class="preview-row">
            <span>Year ${i} Visit (${due.toISOString().slice(0, 10)})</span>
            <code>Reminder ${remind.toISOString().slice(0, 10)}</code>
          </div>
        `);
      }
    }
  }
  $('prevTimeline').innerHTML = rows.join('');
}

function syncServiceControls(serviceVal = '', yearsVal = '') {
  if (!$('serviceSelect') || !$('yearsSelect')) return;
  const hasService = Object.prototype.hasOwnProperty.call(SERVICE_OPTIONS, serviceVal);
  $('serviceSelect').value = hasService ? serviceVal : '';
  const fixedOneTime = ONE_TIME_SERVICES.includes(serviceVal);
  const requiresTenure = SERVICES_WITH_REQUIRED_TENURE.includes(serviceVal);
  const allowedYears = ['3', '5'];
  const selectedYears = !hasService || fixedOneTime
    ? ''
    : allowedYears.includes(String(yearsVal))
    ? String(yearsVal)
    : '3';
  $('yearsSelect').value = selectedYears;
  $('yearsSelect').required = requiresTenure;
  if ($('tenureField')) $('tenureField').style.display = !hasService || fixedOneTime ? 'none' : '';
  if ($('tenureRequiredMark')) $('tenureRequiredMark').hidden = !requiresTenure;
  if ($('tenureHelp')) {
    $('tenureHelp').textContent = !hasService
      ? ''
      : requiresTenure
      ? 'Required for Coatings and PPF. Choose 3 or 5 years.'
      : `${SERVICE_OPTIONS[serviceVal] || 'This service'} is a one-time service.`;
  }
  const isOneTime = fixedOneTime;
  if ($('consentDescription')) {
    $('consentDescription').textContent = !hasService
      ? 'Customer consents to receive WhatsApp messages about the selected service.'
      : isOneTime
      ? 'Customer consents to receive one WhatsApp message about this service.'
      : 'Customer consents to receive WhatsApp service completion and annual maintenance reminders.';
  }
  if ($('serviceEntryDescription')) {
    $('serviceEntryDescription').textContent = !hasService
      ? 'Select a service package to configure its maintenance tenure.'
      : isOneTime
      ? 'Saved securely to the studio database and queues one WhatsApp message. No maintenance reminders are created.'
      : 'Choose a tenure to create annual care visits and reminders.';
  }
  if ($('saveJobBtn')) {
    $('saveJobBtn').textContent = isOneTime
      ? 'Save & queue one-time message'
      : 'Save & queue notification';
  }
  syncStudioSelect($('serviceSelect'));
  syncStudioSelect($('yearsSelect'));
  updateAddCustomerPreview();
}

function setDate() {
  const dateInput = document.querySelector('#job [name=date]');
  if (dateInput) {
    dateInput.value = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  }
}

/* =========================================================
   AUTH & ACTION FLOW
   ========================================================= */
async function action(fn, successMessage = '') {
  try {
    await fn();
    if (successMessage) setNotice(successMessage, 'success');
    else setNotice('');
    await refresh(true);
  } catch (e) {
    setNotice(e.message, 'error');
  }
}

function buildStateQuery() {
  const params = new URLSearchParams();
  if (PAGE === 'overview') {
    params.set('scope', 'overview');
    return 'state?' + params.toString();
  }
  if (PAGE === 'customers') {
    params.set('scope', 'customers');
    params.set('page', String(customerPage));
    params.set('limit', String(CUSTOMERS_PER_PAGE));
    const q = ($('customerSearch')?.value || '').trim();
    if (q) params.set('q', q);
    if (customerServiceFilter !== 'ALL') params.set('service', customerServiceFilter);
    if (customerTenureFilter !== 'ALL') params.set('tenure', customerTenureFilter);
    return 'state?' + params.toString();
  }
  if (PAGE === 'maintenance') {
    params.set('scope', 'maintenance');
    params.set('page', String(maintenancePage));
    params.set('limit', String(MAINTENANCE_PER_PAGE));
    const q = ($('search')?.value || '').trim();
    if (q) params.set('q', q);
    if (serviceFilter !== 'ALL') params.set('service', serviceFilter);
    if (maintenanceStatusFilter !== 'ALL') params.set('status', maintenanceStatusFilter);
    return 'state?' + params.toString();
  }
  if (PAGE === 'messages') {
    params.set('scope', 'messages');
    params.set('page', String(messagePage));
    params.set('limit', String(MESSAGES_PER_PAGE));
    const q = ($('messageSearch')?.value || '').trim();
    if (q) params.set('q', q);
    if (msgFilter !== 'ALL') params.set('status', msgFilter);
    if (messageDateFilter !== 'ALL') params.set('dateFilter', messageDateFilter);
    const sentDate = $('messageSentDate')?.value || '';
    if (messageDateFilter === 'CUSTOM' && sentDate) params.set('sentDate', sentDate);
    return 'state?' + params.toString();
  }
  if (PAGE === 'profile') {
    params.set('scope', 'lite');
    params.set('stats', '1');
    return 'state?' + params.toString();
  }
  params.set('scope', 'lite');
  return 'state?' + params.toString();
}

function debounceRefresh(key, beforeFetch) {
  if (searchDebounceTimers[key]) clearTimeout(searchDebounceTimers[key]);
  searchDebounceTimers[key] = setTimeout(() => {
    delete searchDebounceTimers[key];
    if (beforeFetch) beforeFetch();
    refresh(true);
  }, 260);
}

async function refresh(forceRender = false) {
  const prevState = state;
  let nextState;
  try {
    nextState = await api(buildStateQuery());
  } catch (err) {
    if (err?.status === 401) {
      state = null;
      lastStateHash = '';
      const nextPath = PAGE === 'overview' ? '' : '?next=' + encodeURIComponent(location.pathname);
      location.replace('/' + nextPath);
      return;
    }
    if ($('appShell')) $('appShell').hidden = false;
    applyAdvisorUI();
    setNotice(err?.message || 'Unable to load studio state.', 'error');
    return;
  }

  if (
    PAGE === 'whatsapp' &&
    waPairSource &&
    waPairSource.readyState !== 2 &&
    nextState.status !== 'Connected' &&
    prevState
  ) {
    nextState.status = prevState.status;
    nextState.qr = prevState.qr;
    nextState.qrGeneratedAt = prevState.qrGeneratedAt;
  }
  state = nextState;
  if (nextState.dataVersion) lastDataVersion = nextState.dataVersion;
  saveCachedState(nextState);

  if ($('appShell')) $('appShell').hidden = false;
  if (state?.prefs) {
    cachePrefs(cleanPrefs(state.prefs));
  } else if (state && !prefsMigrationTried) {
    // First run after this update: push this device's old local settings to the database once.
    prefsMigrationTried = true;
    try {
      const local = JSON.parse(localStorage.getItem(PREF_KEY) || 'null');
      if (local && local.advisorName) savePrefs(local).catch(() => {});
    } catch {}
  }
  applyAdvisorUI();
  render(forceRender);

  const hasDue =
    typeof state?.hasDueMessages === 'boolean'
      ? state.hasDueMessages
      : (() => {
          const today = todayIST();
          const consentByJob = new Map((state.jobs || []).map((j) => [j.id, Boolean(j.consent)]));
          return (state.messages || []).some(
            (m) => m.status === 'pending' && String(m.due || '') <= today && consentByJob.get(m.jobId)
          );
        })();

  if (state?.status === 'Connected' && hasDue && Date.now() - lastAutoFlushAt >= 20000) {
    lastAutoFlushAt = Date.now();
    api('whatsapp/flush', {})
      .then((res) => {
        if (res?.sent || res?.review) refresh(true);
      })
      .catch(() => {});
  }
}

async function pollStatus() {
  if (statusPollInFlight) return;
  statusPollInFlight = true;
  try {
    const nextStatus = await api('status');
    const waPairingActive =
      PAGE === 'whatsapp' &&
      waPairSource &&
      waPairSource.readyState !== 2 &&
      nextStatus.status !== 'Connected';

    const dataChanged = Boolean(nextStatus.dataVersion && nextStatus.dataVersion !== lastDataVersion);
    if (dataChanged || !state) {
      await refresh(false);
      return;
    }

    const prevStatus = state.status;
    const prevQr = state.qr;
    const prevWorker = state.workerOnline;
    const prevErr = state.lastError;
    const prevAcc = JSON.stringify(state.account || null);

    if (!waPairingActive) {
      state.status = nextStatus.status;
      state.qr = nextStatus.qr;
      state.qrGeneratedAt = nextStatus.qrGeneratedAt;
      state.account = nextStatus.account;
      state.lastError = nextStatus.lastError;
      state.workerOnline = nextStatus.workerOnline;
    }
    state.hasDueMessages = Boolean(nextStatus.hasDueMessages);

    const waChanged =
      prevStatus !== state.status ||
      prevQr !== state.qr ||
      prevWorker !== state.workerOnline ||
      prevErr !== state.lastError ||
      prevAcc !== JSON.stringify(state.account || null);

    if (waChanged) render(false);

    if (state.status === 'Connected' && state.hasDueMessages && Date.now() - lastAutoFlushAt >= 20000) {
      lastAutoFlushAt = Date.now();
      api('whatsapp/flush', {})
        .then((res) => {
          if (res?.sent || res?.review) refresh(true);
        })
        .catch(() => {});
    }
  } catch (err) {
    if (err?.status === 401) {
      const nextPath = PAGE === 'overview' ? '' : '?next=' + encodeURIComponent(location.pathname);
      location.replace('/' + nextPath);
    }
  } finally {
    statusPollInFlight = false;
  }
}

/* =========================================================
   EVENT BINDINGS
   ========================================================= */
// Mobile sidebar drawer
if ($('menuToggle') && $('sidebar') && $('sidebarScrim')) {
  const toggleDrawer = (open) => {
    $('sidebar').classList.toggle('open', open);
    $('sidebarScrim').classList.toggle('open', open);
    document.body.style.overflow = open ? 'hidden' : '';
  };
  $('menuToggle').addEventListener('click', () => toggleDrawer(true));
  $('sidebarScrim').addEventListener('click', () => toggleDrawer(false));
  $('sidebar').querySelectorAll('.side-link').forEach((link) => {
    link.addEventListener('click', () => toggleDrawer(false));
  });
}

// Logout handlers
const doLogout = async () => {
  try {
    clearCachedState();
    await api('logout', {});
    location.href = '/';
  } catch (err) {
    setNotice(err?.message || 'Unable to sign out.', 'error');
  }
};
if ($('exit')) $('exit').addEventListener('click', doLogout);
if ($('profileLogout')) $('profileLogout').addEventListener('click', doLogout);

// Add customer handlers
function setFieldError(form, fieldName, message = '') {
  const errEl = form.querySelector(`[data-error-for="${fieldName}"]`);
  if (errEl) errEl.textContent = message;

  if (fieldName === 'phone') {
    const grp = form.querySelector('.phone-input-group');
    if (grp) grp.classList.toggle('is-invalid', Boolean(message));
    return;
  }
  if (fieldName === 'consent') {
    const box = $('consentBox');
    if (box) box.classList.toggle('is-invalid', Boolean(message));
    return;
  }
  const input = form.querySelector(`[name="${fieldName}"]`);
  if (input) {
    input.classList.toggle('is-invalid', Boolean(message));
    if (input.tagName === 'SELECT') syncStudioSelect(input);
  }
}

function validateAddCustomerForm(form, { requireConsent = true, allowImportedPartials = false } = {}) {
  const fd = new FormData(form);
  const name = String(fd.get('name') || '').trim();
  const phoneDigits = String(fd.get('phone') || '').replace(/\D/g, '');
  const vehicle = String(fd.get('vehicle') || '').trim();
  const plate = String(fd.get('plate') || '').trim().toUpperCase();
  const service = String(fd.get('service') || '');
  const date = String(fd.get('date') || '').trim();
  const fixedOneTime = ONE_TIME_SERVICES.includes(service);
  const requiresTenure = SERVICES_WITH_REQUIRED_TENURE.includes(service);
  const years = allowImportedPartials ? String(fd.get('years') || '0') : fixedOneTime ? '0' : String(fd.get('years') || '');
  const customMessage = String(fd.get('customMessage') || '').trim();
  const consent = fd.get('consent') === 'on';

  const errors = {};
  if (!allowImportedPartials && name.length < 2) errors.name = 'Customer name is required (at least 2 characters).';
  if (allowImportedPartials && name.length > 100) errors.name = 'Customer name cannot exceed 100 characters.';
  if (allowImportedPartials) {
    if (phoneDigits && !/^\d{10}$/.test(phoneDigits)) {
      errors.phone = 'Leave blank or enter an exact 10-digit mobile number after +91.';
    }
  } else if (!/^\d{10}$/.test(phoneDigits)) {
    errors.phone = 'Enter an exact 10-digit mobile number after +91.';
  }
  if (!allowImportedPartials && vehicle.length < 2) errors.vehicle = 'Vehicle model is required (at least 2 characters).';
  if (
    allowImportedPartials
      ? plate && !/^[A-Z0-9 -]{2,20}$/.test(plate)
      : !/^[A-Z0-9 -]{4,15}$/.test(plate)
  ) {
    errors.plate = 'Enter a valid registration number (4–15 alphanumeric characters).';
  }
  if (!allowImportedPartials && !Object.prototype.hasOwnProperty.call(SERVICE_OPTIONS, service)) {
    errors.service = 'Select a valid service package.';
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date))) {
    errors.date = 'Select a valid completion date.';
  }
  if (allowImportedPartials) {
    const yrsNum = Number(years);
    if (!Number.isInteger(yrsNum) || yrsNum < 0 || yrsNum > 20) {
      errors.years = 'Select a valid maintenance tenure.';
    }
  } else if (
    (fixedOneTime && years !== '0') ||
    (requiresTenure && !['3', '5'].includes(years)) ||
    (!fixedOneTime && !requiresTenure)
  ) {
    errors.years = 'Select a valid maintenance tenure.';
  }
  if (customMessage.length > 400) {
    errors.customMessage = 'Optional message cannot exceed 400 characters.';
  }
  if (requireConsent && !consent) {
    errors.consent = 'Customer WhatsApp consent is required to proceed.';
  }

  const fields = requireConsent
    ? ['name', 'phone', 'vehicle', 'plate', 'service', 'date', 'years', 'customMessage', 'consent']
    : ['name', 'phone', 'vehicle', 'plate', 'service', 'date', 'years', 'customMessage'];
  fields.forEach((f) => setFieldError(form, f, errors[f] || ''));

  const firstInvalid = fields.find((f) => errors[f]);
  if (firstInvalid) {
    const focusTarget = form.querySelector(`[name="${firstInvalid}"]`);
    if (focusTarget) focusTarget.focus();
    return null;
  }

  return {
    name,
    phone: phoneDigits ? '91' + phoneDigits : '',
    vehicle,
    plate,
    service,
    date,
    years: years === '' ? 0 : Number(years),
    customMessage,
    consent,
  };
}

if ($('job')) {
  const form = $('job');
  const prefs = getPrefs();
  setDate();
  syncServiceControls('', prefs.defaultYears);

  if ($('phoneInput')) {
    $('phoneInput').addEventListener('input', (e) => {
      e.target.value = e.target.value.replace(/\D/g, '').slice(0, 10);
    });
  }

  $('serviceSelect').addEventListener('change', () => {
    setFieldError(form, 'service', '');
    setFieldError(form, 'years', '');
    syncServiceControls($('serviceSelect').value, '');
  });

  $('yearsSelect').addEventListener('change', () => {
    setFieldError(form, 'years', '');
    syncServiceControls($('serviceSelect').value, $('yearsSelect').value);
  });

  form.addEventListener('input', (e) => {
    if (e.target?.name) setFieldError(form, e.target.name, '');
    updateAddCustomerPreview();
  });

  form.addEventListener('change', (e) => {
    if (e.target?.name) setFieldError(form, e.target.name, '');
    updateAddCustomerPreview();
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = validateAddCustomerForm(form);
    if (!payload) {
      setNotice('Please complete all required fields accurately before saving.', 'error');
      return;
    }

    const saveBtn = $('saveJobBtn');
    saveBtn.disabled = true;
    try {
      await action(async () => {
        await api('jobs', payload);
        form.reset();
        ['name', 'phone', 'vehicle', 'plate', 'service', 'date', 'years', 'customMessage', 'consent'].forEach((f) =>
          setFieldError(form, f, '')
        );
        setDate();
        syncServiceControls('', getPrefs().defaultYears);
      }, payload.years === 0
        ? 'One-time service saved & single WhatsApp message queued.'
        : 'Service entry saved & WhatsApp notifications queued.');
    } finally {
      saveBtn.disabled = false;
    }
  });
}

// Search clear buttons
document.querySelectorAll('.search-clear').forEach((clearBtn) => {
  const input = $(clearBtn.dataset.clearFor);
  if (!input) return;
  const syncClear = () => {
    clearBtn.hidden = !input.value;
  };
  input.addEventListener('input', syncClear);
  clearBtn.addEventListener('click', () => {
    input.value = '';
    syncClear();
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus();
  });
  syncClear();
});

// Customers directory handlers
if ($('customerSearch')) {
  $('customerSearch').addEventListener('input', () => {
    customerPage = 1;
    debounceRefresh('customers');
  });
}

if ($('customerServiceFilters')) {
  $('customerServiceFilters').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-cust-service]');
    if (!btn) return;
    customerServiceFilter = btn.dataset.custService;
    customerPage = 1;
    document.querySelectorAll('#customerServiceFilters .chip-btn').forEach((c) => {
      c.classList.toggle('active', c === btn);
    });
    syncMobileFilterControls();
    refresh(true);
  });
}

if ($('customerTenureFilters')) {
  $('customerTenureFilters').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-cust-tenure]');
    if (!btn) return;
    customerTenureFilter = btn.dataset.custTenure;
    customerPage = 1;
    document.querySelectorAll('#customerTenureFilters .chip-btn').forEach((c) => {
      c.classList.toggle('active', c === btn);
    });
    syncMobileFilterControls();
    refresh(true);
  });
}

if ($('customersPagination')) {
  $('customersPagination').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-page-num]');
    if (!btn || btn.disabled) return;
    const target = Number(btn.dataset.pageNum);
    if (!Number.isFinite(target) || target < 1) return;
    customerPage = target;
    refresh(true);
    $('customersCard')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
}

function getDefaultExportMonth() {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
    }).formatToParts(new Date());
    const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
    if (map.year && map.month) return `${map.year}-${map.month}`;
  } catch {}
  return new Date().toISOString().slice(0, 7);
}

function extractDownloadFilename(contentDisposition, fallback) {
  const m = String(contentDisposition || '').match(/filename="([^"]+)"/i);
  return m ? m[1] : fallback;
}

async function downloadCustomersExcel(scope, btn) {
  const monthInput = $('customerExportMonth');
  const monthVal = (monthInput?.value || getDefaultExportMonth()).trim();
  if (scope === 'month' && !/^\d{4}-(0[1-9]|1[0-2])$/.test(monthVal)) {
    setNotice('Select a valid month before downloading the monthly Excel file.', 'error');
    return;
  }

  const params = new URLSearchParams({ scope });
  if (scope === 'month') params.set('month', monthVal);

  const originalHtml = btn ? btn.innerHTML : '';
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Preparing Excel...';
  }

  try {
    const res = await fetch('/api/customers/export?' + params.toString(), {
      credentials: 'same-origin',
      headers: { 'X-KP-Request': '1' },
    });
    if (res.status === 401) {
      const nextPath = location.pathname === '/' ? '' : '?next=' + encodeURIComponent(location.pathname);
      location.replace('/' + nextPath);
      return;
    }
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `Export failed (${res.status})`);
    }

    const blob = await res.blob();
    const fallbackName =
      scope === 'month'
        ? `KPCustom-Customers-${monthVal}.xlsx`
        : 'KPCustom-Customers-Till-Now.xlsx';
    const fileName = extractDownloadFilename(res.headers.get('Content-Disposition'), fallbackName);
    const exportCount = Number(res.headers.get('X-Export-Count'));

    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      URL.revokeObjectURL(url);
      a.remove();
    }, 1500);

    const countText = Number.isFinite(exportCount)
      ? `${exportCount} customer${exportCount === 1 ? '' : 's'}`
      : 'customers';
    const label = scope === 'month' ? `Monthly Excel (${monthVal})` : 'Till Now Excel';
    setNotice(`Downloaded ${label} — ${countText}.`, 'success');
  } catch (err) {
    setNotice(err.message || 'Unable to download Excel file.', 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = originalHtml;
    }
  }
}

if ($('customerExportMonth') && !$('customerExportMonth').value) {
  $('customerExportMonth').value = getDefaultExportMonth();
}

if ($('exportMonthlyBtn')) {
  $('exportMonthlyBtn').addEventListener('click', () => {
    downloadCustomersExcel('month', $('exportMonthlyBtn'));
  });
}

if ($('exportAllBtn')) {
  $('exportAllBtn').addEventListener('click', () => {
    downloadCustomersExcel('all', $('exportAllBtn'));
  });
}

function openEditCustomerModal(job) {
  const modal = $('editCustomerModal');
  const form = $('editCustomerForm');
  const cancelBtn = $('editCustomerCancel');
  if (!modal || !form || !job) return;

  const digits = String(job.phone || '').replace(/\D/g, '');
  const phone10 = digits.length === 12 && digits.startsWith('91') ? digits.slice(2) : digits.slice(-10);

  const ensureOption = (selectEl, val, label) => {
    if (!selectEl || val === undefined || val === null || val === '') return;
    const strVal = String(val);
    if (!Array.from(selectEl.options).some((o) => o.value === strVal)) {
      const opt = document.createElement('option');
      opt.value = strVal;
      opt.textContent = label || strVal;
      selectEl.appendChild(opt);
    }
  };
  ensureOption(form.elements.service, job.service, SERVICE_DISPLAY_NAMES[job.service] || job.service);
  ensureOption(
    form.elements.years,
    String(job.years ?? '0'),
    Number(job.years) === 0 ? 'One-time / None' : `${job.years} Years`
  );

  form.elements.name.value = job.name || '';
  form.elements.phone.value = phone10;
  form.elements.vehicle.value = job.vehicle || '';
  form.elements.plate.value = job.plate || '';
  form.elements.service.value = job.service || 'PPF';
  form.elements.years.value = String(job.years ?? '');
  syncEditCustomerService(form, false, Boolean(job.importedFromExcel));
  form.elements.date.value = job.date || '';
  form.elements.customMessage.value = job.customMessage || '';
  ['name', 'phone', 'vehicle', 'plate', 'service', 'date', 'years', 'customMessage'].forEach((f) =>
    setFieldError(form, f, '')
  );

  modal.hidden = false;
  form.elements.name.focus();

  const closeModal = () => {
    modal.hidden = true;
    form.onsubmit = null;
    cancelBtn.onclick = null;
    modal.onclick = null;
    document.removeEventListener('keydown', onEsc);
  };

  const onEsc = (ev) => {
    if (ev.key === 'Escape') closeModal();
  };

  cancelBtn.onclick = closeModal;
  modal.onclick = (ev) => {
    if (ev.target === modal) closeModal();
  };
  document.addEventListener('keydown', onEsc);

  form.onsubmit = async (ev) => {
    ev.preventDefault();
    const payload = validateAddCustomerForm(form, {
      requireConsent: false,
      allowImportedPartials: Boolean(job.importedFromExcel),
    });
    if (!payload) return;

    const saveBtn = $('editCustomerSave');
    saveBtn.disabled = true;
    try {
      await action(async () => {
        await api(`jobs/${job.id}/update`, payload);
        closeModal();
      }, `Updated customer details${payload.name ? ` for ${payload.name}` : ''}.`);
    } finally {
      saveBtn.disabled = false;
    }
  };
}

function syncEditCustomerService(form, serviceChanged = false, preserveTenure = false) {
  const service = form.elements.service.value;
  const fixedOneTime = ONE_TIME_SERVICES.includes(service);
  const requiresTenure = SERVICES_WITH_REQUIRED_TENURE.includes(service);
  const tenureField = $('editCustomerTenureField');
  if (tenureField) tenureField.style.display = fixedOneTime ? 'none' : '';
  form.elements.years.required = requiresTenure && !preserveTenure;
  if ($('editTenureRequiredMark')) $('editTenureRequiredMark').hidden = !requiresTenure || preserveTenure;

  if (fixedOneTime) {
    form.elements.years.value = '';
  } else if (requiresTenure && !preserveTenure) {
    if (serviceChanged || !['3', '5'].includes(form.elements.years.value)) {
      form.elements.years.value = '3';
    }
  } else if (!preserveTenure) {
    form.elements.years.value = '';
  }
  if ($('editTenureHelp')) {
    $('editTenureHelp').textContent = requiresTenure
      ? 'Required for Coatings and PPF. Choose 3 or 5 years.'
      : fixedOneTime
      ? `${SERVICE_OPTIONS[service] || 'This service'} is a one-time service.`
      : 'Select a service package above.';
  }
  syncStudioSelect(form.elements.service);
  syncStudioSelect(form.elements.years);
}

if ($('editPhoneInput')) {
  $('editPhoneInput').addEventListener('input', (e) => {
    e.target.value = e.target.value.replace(/\D/g, '').slice(0, 10);
  });
}

if ($('editCustomerForm')) {
  $('editCustomerForm').addEventListener('input', (e) => {
    if (e.target?.name) setFieldError($('editCustomerForm'), e.target.name, '');
  });
  $('editCustomerForm').addEventListener('change', (e) => {
    if (e.target?.name) setFieldError($('editCustomerForm'), e.target.name, '');
    if (e.target?.name === 'service') {
      setFieldError($('editCustomerForm'), 'years', '');
      syncEditCustomerService($('editCustomerForm'), true);
    }
  });
}

if ($('customersDirectory')) {
  $('customersDirectory').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const job = (state?.jobs || []).find((x) => x.id === btn.dataset.id);
    if (!job) return;

    if (btn.dataset.action === 'edit-customer') {
      openEditCustomerModal(job);
      return;
    }

    if (btn.dataset.action === 'delete-customer') {
      askConfirm({
        title: 'Delete customer?',
        message: `Delete ${job.name || 'this customer'} and remove all unsent WhatsApp messages? Successfully sent messages will remain in history. This cannot be undone.`,
        confirmLabel: 'Delete customer',
        danger: true,
      }).then((confirmed) => {
        if (!confirmed) return;
        action(
          () => api(`jobs/${job.id}/delete`, {}),
          `Deleted customer ${job.name || ''}.`.trim()
        );
      });
    }
  });
}

// Maintenance page handlers
if ($('search')) {
  $('search').addEventListener('input', () => {
    maintenancePage = 1;
    debounceRefresh('maintenance');
  });
}

if ($('jobFilters')) {
  $('jobFilters').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-service-filter]');
    if (!btn) return;
    serviceFilter = btn.dataset.serviceFilter;
    maintenancePage = 1;
    document.querySelectorAll('#jobFilters .chip-btn').forEach((c) => {
      c.classList.toggle('active', c === btn);
    });
    syncMobileFilterControls();
    refresh(true);
  });
}

if ($('maintenanceStatusFilters')) {
  $('maintenanceStatusFilters').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-maint-status]');
    if (!btn) return;
    maintenanceStatusFilter = btn.dataset.maintStatus;
    maintenancePage = 1;
    document.querySelectorAll('#maintenanceStatusFilters .chip-btn').forEach((c) => {
      c.classList.toggle('active', c === btn);
    });
    syncMobileFilterControls();
    refresh(true);
  });
}

if ($('maintenancePagination')) {
  $('maintenancePagination').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-page-num]');
    if (!btn || btn.disabled) return;
    const target = Number(btn.dataset.pageNum);
    if (!Number.isFinite(target) || target < 1) return;
    maintenancePage = target;
    refresh(true);
    $('jobs')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
}

async function handleCompleteAction(id, due, editExisting = false) {
  const job = (state?.jobs || []).find((x) => x.id === id);
  if (!job) return;
  const existingEntry = editExisting
    ? (job.maintenance || []).find((entry) => entry.due === due && entry.completed)
    : null;
  if (editExisting && !existingEntry) return;
  const details = await askWorkDetails(job, { due, existingEntry });
  if (!details) return;
  await action(
    () => api(`jobs/${id}/complete`, details),
    editExisting ? `Updated maintenance details for ${due}.` : `Saved maintenance details for ${due}.`
  );
}

async function handleAdditionalWorkAction(id, workId = '') {
  const job = (state?.jobs || []).find((x) => x.id === id);
  if (!job) return;
  const existingEntry = workId
    ? (job.workHistory || []).find((entry) => entry.id === workId)
    : null;
  if (workId && !existingEntry) return;

  const details = await askWorkDetails(job, { existingEntry, additional: true });
  if (!details) return;
  await action(
    () => api(`jobs/${id}/work`, details),
    existingEntry ? 'Updated additional vehicle work.' : 'Added additional vehicle work.'
  );
}

if ($('overviewWeekMaintenance')) {
  $('overviewWeekMaintenance').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-action="complete"]');
    if (!btn) return;
    const { id, due } = btn.dataset;
    await handleCompleteAction(id, due);
  });
}

if ($('jobs')) {
  $('jobs').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const { action: act, id, due } = btn.dataset;
    if (act === 'complete') {
      await handleCompleteAction(id, due);
    } else if (act === 'edit-work') {
      await handleCompleteAction(id, due, true);
    } else if (act === 'add-work') {
      await handleAdditionalWorkAction(id);
    } else if (act === 'edit-extra-work') {
      await handleAdditionalWorkAction(id, btn.dataset.workId);
    } else if (act === 'optout') {
      const ok = await askConfirm({
        title: 'Stop customer notifications?',
        message: 'This will cancel all pending WhatsApp reminders scheduled for this vehicle.',
        confirmLabel: 'Stop notifications',
        danger: true,
      });
      if (ok) {
        await action(
          () => api(`jobs/${id}/optout`, {}),
          'Pending notifications cancelled for this customer.'
        );
      }
    } else if (act === 'optin') {
      const ok = await askConfirm({
        title: 'Start customer notifications?',
        message: 'This will re-enable WhatsApp reminders and restore cancelled pending notifications for this vehicle.',
        confirmLabel: 'Start notifications',
      });
      if (ok) {
        await action(
          () => api(`jobs/${id}/optin`, {}),
          'WhatsApp notifications reactivated for this customer.'
        );
      }
    }
  });
}

let waPairSource = null;
let lastAutoFlushAt = 0;

function closeWaPairStream() {
  if (waPairSource) {
    try {
      waPairSource.close();
    } catch {}
    waPairSource = null;
  }
}

if ($('connect')) {
  $('connect').addEventListener('click', async () => {
    $('connect').disabled = true;
    closeWaPairStream();

    if (typeof EventSource === 'function') {
      if (state) {
        state.status = 'Starting';
        state.qr = null;
        state.lastError = null;
        renderWhatsAppPage();
      }
      setNotice('Connecting to WhatsApp gateway to generate QR...', 'info');

      const es = new EventSource('/api/whatsapp/pair');
      waPairSource = es;

      const parsePayload = (ev) => {
        try {
          return JSON.parse(ev.data || '{}');
        } catch {
          return {};
        }
      };

      es.addEventListener('status', (ev) => {
        const d = parsePayload(ev);
        if (state && d.status) {
          state.status = d.status;
          if (d.status !== 'Scan QR') state.qr = null;
          renderWhatsAppPage();
        }
      });

      es.addEventListener('qr', (ev) => {
        const d = parsePayload(ev);
        if (state) {
          state.status = 'Scan QR';
          state.qr = d.qr || null;
          state.qrGeneratedAt = d.qrGeneratedAt || Date.now();
          state.lastError = null;
          renderWhatsAppPage();
        }
        setNotice('QR ready. Open WhatsApp → Linked Devices → Link a Device and scan.', 'info');
      });

      es.addEventListener('connected', async (ev) => {
        const d = parsePayload(ev);
        closeWaPairStream();
        lastAutoFlushAt = Date.now();
        if (state) {
          state.status = 'Connected';
          state.qr = null;
          state.account = d.account || state.account;
          state.lastError = null;
          renderWhatsAppPage();
        }
        setNotice('WhatsApp linked and connected.', 'success');
        await refresh(true);
      });

      es.addEventListener('pair_error', async (ev) => {
        if (waPairSource !== es) return;
        const d = parsePayload(ev);
        closeWaPairStream();
        setNotice(d.error || 'WhatsApp pairing failed. Click Link WhatsApp via QR to try again.', 'error');
        await refresh(true);
      });

      es.onerror = async () => {
        if (waPairSource !== es) return;
        closeWaPairStream();
        await refresh(true);
      };
      return;
    }

    try {
      await action(async () => {
        const res = await api('connect', {});
        if (state && res) {
          state.status = res.status || 'Starting';
          state.qr = res.qr || null;
          state.qrGeneratedAt = res.qrGeneratedAt || null;
          renderWhatsAppPage();
        }
      }, 'WhatsApp QR session ready. Scan with WhatsApp → Linked Devices.');
    } finally {
      if (state) renderWhatsAppPage();
    }
  });
}

if ($('disconnect')) {
  $('disconnect').addEventListener('click', async () => {
    if (state?.status === 'Connected') {
      const ok = await askConfirm({
        title: 'Disconnect studio WhatsApp?',
        message: 'This logs out the linked business phone session. You will need to scan a new QR code to resume automatic reminders.',
        confirmLabel: 'Disconnect WhatsApp',
        danger: true,
      });
      if (!ok) return;
    }
    closeWaPairStream();
    await action(() => api('disconnect', {}), 'WhatsApp session disconnected.');
  });
}

if ($('msgFilters')) {
  $('msgFilters').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-msg-filter]');
    if (!btn) return;
    msgFilter = btn.dataset.msgFilter;
    messagePage = 1;
    document.querySelectorAll('#msgFilters .chip-btn').forEach((c) => {
      c.classList.toggle('active', c === btn);
    });
    syncMobileFilterControls();
    if (PAGE === 'messages') refresh(true);
    else if (state) renderWhatsAppPage();
  });
}

if ($('messageDateFilters')) {
  $('messageDateFilters').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-message-date]');
    if (!btn) return;
    messageDateFilter = btn.dataset.messageDate;
    messagePage = 1;
    if ($('messageSentDate')) $('messageSentDate').value = '';
    document.querySelectorAll('#messageDateFilters .chip-btn').forEach((chip) => {
      chip.classList.toggle('active', chip === btn);
    });
    syncMobileFilterControls();
    refresh(true);
  });
}

if ($('messageSentDate')) {
  $('messageSentDate').addEventListener('change', (e) => {
    messageDateFilter = e.target.value ? 'CUSTOM' : 'ALL';
    messagePage = 1;
    document.querySelectorAll('#messageDateFilters .chip-btn').forEach((chip) => {
      chip.classList.toggle('active', messageDateFilter === 'ALL' && chip.dataset.messageDate === 'ALL');
    });
    syncMobileFilterControls();
    refresh(true);
  });
}

if ($('messageSearch')) {
  $('messageSearch').addEventListener('input', () => {
    messagePage = 1;
    debounceRefresh('messages');
  });
}

if ($('messagesPagination')) {
  $('messagesPagination').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-page-num]');
    if (!btn || btn.disabled) return;
    const target = Number(btn.dataset.pageNum);
    if (!Number.isFinite(target) || target < 1) return;
    messagePage = target;
    refresh(true);
    $('messages')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
}

if ($('messages')) {
  $('messages').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-action="retry"]');
    if (!btn) return;
    const { id } = btn.dataset;
    const ok = await askConfirm({
      title: 'Retry WhatsApp delivery?',
      message: 'Check WhatsApp on the studio phone first — retrying may send a duplicate if it already delivered.',
      confirmLabel: 'Queue retry',
    });
    if (ok) {
      await action(() => api(`messages/${id}/retry`, {}), 'Message re-queued for delivery.');
    }
  });
}

// Profile page handlers
if ($('profileForm')) {
  let profileDirty = false;
  const fillProfileForm = () => {
    if (profileDirty) return;
    const prefs = getPrefs();
    $('prefAdvisorName').value = prefs.advisorName;
    $('prefDefaultYears').value = prefs.defaultYears;
    syncStudioSelect($('prefDefaultYears'));
  };
  fillProfileForm();
  window.__fillProfileForm = fillProfileForm; // refreshed after the database prefs load / change

  $('profileForm').addEventListener('input', () => {
    profileDirty = true;
  });

  $('profileForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await savePrefs({
        advisorName: $('prefAdvisorName').value.trim() || 'Studio Admin',
        defaultYears: $('prefDefaultYears').value,
      });
      profileDirty = false;
      setNotice('Preferences saved. They now apply on every device.', 'success');
    } catch (err) {
      setNotice(err?.message || 'Unable to save preferences.', 'error');
    }
  });
}

if ($('changePasswordForm')) {
  const pwdForm = $('changePasswordForm');
  pwdForm.querySelectorAll('[data-toggle-pwd]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const input = $(btn.dataset.togglePwd);
      if (!input) return;
      const showing = input.type === 'text';
      input.type = showing ? 'password' : 'text';
      btn.setAttribute('aria-label', showing ? 'Show password' : 'Hide password');
    });
  });

  pwdForm.addEventListener('input', (e) => {
    if (e.target?.name) setFieldError(pwdForm, e.target.name, '');
  });

  pwdForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const currentPassword = $('currentPassword')?.value || '';
    const newPassword = $('newPassword')?.value || '';
    const confirmPassword = $('confirmPassword')?.value || '';

    const errors = {};
    if (!currentPassword) errors.currentPassword = 'Enter your current password.';
    if (newPassword.length < 6) {
      errors.newPassword = 'New password must be at least 6 characters.';
    } else if (newPassword.length > 128) {
      errors.newPassword = 'New password cannot exceed 128 characters.';
    } else if (currentPassword && newPassword === currentPassword) {
      errors.newPassword = 'New password must be different from your current password.';
    }
    if (!confirmPassword) {
      errors.confirmPassword = 'Re-enter your new password to confirm.';
    } else if (newPassword !== confirmPassword) {
      errors.confirmPassword = 'New password and confirmation do not match.';
    }

    const fields = ['currentPassword', 'newPassword', 'confirmPassword'];
    fields.forEach((f) => setFieldError(pwdForm, f, errors[f] || ''));
    const firstInvalid = fields.find((f) => errors[f]);
    if (firstInvalid) {
      pwdForm.querySelector(`[name="${firstInvalid}"]`)?.focus();
      setNotice('Please fix the highlighted password fields.', 'error');
      return;
    }

    const btn = $('changePasswordBtn');
    if (btn) btn.disabled = true;
    try {
      const res = await api('change-password', {
        currentPassword,
        newPassword,
        confirmPassword,
      });
      pwdForm.reset();
      fields.forEach((f) => setFieldError(pwdForm, f, ''));
      setNotice(res.message || 'Password updated successfully.', 'success');
    } catch (err) {
      setNotice(err?.message || 'Unable to update password.', 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  });
}

if ($('exportBackup')) {
  $('exportBackup').addEventListener('click', () => {
    if (!state) return;
    const payload = {
      exportedAt: new Date().toISOString(),
      jobs: state.jobs || [],
      messages: state.messages || [],
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `kpcustom-detailing-studio-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    setNotice('Exported studio JSON backup.', 'success');
  });
}

function mountMessagesSidebarLink() {
  document.querySelectorAll('.side-nav').forEach((nav) => {
    if (nav.querySelector('[data-nav="messages"]')) return;
    const whatsappLink = nav.querySelector('[data-nav="whatsapp"]');
    if (!whatsappLink) return;

    const link = document.createElement('a');
    link.href = '/messages';
    link.className = `side-link ${PAGE === 'messages' ? 'active' : ''}`.trim();
    link.dataset.nav = 'messages';
    if (PAGE === 'messages') link.setAttribute('aria-current', 'page');
    link.innerHTML = `
      <span class="side-link-inner">
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15a4 4 0 0 1-4 4H8l-5 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4z"/><path d="M8 10h8M8 14h5"/></svg>
        Messages
      </span>
    `;
    whatsappLink.before(link);
  });
}

function mountMobileTabBar() {
  const shell = $('appShell');
  if (!shell || $('mobileTabBar')) return;
  const nav = document.createElement('nav');
  nav.id = 'mobileTabBar';
  nav.className = 'mobile-tabbar';
  nav.setAttribute('aria-label', 'Mobile quick navigation');
  nav.innerHTML = `
    <a href="/" class="mobile-tab ${PAGE === 'overview' ? 'active' : ''}">
      <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>
      <span>Overview</span>
    </a>
    <a href="/customers" class="mobile-tab ${PAGE === 'customers' ? 'active' : ''}">
      <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/></svg>
      <span>Customers</span>
    </a>
    <a href="/add-customer" class="mobile-tab is-add ${PAGE === 'add-customer' ? 'active' : ''}">
      <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
      <span>Add</span>
    </a>
    <a href="/maintenance" class="mobile-tab ${PAGE === 'maintenance' ? 'active' : ''}">
      <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/></svg>
      <span>Care</span>
    </a>
    <a href="/messages" class="mobile-tab ${PAGE === 'messages' ? 'active' : ''}">
      <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15a4 4 0 0 1-4 4H8l-5 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4z"/><path d="M8 10h8M8 14h5"/></svg>
      <span>Messages</span>
    </a>
  `;
  shell.appendChild(nav);
}

function getMobileFilterGroups() {
  if (PAGE === 'customers') {
    return [
      {
        key: 'custService',
        label: 'Service package',
        containerId: 'customerServiceFilters',
        attr: 'custService',
        getValue: () => customerServiceFilter,
        setValue: (val) => {
          customerServiceFilter = val;
          customerPage = 1;
        },
      },
      {
        key: 'custTenure',
        label: 'Maintenance tenure',
        containerId: 'customerTenureFilters',
        attr: 'custTenure',
        getValue: () => customerTenureFilter,
        setValue: (val) => {
          customerTenureFilter = val;
          customerPage = 1;
        },
      },
    ];
  }
  if (PAGE === 'maintenance') {
    return [
      {
        key: 'maintService',
        label: 'Service',
        containerId: 'jobFilters',
        attr: 'serviceFilter',
        getValue: () => serviceFilter,
        setValue: (val) => {
          serviceFilter = val;
          maintenancePage = 1;
        },
      },
      {
        key: 'maintStatus',
        label: 'Visit status',
        containerId: 'maintenanceStatusFilters',
        attr: 'maintStatus',
        getValue: () => maintenanceStatusFilter,
        setValue: (val) => {
          maintenanceStatusFilter = val;
          maintenancePage = 1;
        },
      },
    ];
  }
  if (PAGE === 'messages') {
    return [
      {
        key: 'msgStatus',
        label: 'Delivery status',
        containerId: 'msgFilters',
        attr: 'msgFilter',
        getValue: () => msgFilter,
        setValue: (val) => {
          msgFilter = val;
          messagePage = 1;
        },
      },
      {
        key: 'msgDate',
        label: 'Date range',
        containerId: 'messageDateFilters',
        attr: 'messageDate',
        hasDateInput: true,
        getValue: () => messageDateFilter,
        setValue: (val) => {
          messageDateFilter = val;
          messagePage = 1;
          if (val !== 'CUSTOM' && $('messageSentDate')) {
            $('messageSentDate').value = '';
          }
        },
      },
    ];
  }
  return [];
}

function getActiveFilterCount() {
  return getMobileFilterGroups().reduce(
    (sum, group) => sum + (group.getValue() !== 'ALL' ? 1 : 0),
    0
  );
}

function syncMobileFilterControls() {
  const groups = getMobileFilterGroups();
  if (!groups.length) return;
  const activeCount = getActiveFilterCount();
  const filterBtn = $('mobileFilterBtn');
  const countBadge = $('mobileFilterCount');
  const clearBtn = $('mobileFilterClearBtn');
  const modalClearBtn = $('mobileModalClearBtn');
  const modalSummary = $('mobileFilterActiveSummary');

  if (filterBtn) filterBtn.classList.toggle('is-active', activeCount > 0);
  if (countBadge) {
    countBadge.textContent = String(activeCount);
    countBadge.hidden = activeCount === 0;
  }
  if (clearBtn) clearBtn.hidden = activeCount === 0;
  if (modalClearBtn) modalClearBtn.disabled = activeCount === 0;
  if (modalSummary) {
    modalSummary.textContent =
      activeCount === 0
        ? 'Choose one or more filters'
        : activeCount === 1
        ? '1 filter active'
        : `${activeCount} filters active`;
  }

  const groupMap = new Map(groups.map((g) => [g.key, g]));
  document.querySelectorAll('#mobileFilterModal .mobile-filter-chip').forEach((chip) => {
    const group = groupMap.get(chip.dataset.filterGroup);
    if (!group) return;
    chip.classList.toggle('active', chip.dataset.filterValue === group.getValue());
  });

  if ($('mobileMessageSentDate') && $('messageSentDate')) {
    $('mobileMessageSentDate').value = $('messageSentDate').value || '';
  }
}

function clearPageFilters() {
  const groups = getMobileFilterGroups();
  if (!groups.length) return;
  groups.forEach((group) => {
    group.setValue('ALL');
    const desktopContainer = $(group.containerId);
    if (desktopContainer) {
      desktopContainer.querySelectorAll('.chip-btn').forEach((chip) => {
        chip.classList.toggle('active', chip.dataset[group.attr] === 'ALL');
      });
    }
  });
  if ($('messageSentDate')) $('messageSentDate').value = '';
  syncMobileFilterControls();
  refresh(true);
}

function closeMobileFilterModal() {
  if ($('mobileFilterBackdrop')) $('mobileFilterBackdrop').hidden = true;
  if ($('mobileFilterModal')) $('mobileFilterModal').hidden = true;
  if ($('mobileFilterBtn')) $('mobileFilterBtn').setAttribute('aria-expanded', 'false');
}

function openMobileFilterModal() {
  syncMobileFilterControls();
  if ($('mobileFilterBackdrop')) $('mobileFilterBackdrop').hidden = false;
  if ($('mobileFilterModal')) $('mobileFilterModal').hidden = false;
  if ($('mobileFilterBtn')) $('mobileFilterBtn').setAttribute('aria-expanded', 'true');
}

function initMobileFilters() {
  const groups = getMobileFilterGroups();
  if (!groups.length) return;
  const toolbar = document.querySelector('.toolbar');
  const searchWrap = toolbar?.querySelector('.search-wrap');
  if (!toolbar || !searchWrap || $('mobileFilterBtn')) return;

  let searchRow = searchWrap.closest('.toolbar-search-row');
  if (!searchRow) {
    searchRow = document.createElement('div');
    searchRow.className = 'toolbar-search-row';
    searchWrap.before(searchRow);
    searchRow.appendChild(searchWrap);
  }

  const controls = document.createElement('div');
  controls.className = 'mobile-filter-controls';
  controls.innerHTML = `
    <button
      type="button"
      id="mobileFilterBtn"
      class="mobile-filter-btn"
      aria-haspopup="dialog"
      aria-expanded="false"
      aria-controls="mobileFilterModal"
    >
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
        <polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3" />
      </svg>
      <span>Filter</span>
      <span id="mobileFilterCount" class="mobile-filter-badge" hidden>0</span>
    </button>
    <button
      type="button"
      id="mobileFilterClearBtn"
      class="mobile-filter-clear"
      hidden
      aria-label="Clear active filters"
    >
      Clear
    </button>
  `;
  searchRow.appendChild(controls);

  const backdrop = document.createElement('div');
  backdrop.id = 'mobileFilterBackdrop';
  backdrop.className = 'mobile-filter-backdrop';
  backdrop.hidden = true;

  const modalTitle =
    PAGE === 'customers'
      ? 'Filter customers'
      : PAGE === 'maintenance'
      ? 'Filter maintenance'
      : 'Filter messages';

  const modal = document.createElement('div');
  modal.id = 'mobileFilterModal';
  modal.className = 'mobile-filter-modal';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-labelledby', 'mobileFilterModalTitle');
  modal.hidden = true;

  const bodySectionsHtml = groups
    .map((group) => {
      const container = $(group.containerId);
      const buttons = container ? Array.from(container.querySelectorAll('.chip-btn')) : [];
      const chipsHtml = buttons
        .map((btn) => {
          const val = String(btn.dataset[group.attr] || 'ALL');
          const text = String(btn.textContent || '').trim();
          const active = val === group.getValue() ? ' active' : '';
          return `<button type="button" class="mobile-filter-chip${active}" data-filter-group="${esc(group.key)}" data-filter-value="${esc(val)}">${esc(text)}</button>`;
        })
        .join('');

      const dateInputHtml = group.hasDateInput
        ? `
          <label class="mobile-filter-date-wrap">
            <span>Specific sent date</span>
            <input type="date" id="mobileMessageSentDate" aria-label="Filter by sent date" />
          </label>
        `
        : '';

      return `
        <div class="mobile-filter-section">
          <div class="mobile-filter-section-label">${esc(group.label)}</div>
          <div class="mobile-filter-chips">${chipsHtml}</div>
          ${dateInputHtml}
        </div>
      `;
    })
    .join('');

  modal.innerHTML = `
    <div class="mobile-filter-head">
      <div class="mobile-filter-head-title">
        <strong id="mobileFilterModalTitle">${esc(modalTitle)}</strong>
        <span id="mobileFilterActiveSummary">Choose one or more filters</span>
      </div>
      <button type="button" id="mobileFilterCloseBtn" class="mobile-filter-close" aria-label="Close filters">×</button>
    </div>
    <div class="mobile-filter-body">${bodySectionsHtml}</div>
    <div class="mobile-filter-foot">
      <button type="button" id="mobileModalClearBtn" class="mobile-filter-foot-clear" disabled>Clear</button>
      <button type="button" id="mobileModalDoneBtn" class="mobile-filter-foot-done">Done</button>
    </div>
  `;

  document.body.appendChild(backdrop);
  document.body.appendChild(modal);

  $('mobileFilterBtn')?.addEventListener('click', openMobileFilterModal);
  $('mobileFilterClearBtn')?.addEventListener('click', clearPageFilters);
  $('mobileFilterCloseBtn')?.addEventListener('click', closeMobileFilterModal);
  $('mobileModalDoneBtn')?.addEventListener('click', closeMobileFilterModal);
  $('mobileModalClearBtn')?.addEventListener('click', clearPageFilters);
  backdrop.addEventListener('click', closeMobileFilterModal);

  const groupMap = new Map(groups.map((g) => [g.key, g]));
  modal.addEventListener('click', (e) => {
    const chip = e.target.closest('.mobile-filter-chip');
    if (!chip) return;
    const group = groupMap.get(chip.dataset.filterGroup);
    if (!group) return;
    const val = String(chip.dataset.filterValue || 'ALL');
    group.setValue(val);

    const desktopContainer = $(group.containerId);
    if (desktopContainer) {
      desktopContainer.querySelectorAll('.chip-btn').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset[group.attr] === val);
      });
    }
    syncMobileFilterControls();
    refresh(true);
  });

  if ($('mobileMessageSentDate')) {
    $('mobileMessageSentDate').addEventListener('change', (e) => {
      const val = e.target.value || '';
      if ($('messageSentDate')) $('messageSentDate').value = val;
      messageDateFilter = val ? 'CUSTOM' : 'ALL';
      messagePage = 1;
      document.querySelectorAll('#messageDateFilters .chip-btn').forEach((chip) => {
        chip.classList.toggle('active', messageDateFilter === 'ALL' && chip.dataset.messageDate === 'ALL');
      });
      syncMobileFilterControls();
      refresh(true);
    });
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && $('mobileFilterModal') && !$('mobileFilterModal').hidden) {
      closeMobileFilterModal();
    }
  });

  syncMobileFilterControls();
}

applyAdvisorUI();
mountMessagesSidebarLink();
mountMobileTabBar();
initMobileFilters();

const cachedInitialState = hydrateCachedState();
if (cachedInitialState) {
  state = cachedInitialState;
  render(true);
}
if ($('appShell')) $('appShell').hidden = false;

refresh(!cachedInitialState);

let lastStatusPollAt = Date.now();
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && Date.now() - lastStatusPollAt >= 15000) {
    lastStatusPollAt = Date.now();
    pollStatus();
  }
});

setInterval(() => {
  const fastWa =
    PAGE === 'whatsapp' &&
    ['Starting', 'Scan QR', 'Syncing session'].includes(state?.status);
  const now = Date.now();
  if (fastWa) {
    lastStatusPollAt = now;
    pollStatus();
    return;
  }
  if (!document.hidden && now - lastStatusPollAt >= 15000) {
    lastStatusPollAt = now;
    pollStatus();
  }
}, 2500);
