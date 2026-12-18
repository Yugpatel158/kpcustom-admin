const $ = (id) => document.getElementById(id);

function setLoginNotice(message = '', type = 'error') {
  const el = $('loginNotice');
  if (!el) return;
  if (!message) {
    el.textContent = '';
    el.removeAttribute('data-type');
    return;
  }
  el.dataset.type = type;
  el.textContent = message;
}

if ($('togglePwd') && $('loginPassword')) {
  $('togglePwd').addEventListener('click', () => {
    const input = $('loginPassword');
    const showing = input.type === 'text';
    input.type = showing ? 'password' : 'text';
    $('togglePwd').setAttribute('aria-label', showing ? 'Show password' : 'Hide password');
  });
}

if ($('loginForm')) {
  $('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const submitBtn = $('loginSubmit');
    const card = $('loginCard');
    const password = $('loginPassword')?.value || '';
    submitBtn.disabled = true;

    try {
      const res = await fetch('/api/login', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          'X-KP-Request': '1',
        },
        body: JSON.stringify({ password }),
      });

      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        if (res.status === 401) {
          throw new Error('Invalid administrator password. Please try again.');
        }
        throw new Error(err.error || `Sign-in failed (${res.status})`);
      }

      setLoginNotice('');
      e.target.reset();

      const params = new URLSearchParams(location.search);
      const rawNext = params.get('next');
      const next = rawNext && rawNext.endsWith('.html') ? rawNext.slice(0, -5) : rawNext;
      const allowedNext = new Set([
        '/',
        '/customers',
        '/add-customer',
        '/maintenance',
        '/messages',
        '/whatsapp',
        '/profile',
      ]);
      location.replace(next && allowedNext.has(next) ? next : '/');
    } catch (err) {
      setLoginNotice(err.message, 'error');
      if (card) {
        card.classList.remove('shake');
        void card.offsetWidth;
        card.classList.add('shake');
      }
    } finally {
      submitBtn.disabled = false;
    }
  });
}
