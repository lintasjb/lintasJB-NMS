/* lintasJB NMS — Management VPN (L2TP/IPsec VPS & PPP RouterOS) */
import * as api from '../api.js';
import { state } from '../state.js';
import {
  esc, icon, fmt, toast, errorToast, empty, modal, confirmDialog,
  field, select, formValues, copyText,
} from '../ui.js';
import { navigate } from '../router.js';

function randomPass(len = 14) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  let out = '';
  const arr = new Uint8Array(len);
  crypto.getRandomValues(arr);
  for (let i = 0; i < len; i += 1) out += chars[arr[i] % chars.length];
  return out;
}

function showScriptModal(info) {
  modal({
    title: `Konfigurasi MikroTik L2TP (${info.username})`,
    subtitle: `Server ${info.host} · Tunnel IP ${info.tunnelIp}`,
    iconName: 'code',
    size: 'wide',
    body: `
      <div class="grid-2" style="gap:10px;margin-bottom:12px">
        <div class="olt-stat"><span>Server / Connect To</span><b class="mono">${esc(info.host)}</b></div>
        <div class="olt-stat"><span>Tunnel IP Client</span><b class="mono">${esc(info.tunnelIp)}</b></div>
        <div class="olt-stat"><span>Username</span><b class="mono">${esc(info.username)}</b></div>
        <div class="olt-stat"><span>Password</span><b class="mono">${esc(info.password || '—')}</b></div>
      </div>
      ${info.psk ? `<div class="olt-stat" style="margin-bottom:12px"><span>IPsec Secret (PSK)</span><b class="mono">${esc(info.psk)}</b></div>` : ''}
      ${field('Script Terminal MikroTik (RouterOS v6 & v7)', `<textarea readonly rows="9" class="mono" style="font-size:11px;line-height:1.45">${esc(info.script)}</textarea>`, 'Tempel di New Terminal Winbox agar MikroTik langsung terhubung ke VPS via L2TP/IPsec.')}
    `,
    footer: `
      <button class="btn btn-soft" data-close>Tutup</button>
      <button class="btn btn-primary" data-copy-script>${icon('copy')} Copy Script</button>
    `,
    onMount(root) {
      root.querySelector('[data-copy-script]')?.addEventListener('click', () => {
        copyText(info.script, 'Script MikroTik disalin ke clipboard.');
      });
    },
  });
}

