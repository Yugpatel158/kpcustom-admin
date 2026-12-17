const $ = (id) => document.getElementById(id);
const PAGE = document.body.dataset.page || 'overview';
const PREF_KEY = 'xyz_studio_prefs';

let state = null;
let lastStateHash = '';
let serviceFilter = 'ALL';
let maintenanceStatusFilter = 'ALL';
let msgFilter = 'ALL';
let customerServiceFilter = 'ALL';
let customerTenureFilter = 'ALL';
let customerPage = 1;
const CUSTOMERS_PER_PAGE = 25;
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

function getPrefs() {
  try {
    const raw = JSON.parse(localStorage.getItem(PREF_KEY) || '{}');
    return {
      advisorName: String(raw.advisorName || 'Studio Admin').trim() || 'Studio Admin',
      defaultService: ['PPF', 'Wrap', 'Coating'].includes(raw.defaultService) ? raw.defaultService : 'PPF',
      defaultYears: ['3', '5'].includes(String(raw.defaultYears)) ? String(raw.defaultYears) : '3',
    };
  } catch {
    return { advisorName: 'Studio Admin', defaultService: 'PPF', defaultYears: '3' };
  }
}

function savePrefs(prefs) {
  localStorage.setItem(PREF_KEY, JSON.stringify(prefs));
  applyAdvisorUI();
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
    throw Error('Session expired. Please sign in again.');
  }
  if (!r.ok) {
    const err = await r.json().catch(() => ({}));
    throw Error(err.error || `Request failed (${r.status})`);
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
    return { tone: 'connected', pillClass: 'sent', pillLabel: 'Live' };
  }
  if (s === 'Starting' || s === 'Scan QR' || s === 'Syncing session') {
    const pillLabel =
      s === 'Scan QR' ? 'Awaiting Scan' : s === 'Syncing session' ? 'Syncing' : 'Initializing';
    return { tone: 'pending', pillClass: 'pending', pillLabel };
  }
  if (s.includes('failed')) {
    return { tone: 'error', pillClass: 'review', pillLabel: 'Attention' };
  }
  if (s.includes('Desktop worker')) {
    return { tone: 'idle', pillClass: 'cancelled', pillLabel: 'Desktop Mode' };
  }
  return { tone: 'idle', pillClass: 'cancelled', pillLabel: 'Offline' };
}

function todayIST() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function getQueueMessages() {
  const today = todayIST();
  return (state?.messages || []).filter(
    (m) => ['sent', 'sending', 'review'].includes(m.status) || String(m.due || '') <= today
  );
}

