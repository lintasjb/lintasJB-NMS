/* lintasJB VPN & Routing — standalone subdomain shell */
import * as api from './api.js';
import { state, applyBootstrap } from './state.js';
import { esc, icon, fmt, toast, modal, ROLE_LABEL, closeAllOverlays } from './ui.js';
import { runCleanup } from './lifecycle.js';

const ROUTES = {
  vpn: { title: 'Management VPN', subtitle: 'VPN L2TP/IPsec Server VPS dan PPP/VPN MikroTik RouterOS' },
  routing: { title: 'Routing', subtitle: 'Static route subnet VPN di VPS dan tabel /ip/route MikroTik' },
};

const PAGE_LOADERS = {
  vpn: () => import('./pages/vpn.js'),
  routing: () => import('./pages/routing.js'),
};

const appEl = document.getElementById('app');
const authScreen = document.getElementById('auth-screen');
const bootScreen = document.getElementById('boot-screen');
let liveView = document.getElementById('view');

let shellWired = false;
let refreshing = false;
let renderSeq = 0;
let currentPage = '';
let configuredNmsUrl = '';

function resolveNmsUrl() {
  if (configuredNmsUrl) return configuredNmsUrl.replace(/\/+$/, '');
  const { protocol, hostname, port } = window.location;
  if (hostname.startsWith('vpn.')) {
    return `${protocol}//nms.${hostname.slice(4)}`;
  }
  if (port === '8788') {
    return `${protocol}//${hostname}:8787`;
  }
  return 'https://nms.lintasjb.com';
}

function updateNmsLinks() {
  const href = resolveNmsUrl();
  for (const el of document.querySelectorAll('[data-nms-link]')) {
    el.setAttribute('href', href);
  }
  if (window.__VPN_STANDALONE__) {
    window.__VPN_STANDALONE__.nmsUrl = href;
  }
}