export async function render(view) {
  let tab = 'vps';
  let overview = null;
  let selectedRouterId = '';
  let routerData = null;
  let routerLoading = false;
  let routerError = '';
  let showPsk = false;

  view.innerHTML = `<div class="page">
    <div class="page-toolbar">
      <div><h2>Management VPN</h2><p>Kelola akun VPN L2TP/IPsec di VPS dan PPP/VPN MikroTik RouterOS milik project ini.</p></div>
      <div class="page-toolbar__right">
        <button class="btn btn-soft btn-sm" data-go-routing>${icon('route')} Menu Routing</button>
        <button class="btn btn-soft btn-sm" data-reload>${icon('refresh')} Muat ulang</button>
        <button class="btn btn-primary btn-sm" data-add-vpn>${icon('plus')} Tambah Akun VPN VPS</button>
        <button class="btn btn-primary btn-sm hidden" data-add-secret>${icon('plus')} Tambah PPP Secret</button>
      </div>
    </div>
    <div class="device-tabs">
      <div class="seg-tabs" id="vpn-tabs">
        <button class="seg-tab active" data-tab="vps">${icon('shield')} VPN Server VPS</button>
        <button class="seg-tab" data-tab="mikrotik">${icon('router')} VPN MikroTik RouterOS</button>
      </div>
      <span class="muted" style="font-size:10px" id="vpn-summary">—</span>
    </div>
    <div id="vpn-content"><div class="empty"><div class="boot-spinner"></div><span>Memuat data VPN…</span></div></div>
  </div>`;

  const content = view.querySelector('#vpn-content');
  const summary = view.querySelector('#vpn-summary');
  const addVpsBtn = view.querySelector('[data-add-vpn]');
  const addSecretBtn = view.querySelector('[data-add-secret]');

  async function loadOverview() {
    if (!state.projectId) {
      overview = { vps: { supported: false, clients: [], activeCount: 0 }, routers: [] };
      return;
    }
    overview = await api.vpn.overview(state.projectId);
    const routers = overview.routers || [];
    if (!selectedRouterId || !routers.some((r) => r.id === selectedRouterId)) {
      selectedRouterId = routers[0]?.id || '';
    }
  }

  async function loadRouterVpn() {
    if (!selectedRouterId || !state.projectId) {
      routerData = null;
      routerError = '';
      return;
    }
    routerLoading = true;
    routerError = '';
    draw();
    try {
      routerData = await api.vpn.routerOverview(selectedRouterId, state.projectId);
    } catch (err) {
      routerData = null;
      routerError = err.message;
    } finally {
      routerLoading = false;
      draw();
    }
  }

  function vpsHtml() {
    const vps = overview?.vps || { clients: [] };
    const clients = vps.clients || [];
    const pskText = vps.psk ? (showPsk ? vps.psk : '•'.repeat(16)) : '—';
    return `
      <section class="integration-card">
        <div class="ic-head">
          <div class="ic-logo">${icon('shield')}</div>
          <div class="ic-title">
            <b>Server L2TP / IPsec VPS ${vps.supported ? '<span class="pill pill--ok">Host Terhubung</span>' : '<span class="pill">Mode Lokal</span>'}</b>
            <span>Host <span class="mono">${esc(vps.host || '—')}</span> · Gateway Tunnel <span class="mono">${esc(vps.localIp || '192.168.77.1')}</span></span>
          </div>
          <div class="row">
            ${vps.psk ? `<button class="btn btn-xs btn-soft" data-toggle-psk>${icon('eye')} ${showPsk ? 'Sembunyikan' : 'Lihat'} PSK</button>` : ''}
            ${vps.psk ? `<button class="btn btn-xs btn-soft" data-copy-psk>${icon('copy')} Copy PSK</button>` : ''}
          </div>
        </div>
        <div class="ic-body">
          <div class="olt-stats" style="margin-top:0">
            <div class="olt-stat"><span>Akun VPN Project</span><b>${fmt.num(clients.length)}</b></div>
            <div class="olt-stat"><span>Tunnel Online</span><b>${fmt.num(clients.filter((c) => c.connected).length)}</b></div>
            <div class="olt-stat"><span>IPsec PSK</span><b class="mono" style="font-size:11px">${esc(pskText)}</b></div>
          </div>
          ${vps.error ? `<div class="awg mt-2">${icon('alert-triangle')} ${esc(vps.error)}</div>` : ''}
          ${!vps.supported && vps.message ? `<div class="muted mt-2" style="font-size:11px">${esc(vps.message)}</div>` : ''}
        </div>
      </section>

      <section class="panel">
        <div class="panel-head">
          <div>
            <h3>${icon('key')} Akun VPN L2TP/IPsec (${esc(state.project?.name || 'Project')})</h3>
            <p>Setiap akun otomatis terisolasi ke project ini dengan IP tunnel statis di jaringan 192.168.77.x.</p>
          </div>
        </div>
        ${clients.length ? `<div class="table-wrap"><table class="data-table">
          <thead><tr><th>Username</th><th>Tunnel IP</th><th>Status Koneksi</th><th>Akun</th><th>Catatan</th><th></th></tr></thead>
          <tbody>${clients.map((c) => `<tr>
            <td><b class="mono">${esc(c.username)}</b></td>
            <td class="mono">${esc(c.tunnelIp)}</td>
            <td>${c.connected
              ? `<span class="pill pill--ok">Online${c.iface ? ` · ${esc(c.iface)}` : ''}</span>`
              : '<span class="pill">Offline</span>'}</td>
            <td>${c.enabled !== false ? '<span class="pill pill--ok">Aktif</span>' : '<span class="pill pill--danger">Nonaktif</span>'}</td>
            <td class="muted">${esc(c.note || '—')}</td>
            <td><div class="cell-actions">
              <button class="btn btn-xs btn-soft" data-vps-script="${esc(c.id)}" title="Lihat script MikroTik">${icon('code')} Script</button>
              <button class="icon-btn" data-vps-edit="${esc(c.id)}" title="Edit / Ganti password">${icon('edit')}</button>
              <button class="icon-btn" data-vps-toggle="${esc(c.id)}" data-enabled="${c.enabled !== false ? '1' : '0'}" title="${c.enabled !== false ? 'Nonaktifkan' : 'Aktifkan'}">${icon(c.enabled !== false ? 'stop' : 'play')}</button>
              <button class="icon-btn" data-vps-del="${esc(c.id)}" title="Hapus akun VPN">${icon('trash')}</button>
            </div></td>
          </tr>`).join('')}</tbody>
        </table></div>` : empty('shield', 'Belum ada akun VPN VPS di project ini', 'Klik "Tambah Akun VPN VPS" untuk membuat tunnel L2TP/IPsec bagi router MikroTik Anda.')}
      </section>`;
  }

  function mikrotikHtml() {
    const routers = overview?.routers || [];
    if (!routers.length) {
      return `<section class="panel"><div class="panel-body">${empty('router', 'Belum ada RouterOS di project ini', 'Tambahkan router MikroTik di menu Perangkat -> RouterOS terlebih dahulu.', '<button class="btn btn-primary btn-sm" data-go-devices>Buka Perangkat</button>')}</div></section>`;
    }
    const secrets = routerData?.secrets || [];
    const active = routerData?.active || [];
    return `
      <section class="panel">
        <div class="panel-head">
          <div><h3>${icon('router')} Pilih Router MikroTik</h3><p>Kelola PPP Secret & sesi VPN/PPPoE aktif langsung dari RouterOS project ini.</p></div>
          <div class="row">
            <select id="vpn-router-select" style="min-width:220px">${routers.map((r) => `<option value="${esc(r.id)}" ${r.id === selectedRouterId ? 'selected' : ''}>${esc(r.name)} (${esc(r.host)})</option>`).join('')}</select>
            <button class="btn btn-sm btn-soft" data-load-router>${icon('refresh')} Ambil data</button>
          </div>
        </div>
        <div class="panel-body">
          ${routerLoading ? `<div class="empty"><div class="boot-spinner"></div><span>Menghubungi RouterOS…</span></div>`
            : routerError ? `<div class="awg">${icon('alert-triangle')} ${esc(routerError)}</div>`
            : routerData ? `
              <div class="olt-stats" style="margin-top:0;margin-bottom:14px">
                <div class="olt-stat"><span>PPP Secrets</span><b>${fmt.num(secrets.length)}</b></div>
                <div class="olt-stat"><span>Sesi Aktif</span><b>${fmt.num(active.length)}</b></div>
                <div class="olt-stat"><span>Transport</span><b class="mono">${esc((routerData.transport || 'rest').toUpperCase())}</b></div>
              </div>
            ` : `<div class="muted">Klik "Ambil data" untuk memuat PPP Secret & sesi aktif dari router terpilih.</div>`}
        </div>
      </section>
      ${routerData ? `
        <section class="panel">
          <div class="panel-head"><div><h3>${icon('activity')} Sesi VPN / PPP Aktif (${active.length})</h3><p>Koneksi L2TP, PPTP, SSTP, OpenVPN, atau PPPoE yang sedang terhubung.</p></div></div>
          ${active.length ? `<div class="table-wrap"><table class="data-table">
            <thead><tr><th>User</th><th>Service</th><th>Caller ID</th><th>Address</th><th>Uptime</th><th></th></tr></thead>
            <tbody>${active.map((a) => `<tr>
              <td class="mono"><b>${esc(a.name || '—')}</b></td>
              <td><span class="pill">${esc(a.service || '—')}</span></td>
              <td class="mono">${esc(a.callerId || '—')}</td>
              <td class="mono">${esc(a.address || '—')}</td>
              <td class="mono">${esc(a.uptime || '—')}</td>
              <td><button class="btn btn-xs btn-soft" data-r-kick="${esc(a.id)}" data-r-name="${esc(a.name)}">Putus</button></td>
            </tr>`).join('')}</tbody>
          </table></div>` : empty('activity', 'Tidak ada sesi PPP/VPN aktif', 'Belum ada client yang terhubung saat ini.')}
        </section>
        <section class="panel">
          <div class="panel-head"><div><h3>${icon('key')} PPP Secrets (${secrets.length})</h3><p>Daftar akun VPN/PPP yang tersimpan di RouterOS.</p></div></div>
          ${secrets.length ? `<div class="table-wrap"><table class="data-table">
            <thead><tr><th>Username</th><th>Service</th><th>Profile</th><th>Local / Remote IP</th><th>Status</th><th>Comment</th><th></th></tr></thead>
            <tbody>${secrets.map((s) => `<tr>
              <td class="mono"><b>${esc(s.name)}</b></td>
              <td><span class="pill">${esc(s.service)}</span></td>
              <td class="mono">${esc(s.profile)}</td>
              <td class="mono">${esc(s.localAddress || '—')} → ${esc(s.remoteAddress || 'pool')}</td>
              <td>${s.disabled ? '<span class="pill pill--danger">Nonaktif</span>' : '<span class="pill pill--ok">Aktif</span>'}</td>
              <td class="muted">${esc(s.comment || '—')}</td>
              <td><div class="cell-actions">
                <button class="icon-btn" data-r-toggle="${esc(s.id)}" data-disabled="${s.disabled ? '1' : '0'}" title="${s.disabled ? 'Aktifkan' : 'Nonaktifkan'}">${icon(s.disabled ? 'play' : 'stop')}</button>
                <button class="icon-btn" data-r-del="${esc(s.id)}" data-r-name="${esc(s.name)}" title="Hapus">${icon('trash')}</button>
              </div></td>
            </tr>`).join('')}</tbody>
          </table></div>` : empty('key', 'PPP Secret kosong', 'Klik "Tambah PPP Secret" untuk membuat akun VPN di router ini.')}
        </section>
      ` : ''}`;
  }

  function openVpsClientModal(editingClient = null) {
    const isEdit = Boolean(editingClient);
    modal({
      title: isEdit ? `Edit Akun VPN: ${editingClient.username}` : 'Tambah Akun VPN L2TP/IPsec VPS',
      subtitle: isEdit ? `Tunnel IP ${editingClient.tunnelIp}` : `Project ${state.project?.name || ''}`,
      iconName: 'shield',
      body: `<form id="vps-vpn-form">
        <div class="grid-2">
          ${field('Username VPN', `<input name="username" value="${esc(editingClient?.username || '')}" ${isEdit ? 'disabled' : 'required'} placeholder="mis. mkj router" />`)}
          ${field('Tunnel IP (192.168.77.x)', `<input name="tunnelIp" value="${esc(editingClient?.tunnelIp || '')}" ${isEdit ? 'disabled' : ''} placeholder="Otomatis jika dikosongkan" />`)}
        </div>
        <div class="mt-2">
          ${field(isEdit ? 'Password baru (kosongkan jika tetap)' : 'Password VPN', `
            <div class="row">
              <input name="password" value="${isEdit ? '' : esc(randomPass())}" ${isEdit ? '' : 'required'} minlength="6" placeholder="Min. 6 karakter" style="flex:1" />
              <button type="button" class="btn btn-sm btn-soft" data-gen-pass>Acak</button>
            </div>
          `)}
        </div>
        <div class="mt-2">${field('Catatan', `<input name="note" value="${esc(editingClient?.note || '')}" placeholder="Router utama / lokasi site" />`)}</div>
      </form>`,
      footer: `<button class="btn btn-soft" data-close>Batal</button><button class="btn btn-primary" type="submit" form="vps-vpn-form">${icon('save')} Simpan</button>`,
      onMount(root, ui) {
        root.querySelector('[data-gen-pass]')?.addEventListener('click', () => {
          root.querySelector('[name="password"]').value = randomPass();
        });
        root.querySelector('#vps-vpn-form')?.addEventListener('submit', async (ev) => {
          ev.preventDefault();
          const vals = formValues(ev.currentTarget);
          try {
            if (isEdit) {
              const res = await api.vpn.updateVpsClient(editingClient.id, state.projectId, {
                password: vals.password || undefined,
                note: vals.note,
              });
              toast.success('Diperbarui', res.message);
            } else {
              const res = await api.vpn.createVpsClient(state.projectId, {
                username: vals.username,
                password: vals.password,
                tunnelIp: vals.tunnelIp || undefined,
                note: vals.note,
              });
              toast.success('Akun VPN dibuat', res.message);
              ui.close();
              await refreshPage();
              if (res.script) {
                showScriptModal({
                  username: vals.username,
                  password: vals.password,
                  tunnelIp: res.client?.tunnelIp || vals.tunnelIp,
                  host: overview?.vps?.host || '191.222.34.204',
                  psk: overview?.vps?.psk || '',
                  script: res.script,
                });
              }
              return;
            }
            ui.close();
            await refreshPage();
          } catch (err) {
            errorToast(err);
          }
        });
      },
    });
  }

  function openRouterSecretModal() {
    const profiles = routerData?.profiles?.length ? routerData.profiles : ['default', 'default-encryption'];
    modal({
      title: 'Tambah PPP Secret di MikroTik',
      subtitle: (overview?.routers || []).find((r) => r.id === selectedRouterId)?.name || '',
      iconName: 'router',
      body: `<form id="r-secret-form">
        <div class="grid-2">
          ${field('Username', `<input name="name" required placeholder="vpn-cabang1" />`)}
          ${field('Password', `<input name="password" required placeholder="Min. 6 karakter" />`)}
        </div>
        <div class="grid-2 mt-2">
          ${field('Service', select('service', [
            { value: 'any', label: 'any (Semua)' },
            { value: 'l2tp', label: 'L2TP' },
            { value: 'sstp', label: 'SSTP' },
            { value: 'ovpn', label: 'OpenVPN' },
            { value: 'pptp', label: 'PPTP' },
            { value: 'pppoe', label: 'PPPoE' },
          ], 'l2tp'))}
          ${field('Profile', select('profile', profiles.map((p) => ({ value: p, label: p })), profiles[0]))}
        </div>
        <div class="grid-2 mt-2">
          ${field('Local Address (opsional)', `<input name="localAddress" placeholder="10.99.0.1" />`)}
          ${field('Remote Address (opsional)', `<input name="remoteAddress" placeholder="10.99.0.2" />`)}
        </div>
        <div class="mt-2">${field('Comment', `<input name="comment" placeholder="Keterangan" />`)}</div>
      </form>`,
      footer: `<button class="btn btn-soft" data-close>Batal</button><button class="btn btn-primary" type="submit" form="r-secret-form">${icon('save')} Simpan ke RouterOS</button>`,
      onMount(root, ui) {
        root.querySelector('#r-secret-form')?.addEventListener('submit', async (ev) => {
          ev.preventDefault();
          const vals = formValues(ev.currentTarget);
          try {
            const res = await api.vpn.createRouterSecret(selectedRouterId, state.projectId, vals);
            toast.success('PPP Secret dibuat', res.message);
            ui.close();
            await loadRouterVpn();
          } catch (err) {
            errorToast(err);
          }
        });
      },
    });
  }

  function draw() {
    addVpsBtn.classList.toggle('hidden', tab !== 'vps');
    addSecretBtn.classList.toggle('hidden', tab !== 'mikrotik' || !(overview?.routers || []).length);
    const vps = overview?.vps || { clients: [] };
    summary.textContent = tab === 'vps'
      ? `${(vps.clients || []).length} akun VPN · ${(vps.clients || []).filter((c) => c.connected).length} online`
      : `${(overview?.routers || []).length} router MikroTik di project ini`;
    content.innerHTML = tab === 'vps' ? vpsHtml() : mikrotikHtml();
  }

  async function refreshPage() {
    try {
      await loadOverview();
      draw();
      if (tab === 'mikrotik' && selectedRouterId && !routerData) {
        await loadRouterVpn();
      }
    } catch (err) {
      content.innerHTML = `<div class="awg">${icon('alert-triangle')} ${esc(err.message)}</div>`;
    }
  }

  view.querySelector('#vpn-tabs').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-tab]');
    if (!btn) return;
    tab = btn.dataset.tab;
    view.querySelectorAll('#vpn-tabs .seg-tab').forEach((b) => b.classList.toggle('active', b === btn));
    draw();
    if (tab === 'mikrotik' && selectedRouterId && !routerData && !routerLoading) loadRouterVpn();
  });

  view.querySelector('[data-go-routing]')?.addEventListener('click', () => {
    if (window.__VPN_STANDALONE__?.navigate) window.__VPN_STANDALONE__.navigate('routing');
    else navigate('routing');
  });
  view.querySelector('[data-reload]')?.addEventListener('click', async () => {
    await refreshPage();
    if (tab === 'mikrotik' && selectedRouterId) await loadRouterVpn();
  });
  addVpsBtn.addEventListener('click', () => openVpsClientModal(null));
  addSecretBtn.addEventListener('click', () => openRouterSecretModal());

  content.addEventListener('change', (e) => {
    if (e.target.id === 'vpn-router-select') {
      selectedRouterId = e.target.value;
      routerData = null;
      loadRouterVpn();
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
    if (btn.matches('[data-toggle-psk]')) { showPsk = !showPsk; draw(); return; }
    if (btn.matches('[data-copy-psk]')) { copyText(overview?.vps?.psk || '', 'IPsec PSK disalin.'); return; }
    if (btn.matches('[data-load-router]')) { await loadRouterVpn(); return; }

    const scriptId = btn.dataset.vpsScript;
    if (scriptId) {
      try {
        const info = await api.vpn.vpsScript(scriptId, state.projectId);
        showScriptModal(info);
      } catch (err) { errorToast(err); }
      return;
    }
    const editId = btn.dataset.vpsEdit;
    if (editId) {
      const c = (overview?.vps?.clients || []).find((x) => x.id === editId);
      if (c) openVpsClientModal(c);
      return;
    }
    const toggleId = btn.dataset.vpsToggle;
    if (toggleId) {
      const currentlyEnabled = btn.dataset.enabled === '1';
      try {
        const res = await api.vpn.updateVpsClient(toggleId, state.projectId, { enabled: !currentlyEnabled });
        toast.success('Diperbarui', res.message);
        await refreshPage();
      } catch (err) { errorToast(err); }
      return;
    }
    const delId = btn.dataset.vpsDel;
    if (delId) {
      const c = (overview?.vps?.clients || []).find((x) => x.id === delId);
      const ok = await confirmDialog({
        title: `Hapus akun VPN "${c?.username || ''}"?`,
        message: 'Akun L2TP serta static route VPS yang mengarah ke tunnel ini akan dihapus.',
        confirmText: 'Hapus',
        danger: true,
      });
      if (!ok) return;
      try {
        const res = await api.vpn.deleteVpsClient(delId, state.projectId);
        toast.success('Dihapus', res.message);
        await refreshPage();
      } catch (err) { errorToast(err); }
      return;
    }

    const rKick = btn.dataset.rKick;
    if (rKick) {
      const ok = await confirmDialog({ title: 'Putuskan sesi aktif?', message: `Sesi "${btn.dataset.rName || rKick}" akan diputus.`, confirmText: 'Putus', danger: true });
      if (!ok) return;
      try {
        await api.vpn.kickRouterActive(selectedRouterId, rKick, state.projectId);
        toast.success('Diputuskan', 'Sesi VPN aktif telah diputus.');
        await loadRouterVpn();
      } catch (err) { errorToast(err); }
      return;
    }
    const rToggle = btn.dataset.rToggle;
    if (rToggle) {
      const nextDisabled = btn.dataset.disabled !== '1';
      try {
        const res = await api.vpn.toggleRouterSecret(selectedRouterId, rToggle, state.projectId, nextDisabled);
        toast.success('Berhasil', res.message);
        await loadRouterVpn();
      } catch (err) { errorToast(err); }
      return;
    }
    const rDel = btn.dataset.rDel;
    if (rDel) {
      const ok = await confirmDialog({ title: `Hapus PPP Secret "${btn.dataset.rName || ''}"?`, message: 'Akun ini akan dihapus permanen dari RouterOS.', confirmText: 'Hapus', danger: true });
      if (!ok) return;
      try {
        await api.vpn.deleteRouterSecret(selectedRouterId, rDel, state.projectId);
        toast.success('Dihapus', 'PPP Secret dihapus dari RouterOS.');
        await loadRouterVpn();
      } catch (err) { errorToast(err); }
    }
  });

  await refreshPage();
}