function updateSharedHeader() {
  if (!state) return;

  const meta = getStatusMeta(state.status);
  if ($('headerWaPill')) {
    $('headerWaPill').dataset.tone = meta.tone;
  }
  if ($('headerWaText')) {
    $('headerWaText').textContent = `WhatsApp: ${state.status}`;
  }
}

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
  const jobs = state.jobs || [];
  const messages = getQueueMessages();
  const pendingCount = messages.filter((m) => m.status === 'pending').length;
  const sentCount = messages.filter((m) => m.status === 'sent').length;
  const reviewCount = messages.filter((m) => m.status === 'review').length;

  const week = getThisWeekRangeIST();
  const weekVisits = [];
  jobs.forEach((j) => {
    (j.maintenance || []).forEach((m, idx) => {
      if (m.due >= week.start && m.due <= week.end) {
        weekVisits.push({ job: j, milestone: m, yearNum: idx + 1 });
      }
    });
  });
  weekVisits.sort((a, b) => String(a.milestone.due).localeCompare(String(b.milestone.due)));

  const weekTotal = weekVisits.length;
  const weekPending = weekVisits.filter((v) => !v.milestone.completed).length;
  const weekDone = weekTotal - weekPending;

  const ppfCount = jobs.filter((j) => j.service === 'PPF').length;
  const wrapCount = jobs.filter((j) => j.service === 'Wrap').length;
  const coatCount = jobs.filter((j) => j.service === 'Coating').length;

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
        <div class="stat-value">${jobs.length}</div>
        <div class="stat-foot">${ppfCount} PPF · ${wrapCount} Wrap · ${coatCount} Coating</div>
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
                  <h3 class="record-title" style="font-size:19px;">${esc(j.name)} · ${esc(j.vehicle)}</h3>
                  <div class="record-meta">
                    <span class="plate-badge">${esc(j.plate)}</span>
                    <span class="service-badge" data-service="${esc(j.service)}">${esc(j.service)}</span>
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
    const latest = jobs.slice(-3).reverse();
    $('overviewJobs').innerHTML = latest.length
      ? latest
          .map((j) => {
            const done = (j.maintenance || []).filter((m) => m.completed).length;
            const total = (j.maintenance || []).length;
            return `
              <article class="record-card">
                <div class="record-head" style="margin-bottom:6px;">
                  <div>
                    <h3 class="record-title">${esc(j.name)} · ${esc(j.vehicle)}</h3>
                    <div class="record-meta">
                      <span class="plate-badge">${esc(j.plate)}</span>
                      <span>${done}/${total} visits done</span>
                    </div>
                  </div>
                  <span class="service-badge" data-service="${esc(j.service)}">${esc(j.service)}</span>
                </div>
              </article>
            `;
          })
          .join('')
      : `<div class="empty-state"><strong>No vehicles registered yet</strong><span>Use Add Customer to onboard your first bay job.</span></div>`;
  }

  if ($('overviewMessages')) {
    const latestMsgs = messages.slice(-3).reverse();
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
  PPF: 'Paint Protection Film (PPF)',
  Wrap: 'Bespoke Vinyl Wrap',
  Coating: '9H Ceramic Coating',
};

const DEFAULT_MAINT_WORK = {
  PPF: 'PPF edge & seam inspection, pH-neutral wash & hydrophobic top-coat',
  Wrap: 'Vinyl wrap edge inspection, gentle decontamination & UV sealant',
  Coating: '9H ceramic gloss check, decontamination wash & SiO2 topper',
};