function parseHash() {
  const raw = (location.hash || '#/vpn').replace(/^#\/?/, '');
  const [viewPart] = raw.split('?');
  return ROUTES[viewPart] ? viewPart : 'vpn';
}

function navigateVpn(view) {
  const safe = ROUTES[view] ? view : 'vpn';
  const next = `#/${safe}`;
  if (location.hash === next) renderRoute();
  else location.hash = next;
}

window.__VPN_STANDALONE__ = {
  nmsUrl: resolveNmsUrl(),
  navigate: navigateVpn,
};

function branding() {
  return state.settings.branding || {};
}

function applyBranding() {
  const b = branding();
  const logo = !b.logo || b.logo === '/assets/logo.svg' ? '/assets/lintasjb-mark.png' : b.logo;
  for (const img of document.querySelectorAll('[data-logo]')) {
    if (img.getAttribute('src') !== logo) img.src = logo;
  }
  for (const el of document.querySelectorAll('[data-company]')) {
    el.textContent = b.companyName || 'lintasJB';
  }
  for (const el of document.querySelectorAll('[data-brand-tagline]')) {
    el.textContent = b.tagline || 'VPN Tunnel & Static Routing';
  }
  const accent = /^#[0-9a-fA-F]{6}$/.test(String(b.accent || '')) ? b.accent : '#22d3ee';
  const accent2 = /^#[0-9a-fA-F]{6}$/.test(String(b.accent2 || '')) ? b.accent2 : '#a3e635';
  document.documentElement.style.setProperty('--accent', accent);
  document.documentElement.style.setProperty('--accent-2', accent2);
  const favicon = document.querySelector('link[rel="icon"]');
  if (favicon) favicon.href = logo;
  updateNmsLinks();
}

function showBoot(show) {
  bootScreen?.classList.toggle('hidden', !show);
}

function showAuthError(form, message) {
  if (!form) return;
  const box = form.querySelector('[data-auth-error]');
  if (!box) return;
  box.textContent = message;
  box.classList.toggle('hidden', !message);
}

function showAuth(message = '') {
  closeAllOverlays();
  appEl?.classList.add('hidden');
  authScreen?.classList.remove('hidden');
  showBoot(false);
  updateNmsLinks();
  if (message) {
    showAuthError(authScreen?.querySelector('#login-form'), message);
  }
}

async function loadBootstrap() {
  let data;
  try {
    data = await api.bootstrap(api.getProjectId());
  } catch (err) {
    if (err?.status !== 403 || !api.getProjectId()) throw err;
    api.setProjectId('');
    data = await api.bootstrap('');
  }
  if (data.nmsUrl) configuredNmsUrl = data.nmsUrl;
  applyBootstrap(data);
  if (data.project?.id) api.setProjectId(data.project.id);
  applyBranding();
  updateShell();
  return data;
}

function updateShell() {
  const projectSelect = document.getElementById('project-select');
  if (projectSelect) {
    projectSelect.innerHTML =
      (state.projects || [])
        .map(
          (p) =>
            `<option value="${esc(p.id)}" ${p.id === state.projectId ? 'selected' : ''}>${esc(p.name)}${p.code ? ` · ${esc(p.code)}` : ''}</option>`
        )
        .join('') || '<option value="">Belum ada project</option>';
  }

  for (const el of document.querySelectorAll('[data-project-name]')) {
    el.textContent = state.project?.name || 'Belum ada project';
  }

  const user = state.user || {};
  for (const el of document.querySelectorAll('[data-user-name]')) {
    el.textContent = user.name || 'Pengguna';
  }
  for (const el of document.querySelectorAll('[data-user-role]')) {
    el.textContent = ROLE_LABEL[user.role] || user.role || 'Operator';
  }
  for (const el of document.querySelectorAll('[data-user-initials]')) {
    el.textContent = fmt.initials(user.name || 'NA');
  }
}

async function enterApp() {
  showBoot(true);
  authScreen?.classList.add('hidden');
  appEl?.classList.add('hidden');
  try {
    await loadBootstrap();
    appEl?.classList.remove('hidden');
    showBoot(false);
    wireShell();
    updateShell();
    applyBranding();
    if (!location.hash) history.replaceState(null, '', '#/vpn');
    await renderRoute();
  } catch (err) {
    showBoot(false);
    if (err?.status === 401 || err?.status === 403) {
      api.clearSession();
      showAuth(err.message || 'Silakan login dengan akun operator atau administrator.');
    } else {
      showAuth('Gagal memuat data dari server VPN. Pastikan layanan aktif.');
      toast.error('Tidak dapat membuka Portal VPN', err?.message || 'Periksa koneksi server.');
    }
  }
}

async function refreshAll() {
  if (refreshing) return;
  refreshing = true;
  try {
    await loadBootstrap();
    updateShell();
    if (!appEl.classList.contains('hidden')) await renderRoute();
  } catch (err) {
    if (err?.status === 401 || err?.status === 403) {
      api.clearSession();
      showAuth(err.message);
      return;
    }
    toast.error('Gagal menyegarkan data', err?.message || 'Server tidak merespons.');
  } finally {
    refreshing = false;
  }
}

async function renderRoute() {
  if (appEl.classList.contains('hidden')) return;
  const seq = ++renderSeq;
  const view = parseHash();
  const meta = ROUTES[view] || ROUTES.vpn;
  const loader = PAGE_LOADERS[view] || PAGE_LOADERS.vpn;

  runCleanup();
  currentPage = view;
  closeAllOverlays();

  const previousView = liveView;
  const nextView = document.createElement('main');
  nextView.id = 'view';
  nextView.className = 'view';
  previousView.replaceWith(nextView);
  liveView = nextView;

  document.querySelectorAll('.nav-item[data-nav]').forEach((item) => {
    item.classList.toggle('active', item.dataset.nav === view);
  });
  const titleEl = document.getElementById('page-title');
  const subEl = document.getElementById('page-subtitle');
  if (titleEl) titleEl.textContent = meta.title;
  if (subEl) subEl.textContent = meta.subtitle;
  document.title = `${meta.title} · lintasJB VPN & Routing`;
  liveView.innerHTML = `<div class="page"><div class="empty"><div class="boot-spinner"></div><span>Memuat ${esc(meta.title)}…</span></div></div>`;
  appEl.classList.remove('sidebar-open');

  try {
    const mod = await loader();
    if (seq !== renderSeq) return;
    liveView.innerHTML = '';
    const cleanup = await mod.render(liveView, {});
    if (typeof cleanup === 'function') {
      import('./lifecycle.js').then(({ onCleanup }) => onCleanup(cleanup));
    }
  } catch (err) {
    console.error('[vpn-route]', err);
    liveView.innerHTML = `<div class="page"><div class="awg">${icon('alert-triangle')} Gagal memuat halaman: ${esc(err.message || '')}</div></div>`;
  }
}

function openUserMenu() {
  const user = state.user || {};
  modal({
    title: user.name || 'Pengguna',
    subtitle: `${ROLE_LABEL[user.role] || user.role || 'Operator'}${user.company ? ` · ${user.company}` : ''}`,
    iconName: 'user',
    size: 'sm',
    body: `<div class="license-panel">
      <div class="license-panel__top">
        <div><div class="license-plan" style="font-size:17px">${esc(user.name || 'Pengguna')}</div><div class="license-customer">${esc(user.email || '')}</div></div>
        <div class="avatar">${esc(fmt.initials(user.name))}</div>
      </div>
      <div class="license-grid" style="grid-template-columns:1fr 1fr">
        <div><span>Role</span><b>${esc(ROLE_LABEL[user.role] || user.role || '—')}</b></div>
        <div><span>Status</span><b>${esc(user.status === 'disabled' ? 'Nonaktif' : 'Aktif')}</b></div>
      </div>
    </div>
    <div class="hint mt-2">${icon('shield')} Terhubung ke data project lintasJB NMS melalui subdomain khusus VPN &amp; Routing.</div>`,
    footer: `<a class="btn btn-soft" href="${esc(resolveNmsUrl())}">${icon('external')} Buka NMS</a>
      <button class="btn btn-danger" data-logout>${icon('logout')} Keluar</button>`,
    onMount(ui, root) {
      root.querySelector('[data-logout]')?.addEventListener('click', () => {
        ui.close();
        api.clearSession();
        window.location.hash = '#/vpn';
        window.location.reload();
      });
    },
  });
}

function wireAuth() {
  if (!authScreen) return;
  authScreen.querySelectorAll('[data-toggle-password]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const input = btn.parentElement?.querySelector('input');
      if (!input) return;
      input.type = input.type === 'password' ? 'text' : 'password';
      btn.innerHTML = icon(input.type === 'password' ? 'eye' : 'lock');
    });
  });

  const loginForm = authScreen.querySelector('#login-form');
  loginForm?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const submit = loginForm.querySelector('button[type="submit"]');
    const email = loginForm.querySelector('[name="email"]').value.trim();
    const password = loginForm.querySelector('[name="password"]').value;
    const remember = loginForm.querySelector('[name="remember"]').checked;
    showAuthError(loginForm, '');
    submit.disabled = true;
    const original = submit.innerHTML;
    submit.innerHTML = '<span class="boot-spinner" style="width:15px;height:15px;border-width:1.5px"></span><span>Menghubungkan…</span>';
    try {
      const res = await api.auth.login(email, password);
      api.setSession({ token: res.token, user: res.user, remember });
      await enterApp();
    } catch (err) {
      showAuthError(loginForm, err.message || 'Login gagal. Periksa email dan password.');
    } finally {
      submit.disabled = false;
      submit.innerHTML = original;
    }
  });
}

