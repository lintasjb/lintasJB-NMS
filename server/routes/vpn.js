/* =============================================================================
 * lintasJB NMS — Management VPN API
 * Mengelola dua lapisan VPN terisolasi per project:
 *   1. VPN L2TP/IPsec Server di VPS (chap-secrets, tunnel IP, script MikroTik)
 *   2. VPN/PPP pada MikroTik RouterOS milik project (/ppp/secret & /ppp/active)
 * ========================================================================== */
import express from 'express';
import { getDb, save } from '../lib/store.js';
import { requireAuth, requireRole } from '../lib/auth.js';
import { hasSecret, seal, unseal } from '../lib/secret.js';
import { pushActivity, uid } from '../lib/faults.js';
import { routerConfig } from '../lib/router-config.js';
import * as mikrotik from '../adapters/mikrotik.js';
import {
  allocateTunnelIp,
  applyVpsClient,
  buildMikrotikL2tpScript,
  readVpsStatus,
  removeVpsClient,
  syncVpsStaticRoutes,
  validateTunnelIp,
  validateVpnPassword,
  validateVpnUsername,
} from '../lib/vps-ctl.js';
import {
  asyncHandler,
  blockDemo,
  cleanText,
  httpError,
  isDemoUser,
  resolveProject,
} from './helpers.js';

const router = express.Router();
const VPN_ROLES = ['superadmin', 'admin', 'operator'];

function findProjectRouter(db, projectId, routerId) {
  const r = (db.routers || []).find((x) => x.id === routerId && x.projectId === projectId);
  if (!r) throw httpError(404, 'Router MikroTik tidak ditemukan di project ini.');
  return r;
}

function publicVpnClient(client, activeByIp) {
  const { passwordEnc, ...rest } = client;
  const tunnel = activeByIp.get(client.tunnelIp) || null;
  return {
    ...rest,
    hasPassword: hasSecret(passwordEnc),
    connected: Boolean(tunnel),
    iface: tunnel?.iface || '',
    localIp: tunnel?.localIp || '',
  };
}

// GET /api/vpn/overview — ringkasan akun VPN VPS & daftar router MikroTik project
router.get(
  '/vpn/overview',
  requireAuth,
  requireRole(VPN_ROLES),
  asyncHandler(async (req, res) => {
    const db = getDb();
    const project = resolveProject(req, { required: true });
    if (isDemoUser(req.user)) {
      return res.json({
        vps: {
          supported: false,
          host: 'demo-vpn.lintasjb.id',
          localIp: '192.168.77.1',
          protocol: 'L2TP/IPsec',
          psk: '',
          clients: [],
          activeCount: 0,
        },
        routers: [],
      });
    }

    const vpsStatus = await readVpsStatus();
    const activeByIp = new Map(
      (vpsStatus.activeTunnels || []).map((t) => [t.peerIp, t])
    );
    const clients = (db.vpnClients || [])
      .filter((c) => c.projectId === project.id)
      .map((c) => publicVpnClient(c, activeByIp));
    const routers = (db.routers || [])
      .filter((r) => r.projectId === project.id)
      .map((r) => ({
        id: r.id,
        name: r.name || r.host,
        host: r.host,
        port: r.port,
        transport: r.transport,
        enabled: Boolean(r.enabled),
        lastResult: r.lastResult || null,
      }));

    res.json({
      vps: {
        supported: vpsStatus.supported,
        error: vpsStatus.error || null,
        message: vpsStatus.message || null,
        host: vpsStatus.host,
        localIp: vpsStatus.localIp,
        protocol: vpsStatus.protocol,
        psk: vpsStatus.psk || '',
        xl2tpdActive: vpsStatus.xl2tpdActive,
        strongswanActive: vpsStatus.strongswanActive,
        clients,
        activeCount: clients.filter((c) => c.connected).length,
      },
      routers,
    });
  })
);