function askCompleteDetails(job, due) {
  return new Promise((resolve) => {
    const modal = $('completeModal');
    const form = $('completeForm');
    const cancelBtn = $('completeCancel');
    if (!modal || !form) {
      resolve({
        due,
        workDone: DEFAULT_MAINT_WORK[job?.service] || 'Annual studio inspection & care completed',
        completedBy: getPrefs().advisorName,
        completedDate: todayIST(),
      });
      return;
    }

    $('completeModalSubtitle').textContent = `${job.name} · ${job.vehicle} (${job.plate}) — Due ${due}`;
    $('completeWorkDone').value = DEFAULT_MAINT_WORK[job?.service] || 'Annual studio inspection & care completed';
    $('completeBy').value = getPrefs().advisorName;
    $('completeDate').value = todayIST();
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
      cleanup({ due, workDone, completedBy, completedDate });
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

  const q = ($('search')?.value || '').trim().toLowerCase();
  const filtered = (state.jobs || []).filter((j) => {
    const matchesQuery =
      !q || [j.name, j.vehicle, j.plate, j.phone].join(' ').toLowerCase().includes(q);
    const matchesService = serviceFilter === 'ALL' || j.service === serviceFilter;
    const list = j.maintenance || [];
    const matchesStatus =
      maintenanceStatusFilter === 'ALL' ||
      (maintenanceStatusFilter === 'COMPLETED' && list.some((m) => m.completed)) ||
      (maintenanceStatusFilter === 'PENDING' && list.some((m) => !m.completed));
    return matchesQuery && matchesService && matchesStatus;
  });

  if (!filtered.length) {
    container.innerHTML = `
      <div class="empty-state">
        <strong>${(state.jobs || []).length ? 'No matching maintenance records found' : 'No vehicle records yet'}</strong>
        <span>${(state.jobs || []).length ? 'Try adjusting your search query, service, or completion filter.' : 'Register a completed detailing job on the Add Customer page.'}</span>
      </div>
    `;
    return;
  }

  container.innerHTML = filtered
    .slice()
    .reverse()
    .map((j) => {
      const list = j.maintenance || [];
      const doneCount = list.filter((m) => m.completed).length;
      const pct = list.length ? Math.round((doneCount / list.length) * 100) : 0;
      const serviceFull = SERVICE_FULL_NAMES[j.service] || j.service;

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
                  ? `<span class="milestone-done-pill">
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6"><polyline points="20 6 9 17 4 12"/></svg>
                      Done
                     </span>`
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
              <h3 class="record-title">${esc(j.name)} · ${esc(j.vehicle)}</h3>
              <div class="record-meta">
                <span class="plate-badge">${esc(j.plate)}</span>
                <span>${j.years}-Year Care (${doneCount}/${list.length} done by us)</span>
                <span aria-hidden="true">·</span>
                <span class="mono-meta">${esc(formatPhoneDisplay(j.phone))}</span>
              </div>
            </div>
            <span class="service-badge" data-service="${esc(j.service)}">${esc(j.service)}</span>
          </div>

          <div class="studio-work-box">
            <strong>Initial Studio Work Done:</strong> ${esc(serviceFull)}
            ${j.date ? ` · Completed on <span class="mono-meta">${esc(j.date)}</span>` : ''}
            ${j.customMessage ? `<div style="margin-top:4px;"><strong>Studio Note:</strong> ${esc(j.customMessage)}</div>` : ''}
          </div>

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
    if ($('waQueueBanner')) {
      const today = todayIST();
      const waitingDue = (state.messages || []).filter(
        (m) =>
          m.status === 'pending' &&
          String(m.due || '') <= today &&
          (state.jobs || []).find((j) => j.id === m.jobId)?.consent
      ).length;
      const banner = $('waQueueBanner');
      if (waitingDue > 0) {
        banner.hidden = false;
        banner.textContent =
          state.status === 'Connected'
            ? `${waitingDue} due message${waitingDue > 1 ? 's' : ''} in queue — dispatching automatically now.`
            : `${waitingDue} due message${waitingDue > 1 ? 's' : ''} safely queued — will send automatically as soon as WhatsApp connects.`;
      } else {
        banner.hidden = true;
        banner.textContent = '';
      }
    }

    const qrEl = $('qr');
    const qrStage = $('qrStage');
    const idleEl = $('waIdleState');
    const loadingEl = $('waLoadingState');
    const connectedEl = $('waConnectedState');
    const isDesktopRequired = String(state.status || '').includes('Desktop worker');
    const isConnected = state.status === 'Connected';
    const isQr = state.status === 'Scan QR' && Boolean(state.qr);
    const isLoading = state.status === 'Starting' || state.status === 'Syncing session' || (state.status === 'Scan QR' && !state.qr);

    if (idleEl) idleEl.hidden = isConnected || isQr || isLoading;
    if (loadingEl) loadingEl.hidden = !isLoading;
    if (connectedEl) connectedEl.hidden = !isConnected;
    if (qrStage && qrEl) {
      if (isQr) {
        qrEl.src = state.qr;
        qrEl.hidden = false;
        qrStage.hidden = false;
      } else {
        qrEl.hidden = true;
        qrStage.hidden = true;
      }
    }

    if (isLoading && $('waLoadingTitle') && $('waLoadingCopy')) {
      if (state.status === 'Syncing session') {
        $('waLoadingTitle').textContent = 'QR verified — syncing device';
        $('waLoadingCopy').textContent = 'Loading studio WhatsApp chats and activating the concierge queue.';
      } else {
        $('waLoadingTitle').textContent = 'Initializing WhatsApp engine';
        $('waLoadingCopy').textContent = 'Preparing encrypted session handshake. Your QR code will appear shortly.';
      }
    }

    if (isConnected) {
      if ($('waAccountName')) $('waAccountName').textContent = state.account?.name || 'Studio WhatsApp';
      if ($('waAccountPhone')) {
        $('waAccountPhone').textContent = state.account?.phone
          ? formatPhoneDisplay(state.account.phone)
          : 'Active Studio Device';
      }
    }

    if ($('waIdleTitle') && $('waIdleCopy')) {
      if (isDesktopRequired) {
        $('waIdleTitle').textContent = 'Desktop worker required for QR pairing';
        $('waIdleCopy').textContent =
          'Cloud deployment safely saves all queued messages in MongoDB Atlas. Run "npm start" on the studio PC to link WhatsApp and dispatch.';
      } else if (meta.tone === 'error') {
        $('waIdleTitle').textContent = 'WhatsApp pairing needs attention';
        $('waIdleCopy').textContent = 'The previous WhatsApp Web session could not be restored. Click below to generate a fresh QR code.';
      } else {
        $('waIdleTitle').textContent = 'Link your studio business phone';
        $('waIdleCopy').textContent =
          'Pair an authorized WhatsApp account to dispatch completion summaries and annual care reminders automatically.';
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
      $('connect').disabled = isConnected || isLoading || isDesktopRequired;
      $('connect').textContent = isConnected
        ? 'Device linked'
        : isQr
        ? 'Awaiting QR scan...'
        : isLoading
        ? 'Connecting...'
        : 'Link WhatsApp device';
    }
    if ($('disconnect')) {
      $('disconnect').disabled = isDesktopRequired || state.status === 'Disconnected';
    }
  }

  const msgEl = $('messages');
  if (!msgEl) return;

  const filtered = getQueueMessages()
    .slice()
    .reverse()
    .filter((m) => msgFilter === 'ALL' || m.status === msgFilter);

  if (!filtered.length) {
    msgEl.innerHTML = `
      <div class="empty-state">
        <strong>No notifications in this view</strong>
        <span>Service confirmations and upcoming 7-day reminders will appear here.</span>
      </div>
    `;
    return;
  }

  msgEl.innerHTML = filtered
    .map((m) => {
      const canRetry = ['review', 'sending'].includes(m.status);
      const statusClass = ['sent', 'pending', 'sending', 'review', 'cancelled'].includes(m.status)
        ? m.status
        : 'cancelled';
      return `
        <article class="message-card">
          <div class="message-head">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
              <span class="status-pill ${statusClass}">${esc(m.status)}</span>
              <span class="mono-meta">Due ${esc(m.due)}</span>
              ${m.phone ? `<span class="mono-meta">· +${esc(m.phone)}</span>` : ''}
            </div>
            ${
              canRetry
                ? `<button type="button" class="secondary sm" data-action="retry" data-id="${esc(m.id)}">Review / retry</button>`
                : ''
            }
          </div>
          <p class="message-text">${esc(m.text)}</p>
          ${m.error ? `<div class="message-error">${esc(m.error)}</div>` : ''}
        </article>
      `;
    })
    .join('');
}

function renderProfilePage() {
  const sumEl = $('profileSummary');
  if (!sumEl) return;

  const jobs = state.jobs || [];
  const messages = getQueueMessages();
  const sent = messages.filter((m) => m.status === 'sent').length;
  const pending = messages.filter((m) => m.status === 'pending').length;

  sumEl.innerHTML = `
    <div class="info-row"><span>Studio Brand</span><strong>KPCustom Detailing Studio</strong></div>
    <div class="info-row"><span>Timezone Schedule</span><strong>Asia/Kolkata (IST)</strong></div>
    <div class="info-row"><span>WhatsApp Status</span><strong>${esc(state.status)}</strong></div>
    <div class="info-row"><span>Total Protected Vehicles</span><strong>${jobs.length}</strong></div>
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

function renderCustomers() {
  const container = $('customersDirectory');
  if (!container) return;

  const SERVICE_NAMES = {
    PPF: 'Paint Protection Film',
    Wrap: 'Bespoke Vinyl Wrap',
    Coating: '9H Ceramic Coating',
  };

  const allJobs = state.jobs || [];
  if ($('customerStats')) {
    const ppfCount = allJobs.filter((j) => j.service === 'PPF').length;
    const wrapCount = allJobs.filter((j) => j.service === 'Wrap').length;
    const coatCount = allJobs.filter((j) => j.service === 'Coating').length;
    const y3 = allJobs.filter((j) => Number(j.years) === 3).length;
    const y5 = allJobs.filter((j) => Number(j.years) === 5).length;

    $('customerStats').innerHTML = `
      <div class="stat-card">
        <div class="stat-top">
          <span class="stat-label">Total customers</span>
          <span class="stat-icon" aria-hidden="true">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>
          </span>
        </div>
        <div class="stat-value">${allJobs.length}</div>
        <div class="stat-foot">${y3} (3-Yr) · ${y5} (5-Yr) packages</div>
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
          <span class="stat-label">Wrap vehicles</span>
          <span class="stat-icon sky" aria-hidden="true">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/></svg>
          </span>
        </div>
        <div class="stat-value">${wrapCount}</div>
        <div class="stat-foot">Bespoke Vinyl Wrap</div>
      </div>

      <div class="stat-card">
        <div class="stat-top">
          <span class="stat-label">Coating vehicles</span>
          <span class="stat-icon emerald" aria-hidden="true">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2.69l5.66 5.66a8 8 0 1 1-11.31 0z"/></svg>
          </span>
        </div>
        <div class="stat-value">${coatCount}</div>
        <div class="stat-foot">9H Ceramic Coating</div>
      </div>
    `;
  }

  const q = ($('customerSearch')?.value || '').trim().toLowerCase();
  const filtered = allJobs.filter((j) => {
    const matchesQuery =
      !q || [j.name, j.phone, j.vehicle, j.plate, j.service].join(' ').toLowerCase().includes(q);
    const matchesService = customerServiceFilter === 'ALL' || j.service === customerServiceFilter;
    const matchesTenure = customerTenureFilter === 'ALL' || String(j.years) === customerTenureFilter;
    return matchesQuery && matchesService && matchesTenure;
  });

  const metaEl = $('customerCountMeta');
  const pagEl = $('customersPagination');

  if (!filtered.length) {
    if (metaEl) {
      metaEl.innerHTML = `<span>Showing <strong>0</strong> of <strong>${allJobs.length}</strong> customers</span>`;
    }
    if (pagEl) {
      pagEl.hidden = true;
      pagEl.innerHTML = '';
    }
    container.innerHTML = `
      <div class="empty-state">
        <strong>${allJobs.length ? 'No matching customers found' : 'No customers registered yet'}</strong>
        <span>${allJobs.length ? 'Try adjusting your search query or service/tenure filters.' : 'Use Add Customer to register your first customer and vehicle.'}</span>
      </div>
    `;
    return;
  }

  const ordered = filtered.slice().reverse();
  const totalPages = Math.max(1, Math.ceil(ordered.length / CUSTOMERS_PER_PAGE));
  if (customerPage > totalPages) customerPage = totalPages;
  if (customerPage < 1) customerPage = 1;

  const startIdx = (customerPage - 1) * CUSTOMERS_PER_PAGE;
  const pageItems = ordered.slice(startIdx, startIdx + CUSTOMERS_PER_PAGE);
  const startNum = startIdx + 1;
  const endNum = startIdx + pageItems.length;

  if (metaEl) {
    metaEl.innerHTML = `
      <span>Showing <strong>${startNum}–${endNum}</strong> of <strong>${ordered.length}</strong> customer${ordered.length === 1 ? '' : 's'}${ordered.length !== allJobs.length ? ` (filtered from ${allJobs.length})` : ''}</span>
      <span>Page <strong>${customerPage}</strong> of <strong>${totalPages}</strong> · ${CUSTOMERS_PER_PAGE} per page</span>
    `;
  }

  const rows = pageItems
    .map((j) => {
      const endObj = j.date ? calcAnniversary(j.date, Number(j.years || 3)) : null;
      const endDate = endObj ? endObj.toISOString().slice(0, 10) : '';
      return `
        <tr>
          <td data-label="Customer">
            <div class="cell-stack">
              <span class="cust-name-cell">${esc(j.name)}</span>
              <span class="status-pill ${j.consent ? 'sent' : 'cancelled'}">${j.consent ? 'WhatsApp Active' : 'Opted Out'}</span>
            </div>
          </td>
          <td data-label="Mobile"><span class="mono-meta" style="color:var(--text-primary);font-weight:500;">${esc(formatPhoneDisplay(j.phone))}</span></td>
          <td data-label="Car Name">
            <strong>${esc(j.vehicle)}</strong>
          </td>
          <td data-label="Car Number"><span class="plate-badge">${esc(j.plate)}</span></td>
          <td data-label="Service">
            <div class="cell-stack">
              <span class="service-badge" data-service="${esc(j.service)}">${esc(j.service)}</span>
              <span class="cust-sub-cell">${esc(SERVICE_NAMES[j.service] || j.service)}</span>
            </div>
          </td>
          <td data-label="Tenure">
            <div class="cell-stack">
              <span class="tenure-pill">${esc(j.years)} Years</span>
              ${j.date ? `<span class="cust-sub-cell mono-meta">${esc(j.date)}${endDate ? ` → ${esc(endDate)}` : ''}</span>` : ''}
            </div>
          </td>
          <td data-label="Actions">
            <div style="display:flex;justify-content:flex-end;gap:8px;">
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

  if (pagEl) {
    if (totalPages <= 1) {
      pagEl.hidden = true;
      pagEl.innerHTML = '';
    } else {
      const range = buildPageRange(customerPage, totalPages);
      const buttons = range
        .map((item) =>
          item === '...'
            ? `<span class="page-ellipsis">…</span>`
            : `<button type="button" class="page-btn ${item === customerPage ? 'active' : ''}" data-page-num="${item}" ${item === customerPage ? 'aria-current="page"' : ''}>${item}</button>`
        )
        .join('');

      pagEl.hidden = false;
      pagEl.innerHTML = `
        <span class="pagination-info">Showing ${startNum}–${endNum} of ${ordered.length}</span>
        <div class="pagination-controls">
          <button type="button" class="page-btn" data-page-num="${customerPage - 1}" ${customerPage === 1 ? 'disabled' : ''}>Prev</button>
          ${buttons}
          <button type="button" class="page-btn" data-page-num="${customerPage + 1}" ${customerPage === totalPages ? 'disabled' : ''}>Next</button>
        </div>
      `;
    }
  }
}

function render(force = false) {
  if (!state) return;
  const nextHash = JSON.stringify({
    status: state.status,
    qr: state.qr,
    account: state.account,
    lastError: state.lastError,
    jobs: state.jobs,
    messages: state.messages,
  });
  if (!force && nextHash === lastStateHash) return;
  lastStateHash = nextHash;

  updateSharedHeader();
  if (PAGE === 'overview') renderOverview();
  if (PAGE === 'customers') renderCustomers();
  if (PAGE === 'maintenance') renderMaintenance();
  if (PAGE === 'whatsapp') renderWhatsAppPage();
  if (PAGE === 'profile') renderProfilePage();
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
  const years = Number(fd.get('years') || 3);
  const dateStr = String(fd.get('date') || '');
  const customMessage = String(fd.get('customMessage') || '').trim();

  $('prevVehicle').textContent = vehicle;
  $('prevOwner').textContent = `${name} · +91 ${phoneDisplay}`;
  $('prevPlate').textContent = plate;
  $('prevPkg').textContent = `${service} · ${years}-Year Annual Free Maintenance`;

  const rows = [];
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

function syncFormPills(serviceVal = 'PPF', yearsVal = '3') {
  if (!$('serviceSelect') || !$('yearsSelect')) return;
  $('serviceSelect').value = serviceVal;
  document.querySelectorAll('#servicePills .seg-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.serviceChoice === serviceVal);
  });

  $('yearsSelect').value = String(yearsVal);
  document.querySelectorAll('#yearsPills .seg-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.yearsChoice === String(yearsVal));
  });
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

async function refresh(forceRender = false) {
  try {
    state = await api('state');
  } catch {
    state = null;
    lastStateHash = '';
    const nextPath = PAGE === 'overview' ? '' : '?next=' + encodeURIComponent(location.pathname);
    location.replace('/' + nextPath);
    return;
  }

  if ($('appShell')) $('appShell').hidden = false;
  applyAdvisorUI();
  render(forceRender);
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
  await api('logout', {});
  location.href = '/';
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
  if (input) input.classList.toggle('is-invalid', Boolean(message));
}

function validateAddCustomerForm(form, { requireConsent = true } = {}) {
  const fd = new FormData(form);
  const name = String(fd.get('name') || '').trim();
  const phoneDigits = String(fd.get('phone') || '').replace(/\D/g, '');
  const vehicle = String(fd.get('vehicle') || '').trim();
  const plate = String(fd.get('plate') || '').trim().toUpperCase();
  const service = String(fd.get('service') || '');
  const date = String(fd.get('date') || '').trim();
  const years = String(fd.get('years') || '');
  const customMessage = String(fd.get('customMessage') || '').trim();
  const consent = fd.get('consent') === 'on';

  const errors = {};
  if (name.length < 2) errors.name = 'Customer name is required (at least 2 characters).';
  if (!/^\d{10}$/.test(phoneDigits)) errors.phone = 'Enter an exact 10-digit mobile number after +91.';
  if (vehicle.length < 2) errors.vehicle = 'Vehicle model is required (at least 2 characters).';
  if (!/^[A-Z0-9 -]{4,15}$/.test(plate)) {
    errors.plate = 'Enter a valid registration number (4–15 alphanumeric characters).';
  }
  if (!['PPF', 'Wrap', 'Coating'].includes(service)) {
    errors.service = 'Select a valid service package.';
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date))) {
    errors.date = 'Select a valid completion date.';
  }
  if (!['3', '5'].includes(years)) {
    errors.years = 'Select a valid maintenance package duration.';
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
    phone: '91' + phoneDigits,
    vehicle,
    plate,
    service,
    date,
    years: Number(years),
    customMessage,
    consent,
  };
}

if ($('job')) {
  const form = $('job');
  const prefs = getPrefs();
  setDate();
  syncFormPills(prefs.defaultService, prefs.defaultYears);

  if ($('phoneInput')) {
    $('phoneInput').addEventListener('input', (e) => {
      e.target.value = e.target.value.replace(/\D/g, '').slice(0, 10);
    });
  }

  $('servicePills').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-service-choice]');
    if (!btn) return;
    setFieldError(form, 'service', '');
    syncFormPills(btn.dataset.serviceChoice, $('yearsSelect').value);
  });

  $('yearsPills').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-years-choice]');
    if (!btn) return;
    setFieldError(form, 'years', '');
    syncFormPills($('serviceSelect').value, btn.dataset.yearsChoice);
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
        const latestPrefs = getPrefs();
        setDate();
        syncFormPills(latestPrefs.defaultService, latestPrefs.defaultYears);
      }, 'Service entry saved & WhatsApp notifications queued.');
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
    if (state) renderCustomers();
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
    if (state) renderCustomers();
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
    if (state) renderCustomers();
  });
}

