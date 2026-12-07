/* lintasJB NMS — Menu Routing (Static Route VPS via VPN & RouterOS /ip/route) */
import * as api from '../api.js';
import { state } from '../state.js';
import {
  esc, icon, fmt, toast, errorToast, empty, modal, confirmDialog,
  field, select, formValues,
} from '../ui.js';
import { navigate } from '../router.js';

export async function render(view) {
  let tab = 'vps';
  let overview = null;
  let selectedRouterId = '';
  let routerData = null;
  let routerLoading = false;
  let routerError = '';
  let routeFilter = 'all';
  let routeSearch = '';

  view.innerHTML = `<div class="page">
    <div class="page-toolbar">
      <div><h2>Routing Jaringan</h2><p>Kelola static route subnet di VPS (lewat tunnel VPN) dan tabel routing MikroTik RouterOS (/ip/route).</p></div>
      <div class="page-toolbar__right">
        <button class="btn btn-soft btn-sm" data-go-vpn>${icon('shield')} Management VPN</button>
        <button class="btn btn-soft btn-sm" data-reload>${icon('refresh')} Muat ulang</button>
        <button class="btn btn-primary btn-sm" data-add-vps-route>${icon('plus')} Tambah Route VPS</button>
        <button class="btn btn-primary btn-sm hidden" data-add-router-route>${icon('plus')} Tambah Route RouterOS</button>
      </div>
    </div>
    <div class="device-tabs">
      <div class="seg-tabs" id="routing-tabs">
        <button class="seg-tab active" data-tab="vps">${icon('route')} Static Route VPS</button>
        <button class="seg-tab" data-tab="mikrotik">${icon('router')} IP Route MikroTik</button>
      </div>
      <span class="muted" style="font-size:10px" id="routing-summary">—</span>
    </div>
    <div id="routing-content"><div class="empty"><div class="boot-spinner"></div><span>Memuat data routing…</span></div></div>
  </div>`;

  const content = view.querySelector('#routing-content');
  const summary = view.querySelector('#routing-summary');
  const addVpsBtn = view.querySelector('[data-add-vps-route]');
  const addRouterBtn = view.querySelector('[data-add-router-route]');

  async function loadOverview() {
    if (!state.projectId) {
      overview = { vps: { supported: false, routes: [], vpnClients: [] }, routers: [] };
      return;
    }
    overview = await api.routing.overview(state.projectId);
    const routers = overview.routers || [];
    if (!selectedRouterId || !routers.some((r) => r.id === selectedRouterId)) {
      selectedRouterId = routers[0]?.id || '';
    }
  }

  async function loadRouterRoutes() {
    if (!selectedRouterId || !state.projectId) {
      routerData = null;
      routerError = '';
      return;
    }
    routerLoading = true;
    routerError = '';
    draw();
    try {
      routerData = await api.routing.routerRoutes(selectedRouterId, state.projectId);
    } catch (err) {
      routerData = null;
      routerError = err.message;
    } finally {
      routerLoading = false;
      draw();
    }
  }

  function vpsHtml() {
    const vps = overview?.vps || { routes: [], vpnClients: [] };
    const routes = vps.routes || [];
    const activeKernelCount = routes.filter((r) => r.activeInKernel).length;
    return `
      <section class="integration-card">
        <div class="ic-head">
          <div class="ic-logo">${icon('route')}</div>
          <div class="ic-title">
            <b>Static Route VPS → Tunnel VPN ${vps.supported ? '<span class="pill pill--ok">Kernel Terhubung</span>' : '<span class="pill">Mode Lokal</span>'}</b>
            <span>Subnet LAN/ONT/OLT di balik MikroTik agar dapat di-ping &amp; dimonitor oleh NMS melalui L2TP VPN.</span>
          </div>
          <div class="row">
            <span class="pill">${fmt.num(activeKernelCount)}/${fmt.num(routes.length)} aktif di kernel</span>
          </div>
        </div>
        ${vps.error ? `<div class="ic-body"><div class="awg">${icon('alert-triangle')} ${esc(vps.error)}</div></div>` : ''}
      </section>
      <section class="panel">
        <div class="panel-head">
          <div>
            <h3>${icon('network')} Daftar Static Route VPS (${esc(state.project?.name || 'Project')})</h3>
            <p>Route hanya bisa diarahkan ke akun VPN milik project ini dan diterapkan otomatis setiap tunnel terhubung.</p>
          </div>
        </div>
        ${routes.length ? `<div class="table-wrap"><table class="data-table">
          <thead><tr><th>Subnet Tujuan</th><th>Gateway VPN</th><th>Tunnel</th><th>Status Kernel</th><th>Catatan</th><th></th></tr></thead>
          <tbody>${routes.map((r) => `<tr>
            <td><b class="mono">${esc(r.dstSubnet)}</b></td>
            <td class="mono">${esc(r.vpnUsername || '—')} <span class="dim">(${esc(r.viaTunnelIp)})</span></td>
            <td>${r.tunnelConnected ? `<span class="pill pill--ok">Online${r.iface ? ` · ${esc(r.iface)}` : ''}</span>` : '<span class="pill">Tunnel Offline</span>'}</td>
            <td>${r.enabled === false
              ? '<span class="pill pill--danger">Dinonaktifkan</span>'
              : r.activeInKernel
                ? '<span class="pill pill--ok">Aktif di Kernel</span>'
                : '<span class="pill">Menunggu Tunnel</span>'}</td>
            <td class="muted">${esc(r.comment || '—')}</td>
            <td><div class="cell-actions">
              <button class="icon-btn" data-vr-toggle="${esc(r.id)}" data-enabled="${r.enabled !== false ? '1' : '0'}" title="${r.enabled !== false ? 'Nonaktifkan' : 'Aktifkan'}">${icon(r.enabled !== false ? 'stop' : 'play')}</button>
              <button class="icon-btn" data-vr-del="${esc(r.id)}" title="Hapus route">${icon('trash')}</button>
            </div></td>
          </tr>`).join('')}</tbody>
        </table></div>` : empty('route', 'Belum ada static route VPS di project ini', 'Tambahkan subnet tujuan (contoh 10.45.45.0/24) yang diarahkan ke tunnel VPN MikroTik Anda.')}
      </section>`;
  }

  function filteredRouterRoutes() {
    const rows = routerData?.routes || [];
    const q = routeSearch.trim().toLowerCase();
    return rows.filter((r) => {
      if (routeFilter === 'static' && !r.static) return false;
      if (routeFilter === 'active' && !r.active) return false;
      if (routeFilter === 'dynamic' && !r.dynamic && !r.connect) return false;
      if (q) {
        const hay = `${r.dstAddress} ${r.gateway} ${r.comment} ${r.routingTable}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function flagsBadges(r) {
    const badges = [];
    if (r.active) badges.push('<span class="pill pill--ok" title="Active">A</span>');
    if (r.static) badges.push('<span class="pill pill--accent" title="Static">S</span>');
    if (r.dynamic) badges.push('<span class="pill" title="Dynamic">D</span>');
    if (r.connect) badges.push('<span class="pill" title="Connected">C</span>');
    if (r.disabled) badges.push('<span class="pill pill--danger" title="Disabled">X</span>');
    return badges.join(' ') || '<span class="pill">—</span>';
  }

  function mikrotikHtml() {
    const routers = overview?.routers || [];
    if (!routers.length) {
      return `<section class="panel"><div class="panel-body">${empty('router', 'Belum ada RouterOS di project ini', 'Tambahkan router MikroTik di menu Perangkat -> RouterOS terlebih dahulu.', '<button class="btn btn-primary btn-sm" data-go-devices>Buka Perangkat</button>')}</div></section>`;
    }
    const allRoutes = routerData?.routes || [];
    const visible = filteredRouterRoutes();
    return `
      <section class="panel">
        <div class="panel-head">
          <div><h3>${icon('router')} Pilih Router MikroTik</h3><p>Lihat dan kelola tabel /ip/route langsung di RouterOS milik project ini.</p></div>
          <div class="row">
            <select id="routing-router-select" style="min-width:220px">${routers.map((r) => `<option value="${esc(r.id)}" ${r.id === selectedRouterId ? 'selected' : ''}>${esc(r.name)} (${esc(r.host)})</option>`).join('')}</select>
            <button class="btn btn-sm btn-soft" data-load-router>${icon('refresh')} Muat /ip/route</button>
          </div>
        </div>
        <div class="panel-body">
          ${routerLoading ? `<div class="empty"><div class="boot-spinner"></div><span>Membaca tabel routing dari RouterOS…</span></div>`
            : routerError ? `<div class="awg">${icon('alert-triangle')} ${esc(routerError)}</div>`
            : routerData ? `
              <div class="olt-stats" style="margin-top:0">
                <div class="olt-stat"><span>Total Route</span><b>${fmt.num(allRoutes.length)}</b></div>
                <div class="olt-stat"><span>Active</span><b>${fmt.num(allRoutes.filter((r) => r.active).length)}</b></div>
                <div class="olt-stat"><span>Static</span><b>${fmt.num(allRoutes.filter((r) => r.static).length)}</b></div>
              </div>
            ` : `<div class="muted">Klik "Muat /ip/route" untuk melihat tabel routing RouterOS terpilih.</div>`}
        </div>
      </section>
      ${routerData ? `
        <section class="panel">
          <div class="panel-head">
            <div><h3>${icon('route')} Tabel /ip/route (${visible.length})</h3><p>Hanya route static yang dapat diaktifkan, dinonaktifkan, atau dihapus.</p></div>
            <div class="row">
              <input id="route-search" type="search" value="${esc(routeSearch)}" placeholder="Cari subnet / gateway…" style="width:180px" />
              <select id="route-filter">
                <option value="all" ${routeFilter === 'all' ? 'selected' : ''}>Semua</option>
                <option value="static" ${routeFilter === 'static' ? 'selected' : ''}>Static saja</option>
                <option value="active" ${routeFilter === 'active' ? 'selected' : ''}>Active saja</option>
                <option value="dynamic" ${routeFilter === 'dynamic' ? 'selected' : ''}>Connected / Dynamic</option>
              </select>
            </div>
          </div>
          ${visible.length ? `<div class="table-wrap" style="max-height:540px;overflow:auto"><table class="data-table">
            <thead><tr><th>Flags</th><th>Dst. Address</th><th>Gateway</th><th>Dist</th><th>Table</th><th>Comment</th><th></th></tr></thead>
            <tbody>${visible.slice(0, 300).map((r) => `<tr>
              <td>${flagsBadges(r)}</td>
              <td class="mono"><b>${esc(r.dstAddress || '—')}</b></td>
              <td class="mono">${esc(r.gateway || '—')}</td>
              <td class="mono">${esc(String(r.distance ?? '—'))}</td>
              <td class="mono">${esc(r.routingTable || 'main')}</td>
              <td class="muted">${esc(r.comment || '—')}</td>
              <td>${r.static && r.id ? `<div class="cell-actions">
                <button class="icon-btn" data-rr-toggle="${esc(r.id)}" data-disabled="${r.disabled ? '1' : '0'}" title="${r.disabled ? 'Aktifkan' : 'Nonaktifkan'}">${icon(r.disabled ? 'play' : 'stop')}</button>
                <button class="icon-btn" data-rr-del="${esc(r.id)}" data-rr-dst="${esc(r.dstAddress)}" title="Hapus">${icon('trash')}</button>
              </div>` : ''}</td>
            </tr>`).join('')}</tbody>
          </table></div>` : empty('route', 'Tidak ada route yang cocok', 'Ubah filter atau kata kunci pencarian.')}
        </section>
      ` : ''}`;
  }

  function openVpsRouteModal() {
    const vpnClients = overview?.vps?.vpnClients || [];
    if (!vpnClients.length) {
      toast.warn('Belum ada akun VPN VPS', 'Buat akun VPN VPS terlebih dahulu di menu Management VPN.');
      return;
    }
    modal({
      title: 'Tambah Static Route VPS',
      subtitle: `Project ${state.project?.name || ''}`,
      iconName: 'route',
      body: `<form id="vps-route-form">
        <div class="grid-2">
          ${field('Subnet Tujuan (CIDR)', `<input name="dstSubnet" required placeholder="10.45.45.0/24" />`, 'Subnet LAN/ONT/OLT di balik router MikroTik.')}
          ${field('Gateway Akun VPN', select('vpnClientId', vpnClients.map((c) => ({
            value: c.id,
            label: `${c.username} (${c.tunnelIp})${c.connected ? ' · Online' : ''}`,
          }))))}
        </div>
        <div class="mt-2">${field('Catatan', `<input name="comment" placeholder="mis. Subnet ONT site selatan" />`)}</div>
      </form>`,
      footer: `<button class="btn btn-soft" data-close>Batal</button><button class="btn btn-primary" type="submit" form="vps-route-form">${icon('save')} Terapkan Route</button>`,
      onMount(root, ui) {
        root.querySelector('#vps-route-form')?.addEventListener('submit', async (ev) => {
          ev.preventDefault();
          const vals = formValues(ev.currentTarget);
          try {
            const res = await api.routing.createVpsRoute(state.projectId, vals);
            toast.success('Route ditambahkan', res.message);
            ui.close();
            await refreshPage();
          } catch (err) {
            errorToast(err);
          }
        });
      },
    });
  }

  function openRouterRouteModal() {
    const rName = (overview?.routers || []).find((r) => r.id === selectedRouterId)?.name || '';
    modal({
      title: 'Tambah Static Route di MikroTik',
      subtitle: rName,
      iconName: 'router',
      body: `<form id="router-route-form">
        <div class="grid-2">
          ${field('Dst. Address (CIDR / IP)', `<input name="dstAddress" required placeholder="10.75.75.0/24 atau 0.0.0.0/0" />`)}
          ${field('Gateway (IP / Interface)', `<input name="gateway" required placeholder="192.168.77.1 atau l2tp-lintasjb" />`)}
        </div>
        <div class="grid-2 mt-2">
          ${field('Distance', `<input name="distance" type="number" min="0" max="255" value="1" />`)}
          ${field('Routing Table (opsional)', `<input name="routingTable" placeholder="main" />`)}
        </div>
        <div class="mt-2">${field('Comment', `<input name="comment" placeholder="Keterangan route" />`)}</div>
      </form>`,
      footer: `<button class="btn btn-soft" data-close>Batal</button><button class="btn btn-primary" type="submit" form="router-route-form">${icon('save')} Simpan ke RouterOS</button>`,
      onMount(root, ui) {
        root.querySelector('#router-route-form')?.addEventListener('submit', async (ev) => {
          ev.preventDefault();
          const vals = formValues(ev.currentTarget);
          try {
            const res = await api.routing.createRouterRoute(selectedRouterId, state.projectId, vals);
            toast.success('Route ditambahkan', res.message);
            ui.close();
            await loadRouterRoutes();
          } catch (err) {
            errorToast(err);
          }
        });
      },
    });
  }

  function draw() {
    addVpsBtn.classList.toggle('hidden', tab !== 'vps');
    addRouterBtn.classList.toggle('hidden', tab !== 'mikrotik' || !(overview?.routers || []).length);
    const vpsRoutes = overview?.vps?.routes || [];
    summary.textContent = tab === 'vps'
      ? `${vpsRoutes.length} route VPS (${vpsRoutes.filter((r) => r.activeInKernel).length} aktif di kernel)`
      : `${(routerData?.routes || []).length} route RouterOS`;
    content.innerHTML = tab === 'vps' ? vpsHtml() : mikrotikHtml();
  }

  async function refreshPage() {
    try {
      await loadOverview();
      draw();
      if (tab === 'mikrotik' && selectedRouterId && !routerData) {
        await loadRouterRoutes();
      }
    } catch (err) {
      content.innerHTML = `<div class="awg">${icon('alert-triangle')} ${esc(err.message)}</div>`;
    }
  }

  view.querySelector('#routing-tabs').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-tab]');
    if (!btn) return;
    tab = btn.dataset.tab;
    view.querySelectorAll('#routing-tabs .seg-tab').forEach((b) => b.classList.toggle('active', b === btn));
    draw();
    if (tab === 'mikrotik' && selectedRouterId && !routerData && !routerLoading) loadRouterRoutes();
  });

  view.querySelector('[data-go-vpn]')?.addEventListener('click', () => {
    if (window.__VPN_STANDALONE__?.navigate) window.__VPN_STANDALONE__.navigate('vpn');
    else navigate('vpn');
  });
  view.querySelector('[data-reload]')?.addEventListener('click', async () => {
    await refreshPage();
    if (tab === 'mikrotik' && selectedRouterId) await loadRouterRoutes();
  });
  addVpsBtn.addEventListener('click', () => openVpsRouteModal());
  addRouterBtn.addEventListener('click', () => openRouterRouteModal());

  content.addEventListener('change', (e) => {
    if (e.target.id === 'routing-router-select') {
      selectedRouterId = e.target.value;
      routerData = null;
      loadRouterRoutes();
    } else if (e.target.id === 'route-filter') {
      routeFilter = e.target.value;
      draw();
    }
  });

  content.addEventListener('input', (e) => {
    if (e.target.id === 'route-search') {
      routeSearch = e.target.value;
      const pos = e.target.selectionStart;
      draw();
      const input = content.querySelector('#route-search');
      if (input) { input.focus(); input.setSelectionRange(pos, pos); }
    }
  });

  content.addEventListener('click', async (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    if (btn.matches('[data-go-devices]')) {
      if (window.__VPN_STANDALONE__?.nmsUrl) {
        window.open(`${window.__VPN_STANDALONE__.nmsUrl}/#/devices`, '_blank', 'noopener');
      } else {
        navigate('devices');
      }
      return;
    }
    if (btn.matches('[data-load-router]')) { await loadRouterRoutes(); return; }

    const vrToggle = btn.dataset.vrToggle;
    if (vrToggle) {
      const nextEnabled = btn.dataset.enabled !== '1';
      try {
        const res = await api.routing.toggleVpsRoute(vrToggle, state.projectId, nextEnabled);
        toast.success('Diperbarui', res.message);
        await refreshPage();
      } catch (err) { errorToast(err); }
      return;
    }
    const vrDel = btn.dataset.vrDel;
    if (vrDel) {
      const ok = await confirmDialog({ title: 'Hapus static route VPS?', message: 'Subnet ini tidak lagi dirutekan melalui VPN VPS.', confirmText: 'Hapus', danger: true });
      if (!ok) return;
      try {
        const res = await api.routing.deleteVpsRoute(vrDel, state.projectId);
        toast.success('Dihapus', res.message);
        await refreshPage();
      } catch (err) { errorToast(err); }
      return;
    }

    const rrToggle = btn.dataset.rrToggle;
    if (rrToggle) {
      const nextDisabled = btn.dataset.disabled !== '1';
      try {
        const res = await api.routing.toggleRouterRoute(selectedRouterId, rrToggle, state.projectId, nextDisabled);
        toast.success('Berhasil', res.message);
        await loadRouterRoutes();
      } catch (err) { errorToast(err); }
      return;
    }
    const rrDel = btn.dataset.rrDel;
    if (rrDel) {
      const ok = await confirmDialog({ title: `Hapus route "${btn.dataset.rrDst || rrDel}"?`, message: 'Static route akan dihapus dari RouterOS.', confirmText: 'Hapus', danger: true });
      if (!ok) return;
      try {
        await api.routing.deleteRouterRoute(selectedRouterId, rrDel, state.projectId);
        toast.success('Dihapus', 'Static route RouterOS dihapus.');
        await loadRouterRoutes();
      } catch (err) { errorToast(err); }
    }
  });

  await refreshPage();
}