// POST /api/vpn/vps/clients — buat akun VPN L2TP/IPsec di VPS untuk project aktif
router.post(
  '/vpn/vps/clients',
  requireAuth,
  blockDemo,
  requireRole(VPN_ROLES),
  asyncHandler(async (req, res) => {
    const db = getDb();
    const project = resolveProject(req, { required: true });
    const body = req.body || {};

    let username;
    let password;
    try {
      username = validateVpnUsername(body.username);
      password = validateVpnPassword(body.password);
    } catch (err) {
      throw httpError(400, err.message);
    }

    const vpsStatus = await readVpsStatus();
    const sysClients = vpsStatus.systemClients || [];
    const sysUsers = new Set(sysClients.map((c) => String(c.username || '').toLowerCase()));
    const dbUsers = new Set((db.vpnClients || []).map((c) => String(c.username || '').toLowerCase()));
    if (sysUsers.has(username.toLowerCase()) || dbUsers.has(username.toLowerCase())) {
      throw httpError(409, `Username VPN "${username}" sudah digunakan.`);
    }

    let tunnelIp;
    const sysIps = sysClients.map((c) => c.tunnelIp).filter(Boolean);
    if (body.tunnelIp) {
      try {
        tunnelIp = validateTunnelIp(body.tunnelIp);
      } catch (err) {
        throw httpError(400, err.message);
      }
      const takenIp =
        (db.vpnClients || []).some((c) => c.tunnelIp === tunnelIp) ||
        sysIps.includes(tunnelIp);
      if (takenIp) throw httpError(409, `IP tunnel ${tunnelIp} sudah dipakai akun lain.`);
    } else {
      try {
        tunnelIp = allocateTunnelIp(db, sysIps);
      } catch (err) {
        throw httpError(400, err.message);
      }
    }

    const enabled = body.enabled !== false;
    const note = cleanText(body.note, 200);
    const applyRes = await applyVpsClient({ username, password, tunnelIp, enabled });

    const client = {
      id: uid('vpn'),
      projectId: project.id,
      createdBy: req.user.id,
      username,
      passwordEnc: seal(password),
      tunnelIp,
      note,
      enabled,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    db.vpnClients.push(client);
    pushActivity(db, {
      userId: req.user.id,
      userName: req.user.name,
      projectId: project.id,
      action: 'vpn.vps.create',
      detail: `Membuat akun VPN L2TP "${username}" (${tunnelIp}).`,
    });
    save();

    const script = buildMikrotikL2tpScript({
      host: vpsStatus.host,
      psk: vpsStatus.psk || '<IPSEC-PSK-SERVER>',
      username,
      password,
      comment: `lintasJB-${project.name}`,
    });

    res.status(201).json({
      client: publicVpnClient(client, new Map()),
      appliedToHost: Boolean(applyRes.applied ?? applyRes.ok),
      script,
      message: applyRes.supported
        ? `Akun VPN "${username}" (${tunnelIp}) aktif di VPS.`
        : `Akun VPN "${username}" (${tunnelIp}) disimpan (kontrol host VPS nonaktif di mode lokal).`,
    });
  })
);

// GET /api/vpn/vps/clients/:id/script — ambil kredensial & script MikroTik milik project
router.get(
  '/vpn/vps/clients/:id/script',
  requireAuth,
  blockDemo,
  requireRole(VPN_ROLES),
  asyncHandler(async (req, res) => {
    const db = getDb();
    const project = resolveProject(req, { required: true });
    const client = (db.vpnClients || []).find(
      (c) => c.id === req.params.id && c.projectId === project.id
    );
    if (!client) throw httpError(404, 'Akun VPN tidak ditemukan di project ini.');
    const vpsStatus = await readVpsStatus();
    const password = unseal(client.passwordEnc);
    const script = buildMikrotikL2tpScript({
      host: vpsStatus.host,
      psk: vpsStatus.psk || '<IPSEC-PSK-SERVER>',
      username: client.username,
      password,
      comment: `lintasJB-${project.name}`,
    });
    res.json({
      username: client.username,
      password,
      tunnelIp: client.tunnelIp,
      host: vpsStatus.host,
      psk: vpsStatus.psk || '',
      script,
    });
  })
);

// PUT /api/vpn/vps/clients/:id — ubah password, status aktif, atau catatan akun VPN
router.put(
  '/vpn/vps/clients/:id',
  requireAuth,
  blockDemo,
  requireRole(VPN_ROLES),
  asyncHandler(async (req, res) => {
    const db = getDb();
    const project = resolveProject(req, { required: true });
    const client = (db.vpnClients || []).find(
      (c) => c.id === req.params.id && c.projectId === project.id
    );
    if (!client) throw httpError(404, 'Akun VPN tidak ditemukan di project ini.');
    const body = req.body || {};

    let nextPassword = unseal(client.passwordEnc);
    if (body.password !== undefined && body.password !== '') {
      try {
        nextPassword = validateVpnPassword(body.password);
      } catch (err) {
        throw httpError(400, err.message);
      }
      client.passwordEnc = seal(nextPassword);
    }
    if (body.enabled !== undefined) client.enabled = Boolean(body.enabled);
    if (body.note !== undefined) client.note = cleanText(body.note, 200);
    client.updatedAt = new Date().toISOString();

    const applyRes = await applyVpsClient({
      username: client.username,
      password: nextPassword,
      tunnelIp: client.tunnelIp,
      enabled: client.enabled,
    });
    pushActivity(db, {
      userId: req.user.id,
      userName: req.user.name,
      projectId: project.id,
      action: 'vpn.vps.update',
      detail: `Memperbarui akun VPN "${client.username}" (${client.enabled ? 'aktif' : 'nonaktif'}).`,
    });
    save();
    res.json({
      client: publicVpnClient(client, new Map()),
      appliedToHost: Boolean(applyRes.applied ?? applyRes.ok),
      message: `Akun VPN "${client.username}" diperbarui.`,
    });
  })
);

// DELETE /api/vpn/vps/clients/:id — hapus akun VPN VPS milik project & route terkait
router.delete(
  '/vpn/vps/clients/:id',
  requireAuth,
  blockDemo,
  requireRole(VPN_ROLES),
  asyncHandler(async (req, res) => {
    const db = getDb();
    const project = resolveProject(req, { required: true });
    const idx = (db.vpnClients || []).findIndex(
      (c) => c.id === req.params.id && c.projectId === project.id
    );
    if (idx < 0) throw httpError(404, 'Akun VPN tidak ditemukan di project ini.');
    const [client] = db.vpnClients.splice(idx, 1);

    // Bersihkan static route VPS yang memakai tunnel IP akun ini pada project yang sama.
    const removedRoutes = (db.vpsRoutes || []).filter(
      (r) => r.projectId === project.id && (r.vpnClientId === client.id || r.viaTunnelIp === client.tunnelIp)
    ).length;
    db.vpsRoutes = (db.vpsRoutes || []).filter(
      (r) => !(r.projectId === project.id && (r.vpnClientId === client.id || r.viaTunnelIp === client.tunnelIp))
    );

    await removeVpsClient(client.username);
    if (removedRoutes) await syncVpsStaticRoutes(db.vpsRoutes);

    pushActivity(db, {
      userId: req.user.id,
      userName: req.user.name,
      projectId: project.id,
      action: 'vpn.vps.delete',
      detail: `Menghapus akun VPN "${client.username}" (${client.tunnelIp}).`,
    });
    save();
    res.json({ ok: true, removedRoutes, message: `Akun VPN "${client.username}" dihapus.` });
  })
);

// ---------------------------------------------------------------------------
// VPN pada MikroTik RouterOS milik project
// ---------------------------------------------------------------------------

// GET /api/vpn/router/:routerId — daftar PPP Secret, Active Session, & Profile
router.get(
  '/vpn/router/:routerId',
  requireAuth,
  requireRole(VPN_ROLES),
  asyncHandler(async (req, res) => {
    if (isDemoUser(req.user)) {
      return res.json({ transport: 'demo', secrets: [], active: [], profiles: [] });
    }
    const db = getDb();
    const project = resolveProject(req, { required: true });
    const r = findProjectRouter(db, project.id, req.params.routerId);
    try {
      const data = await mikrotik.getVpnOverview(routerConfig(r));
      res.json({ ok: true, routerId: r.id, routerName: r.name || r.host, ...data });
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  })
);

// POST /api/vpn/router/:routerId/secrets — tambah akun PPP/VPN di RouterOS
router.post(
  '/vpn/router/:routerId/secrets',
  requireAuth,
  blockDemo,
  requireRole(VPN_ROLES),
  asyncHandler(async (req, res) => {
    const db = getDb();
    const project = resolveProject(req, { required: true });
    const r = findProjectRouter(db, project.id, req.params.routerId);
    const body = req.body || {};
    const name = cleanText(body.name, 64);
    const password = String(body.password || '');
    if (!name) throw httpError(400, 'Username PPP Secret wajib diisi.');
    if (!password) throw httpError(400, 'Password PPP Secret wajib diisi.');
    const allowedServices = new Set(['any', 'async', 'l2tp', 'ovpn', 'pppoe', 'pptp', 'sstp']);
    const service = allowedServices.has(body.service) ? body.service : 'any';

    await mikrotik.createPppSecret(routerConfig(r), {
      name,
      password,
      service,
      profile: cleanText(body.profile, 64) || 'default',
      localAddress: cleanText(body.localAddress, 45),
      remoteAddress: cleanText(body.remoteAddress, 45),
      comment: cleanText(body.comment, 140),
      disabled: Boolean(body.disabled),
    });
    pushActivity(db, {
      userId: req.user.id,
      userName: req.user.name,
      projectId: project.id,
      action: 'vpn.router.create',
      detail: `Menambah PPP Secret "${name}" (${service}) di router ${r.name || r.host}.`,
    });
    save();
    res.status(201).json({ ok: true, message: `PPP Secret "${name}" ditambahkan ke ${r.name || r.host}.` });
  })
);

// POST /api/vpn/router/:routerId/secrets/:secretId/toggle — aktif/nonaktifkan PPP Secret
router.post(
  '/vpn/router/:routerId/secrets/:secretId/toggle',
  requireAuth,
  blockDemo,
  requireRole(VPN_ROLES),
  asyncHandler(async (req, res) => {
    const db = getDb();
    const project = resolveProject(req, { required: true });
    const r = findProjectRouter(db, project.id, req.params.routerId);
    const disabled = Boolean(req.body?.disabled);
    await mikrotik.togglePppSecret(routerConfig(r), req.params.secretId, disabled);
    pushActivity(db, {
      userId: req.user.id,
      userName: req.user.name,
      projectId: project.id,
      action: 'vpn.router.toggle',
      detail: `${disabled ? 'Menonaktifkan' : 'Mengaktifkan'} PPP Secret ${req.params.secretId} di ${r.name || r.host}.`,
    });
    save();
    res.json({ ok: true, message: disabled ? 'PPP Secret dinonaktifkan.' : 'PPP Secret diaktifkan.' });
  })
);

// DELETE /api/vpn/router/:routerId/secrets/:secretId — hapus PPP Secret dari RouterOS
router.delete(
  '/vpn/router/:routerId/secrets/:secretId',
  requireAuth,
  blockDemo,
  requireRole(VPN_ROLES),
  asyncHandler(async (req, res) => {
    const db = getDb();
    const project = resolveProject(req, { required: true });
    const r = findProjectRouter(db, project.id, req.params.routerId);
    await mikrotik.deletePppSecret(routerConfig(r), req.params.secretId);
    pushActivity(db, {
      userId: req.user.id,
      userName: req.user.name,
      projectId: project.id,
      action: 'vpn.router.delete',
      detail: `Menghapus PPP Secret ${req.params.secretId} di ${r.name || r.host}.`,
    });
    save();
    res.json({ ok: true, message: 'PPP Secret dihapus.' });
  })
);

// POST /api/vpn/router/:routerId/active/:activeId/kick — putuskan sesi PPP aktif
router.post(
  '/vpn/router/:routerId/active/:activeId/kick',
  requireAuth,
  blockDemo,
  requireRole(VPN_ROLES),
  asyncHandler(async (req, res) => {
    const db = getDb();
    const project = resolveProject(req, { required: true });
    const r = findProjectRouter(db, project.id, req.params.routerId);
    await mikrotik.kickPppActive(routerConfig(r), req.params.activeId);
    pushActivity(db, {
      userId: req.user.id,
      userName: req.user.name,
      projectId: project.id,
      action: 'vpn.router.kick',
      detail: `Memutuskan sesi PPP aktif ${req.params.activeId} di ${r.name || r.host}.`,
    });
    save();
    res.json({ ok: true, message: 'Sesi VPN/PPP aktif diputuskan.' });
  })
);

export default router;