if ($('customersPagination')) {
  $('customersPagination').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-page-num]');
    if (!btn || btn.disabled) return;
    const target = Number(btn.dataset.pageNum);
    if (!Number.isFinite(target) || target < 1) return;
    customerPage = target;
    if (state) renderCustomers();
    $('customersCard')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
}

function openEditCustomerModal(job) {
  const modal = $('editCustomerModal');
  const form = $('editCustomerForm');
  const cancelBtn = $('editCustomerCancel');
  if (!modal || !form || !job) return;

  const digits = String(job.phone || '').replace(/\D/g, '');
  const phone10 = digits.length === 12 && digits.startsWith('91') ? digits.slice(2) : digits.slice(-10);

  form.elements.name.value = job.name || '';
  form.elements.phone.value = phone10;
  form.elements.vehicle.value = job.vehicle || '';
  form.elements.plate.value = job.plate || '';
  form.elements.service.value = job.service || 'PPF';
  form.elements.years.value = String(job.years || 3);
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
    const payload = validateAddCustomerForm(form, { requireConsent: false });
    if (!payload) return;

    const saveBtn = $('editCustomerSave');
    saveBtn.disabled = true;
    try {
      await action(async () => {
        await api(`jobs/${job.id}/update`, payload);
        closeModal();
      }, `Updated customer details for ${payload.name}.`);
    } finally {
      saveBtn.disabled = false;
    }
  };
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
        message: `Delete ${job.name || 'this customer'} and all of their scheduled WhatsApp messages? This cannot be undone.`,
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
    if (state) renderMaintenance();
  });
}