function wireShell() {
  if (shellWired) return;
  shellWired = true;

  document.addEventListener('click', (event) => {
    const nav = event.target.closest('[data-nav]');
    if (nav) {
      event.preventDefault();
      navigateVpn(nav.dataset.nav);
      return;
    }
    if (event.target.closest('[data-user-menu]')) {
      event.preventDefault();
      openUserMenu();
    }
  });

  document.getElementById('project-select')?.addEventListener('change', (event) => {
    api.setProjectId(event.target.value);
    toast.info('Mengganti project', 'Memuat data VPN & routing project terpilih…');
    refreshAll();
  });

  document.getElementById('sidebar-collapse')?.addEventListener('click', () => {
    const collapsed = document.body.classList.toggle('sidebar-collapsed');
    localStorage.setItem('lintasjb.sidebar', collapsed ? 'collapsed' : 'open');
  });

  document.getElementById('mobile-menu')?.addEventListener('click', (event) => {
    event.stopPropagation();
    appEl?.classList.toggle('sidebar-open');
  });

  document.addEventListener('click', (event) => {
    if (!appEl?.classList.contains('sidebar-open')) return;
    if (event.target.closest('.sidebar') || event.target.closest('#mobile-menu')) return;
    appEl.classList.remove('sidebar-open');
  });

  window.addEventListener('nms:unauthorized', () => {
    showAuth('Sesi berakhir. Silakan login kembali.');
  });
  window.addEventListener('hashchange', () => {
    if (!appEl.classList.contains('hidden')) renderRoute();
  });

  if (localStorage.getItem('lintasjb.sidebar') === 'collapsed') {
    document.body.classList.add('sidebar-collapsed');
  }
}

async function start() {
  applyBranding();
  wireAuth();
  if (api.getToken()) {
    await enterApp();
  } else {
    showAuth();
  }
}

start();