if ($('jobFilters')) {
  $('jobFilters').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-service-filter]');
    if (!btn) return;
    serviceFilter = btn.dataset.serviceFilter;
    document.querySelectorAll('#jobFilters .chip-btn').forEach((c) => {
      c.classList.toggle('active', c === btn);
    });
    if (state) renderMaintenance();
  });
}

if ($('maintenanceStatusFilters')) {
  $('maintenanceStatusFilters').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-maint-status]');
    if (!btn) return;
    maintenanceStatusFilter = btn.dataset.maintStatus;
    document.querySelectorAll('#maintenanceStatusFilters .chip-btn').forEach((c) => {
      c.classList.toggle('active', c === btn);
    });
    if (state) renderMaintenance();
  });
}

async function handleCompleteAction(id, due) {
  const job = (state?.jobs || []).find((x) => x.id === id);
  if (!job) return;
  const details = await askCompleteDetails(job, due);
  if (!details) return;
  await action(
    () => api(`jobs/${id}/complete`, details),
    `Saved maintenance details for ${due}.`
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

// WhatsApp page handlers
if ($('connect')) {
  $('connect').addEventListener('click', async () => {
    $('connect').disabled = true;
    try {
      await action(() => api('connect', {}), 'Initializing WhatsApp studio session...');
    } finally {
      if (state) renderWhatsAppPage();
    }
  });
}

if ($('disconnect')) {
  $('disconnect').addEventListener('click', async () => {
    if (state?.status === 'Connected') {
      const ok = await askConfirm({
        title: 'Unlink studio WhatsApp?',
        message: 'This logs out the linked business phone session. You will need to scan a new QR code to resume automatic reminders.',
        confirmLabel: 'Unlink WhatsApp',
        danger: true,
      });
      if (!ok) return;
    }
    await action(() => api('disconnect', {}), 'WhatsApp session unlinked.');
  });
}

if ($('msgFilters')) {
  $('msgFilters').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-msg-filter]');
    if (!btn) return;
    msgFilter = btn.dataset.msgFilter;
    document.querySelectorAll('#msgFilters .chip-btn').forEach((c) => {
      c.classList.toggle('active', c === btn);
    });
    if (state) renderWhatsAppPage();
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
  const prefs = getPrefs();
  $('prefAdvisorName').value = prefs.advisorName;
  $('prefDefaultService').value = prefs.defaultService;
  $('prefDefaultYears').value = prefs.defaultYears;

  $('profileForm').addEventListener('submit', (e) => {
    e.preventDefault();
    savePrefs({
      advisorName: $('prefAdvisorName').value.trim() || 'Studio Admin',
      defaultService: $('prefDefaultService').value,
      defaultYears: $('prefDefaultYears').value,
    });
    setNotice('Studio advisor preferences saved.', 'success');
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
    <a href="/customers.html" class="mobile-tab ${PAGE === 'customers' ? 'active' : ''}">
      <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/></svg>
      <span>Customers</span>
    </a>
    <a href="/add-customer.html" class="mobile-tab is-add ${PAGE === 'add-customer' ? 'active' : ''}">
      <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
      <span>Add</span>
    </a>
    <a href="/maintenance.html" class="mobile-tab ${PAGE === 'maintenance' ? 'active' : ''}">
      <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/></svg>
      <span>Care</span>
    </a>
    <a href="/whatsapp.html" class="mobile-tab ${PAGE === 'whatsapp' ? 'active' : ''}">
      <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>
      <span>WhatsApp</span>
    </a>
  `;
  shell.appendChild(nav);
}

applyAdvisorUI();
mountMobileTabBar();
refresh(true);
setInterval(() => {
  const fastWa =
    PAGE === 'whatsapp' &&
    ['Starting', 'Scan QR', 'Syncing session'].includes(state?.status);
  if (fastWa || !document.hidden) refresh(false);
}, 2500);
