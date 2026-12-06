/* =============================================================================
 * lintasJB NMS — Menu Routing API
 * Mengelola dua lapisan routing terisolasi per project:
 *   1. Static Route VPS (mengarahkan subnet LAN/ONT/OLT ke tunnel VPN project)
 *   2. Tabel Routing MikroTik RouterOS (/ip/route) milik project
 * ========================================================================== */
import express from 'express';
import { getDb, save } from '../lib/store.js';
import { requireAuth, requireRole } from '../lib/auth.js';
import { pushActivity, uid } from '../lib/faults.js';
import { routerConfig } from '../lib/router-config.js';
import * as mikrotik from '../adapters/mikrotik.js';
import {
  cidrOverlaps,
  readVpsStatus,
  syncVpsStaticRoutes,
  validatePrivateCidr,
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
const ROUTING_ROLES = ['superadmin', 'admin', 'operator'];

function findProjectRouter(db, projectId, routerId) {
  const r = (db.routers || []).find((x) => x.id === routerId && x.projectId === projectId);
  if (!r) throw httpError(404, 'Router MikroTik tidak ditemukan di project ini.');
  return r;
}

function validateRouterDst(raw) {
  const text = String(raw || '').trim();
  if (/^\d{1,3}(?:\.\d{1,3}){3}(?:\/\d{1,2})?$/.test(text)) return text;
  throw new Error('Dst. Address harus berupa IP atau CIDR IPv4 (contoh: 10.45.45.0/24 atau 0.0.0.0/0).');
}

// GET /api/routing/overview — daftar VPS static route project & router MikroTik project
router.get(
  '/routing/overview',
  requireAuth,
  requireRole(ROUTING_ROLES),
  asyncHandler(async (req, res) => {
    const db = getDb();
    const project = resolveProject(req, { required: true });
    if (isDemoUser(req.user)) {
      return res.json({
        vps: { supported: false, routes: [], vpnClients: [] },
        routers: [],
      });
    }

    const vpsStatus = await readVpsStatus();
    const tunnelByIp = new Map(
      (vpsStatus.activeTunnels || []).map((t) => [t.peerIp, t])
    );
    const activeRouteSet = new Set(
      (vpsStatus.systemRoutes || []).map((sr) => `${sr.dstSubnet}|${sr.via}`)
    );

    const vpnClients = (db.vpnClients || [])
      .filter((c) => c.projectId === project.id)
      .map((c) => ({
        id: c.id,
        username: c.username,
        tunnelIp: c.tunnelIp,
        enabled: c.enabled !== false,
        connected: tunnelByIp.has(c.tunnelIp),
        iface: tunnelByIp.get(c.tunnelIp)?.iface || '',
      }));

    const clientById = new Map(vpnClients.map((c) => [c.id, c]));
    const routes = (db.vpsRoutes || [])
      .filter((r) => r.projectId === project.id)
      .map((r) => {
        const client = clientById.get(r.vpnClientId) || vpnClients.find((c) => c.tunnelIp === r.viaTunnelIp);
        const tunnel = tunnelByIp.get(r.viaTunnelIp);
        return {
          ...r,
          vpnUsername: client?.username || '',
          tunnelConnected: Boolean(tunnel),
          iface: tunnel?.iface || '',
          activeInKernel: activeRouteSet.has(`${r.dstSubnet}|${r.viaTunnelIp}`),
        };
      });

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
        routes,
        vpnClients,
      },
      routers,
    });
  })
);

// POST /api/routing/vps/routes — tambah static route VPS menuju akun VPN project
router.post(
  '/routing/vps/routes',
  requireAuth,
  blockDemo,
  requireRole(ROUTING_ROLES),
  asyncHandler(async (req, res) => {
    const db = getDb();
    const project = resolveProject(req, { required: true });
    const body = req.body || {};

    let dstSubnet;
    try {
      dstSubnet = validatePrivateCidr(body.dstSubnet);
    } catch (err) {
      throw httpError(400, err.message);
    }

    const client = (db.vpnClients || []).find(
      (c) => c.id === body.vpnClientId && c.projectId === project.id
    );
    if (!client) {
      throw httpError(400, 'Pilih akun VPN milik project ini sebagai gateway route.');
    }

    const duplicate = (db.vpsRoutes || []).some(
      (r) => r.projectId !== project.id && (r.dstSubnet === dstSubnet || cidrOverlaps(r.dstSubnet, dstSubnet))
    );
    if (duplicate) {
      throw httpError(409, `Subnet ${dstSubnet} bertabrakan dengan route milik project lain di VPS.`);
    }
    const selfDup = (db.vpsRoutes || []).some(
      (r) => r.projectId === project.id && r.dstSubnet === dstSubnet && r.viaTunnelIp === client.tunnelIp
    );
    if (selfDup) {
      throw httpError(409, `Route ${dstSubnet} via ${client.tunnelIp} sudah ada.`);
    }

    const entry = {
      id: uid('vrt'),
      projectId: project.id,
      createdBy: req.user.id,
      dstSubnet,
      viaTunnelIp: client.tunnelIp,
      vpnClientId: client.id,
      comment: cleanText(body.comment, 160),
      enabled: body.enabled !== false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    db.vpsRoutes.push(entry);

    const syncRes = await syncVpsStaticRoutes(db.vpsRoutes);
    pushActivity(db, {
      userId: req.user.id,
      userName: req.user.name,
      projectId: project.id,
      action: 'routing.vps.create',
      detail: `Menambah static route VPS ${dstSubnet} via ${client.username} (${client.tunnelIp}).`,
    });
    save();

    res.status(201).json({
      route: entry,
      appliedToHost: Boolean(syncRes.applied ?? syncRes.ok),
      message: syncRes.supported
        ? `Static route ${dstSubnet} via ${client.tunnelIp} diterapkan di VPS.`
        : `Static route ${dstSubnet} disimpan (kontrol host VPS nonaktif di mode lokal).`,
    });
  })
);

// POST /api/routing/vps/routes/:id/toggle — aktif/nonaktifkan static route VPS
router.post(
  '/routing/vps/routes/:id/toggle',
  requireAuth,
  blockDemo,
  requireRole(ROUTING_ROLES),
  asyncHandler(async (req, res) => {
    const db = getDb();
    const project = resolveProject(req, { required: true });
    const entry = (db.vpsRoutes || []).find(
      (r) => r.id === req.params.id && r.projectId === project.id
    );
    if (!entry) throw httpError(404, 'Static route tidak ditemukan di project ini.');
    entry.enabled = req.body?.enabled !== undefined ? Boolean(req.body.enabled) : !entry.enabled;
    entry.updatedAt = new Date().toISOString();

    const syncRes = await syncVpsStaticRoutes(db.vpsRoutes);
    pushActivity(db, {
      userId: req.user.id,
      userName: req.user.name,
      projectId: project.id,
      action: 'routing.vps.toggle',
      detail: `${entry.enabled ? 'Mengaktifkan' : 'Menonaktifkan'} static route VPS ${entry.dstSubnet}.`,
    });
    save();
    res.json({
      route: entry,
      appliedToHost: Boolean(syncRes.applied ?? syncRes.ok),
      message: entry.enabled ? 'Static route diaktifkan.' : 'Static route dinonaktifkan.',
    });
  })
);

// DELETE /api/routing/vps/routes/:id — hapus static route VPS
router.delete(
  '/routing/vps/routes/:id',
  requireAuth,
  blockDemo,
  requireRole(ROUTING_ROLES),
  asyncHandler(async (req, res) => {
    const db = getDb();
    const project = resolveProject(req, { required: true });
    const idx = (db.vpsRoutes || []).findIndex(
      (r) => r.id === req.params.id && r.projectId === project.id
    );
    if (idx < 0) throw httpError(404, 'Static route tidak ditemukan di project ini.');
    const [entry] = db.vpsRoutes.splice(idx, 1);

    await syncVpsStaticRoutes(db.vpsRoutes);
    pushActivity(db, {
      userId: req.user.id,
      userName: req.user.name,
      projectId: project.id,
      action: 'routing.vps.delete',
      detail: `Menghapus static route VPS ${entry.dstSubnet} via ${entry.viaTunnelIp}.`,
    });
    save();
    res.json({ ok: true, message: `Static route ${entry.dstSubnet} dihapus.` });
  })
);

// ---------------------------------------------------------------------------
// Routing MikroTik RouterOS (/ip/route) milik project
// ---------------------------------------------------------------------------

// GET /api/routing/router/:routerId/routes — baca tabel /ip/route dari MikroTik
router.get(
  '/routing/router/:routerId/routes',
  requireAuth,
  requireRole(ROUTING_ROLES),
  asyncHandler(async (req, res) => {
    if (isDemoUser(req.user)) {
      return res.json({ transport: 'demo', routes: [] });
    }
    const db = getDb();
    const project = resolveProject(req, { required: true });
    const r = findProjectRouter(db, project.id, req.params.routerId);
    try {
      const data = await mikrotik.listRoutes(routerConfig(r));
      res.json({ ok: true, routerId: r.id, routerName: r.name || r.host, ...data });
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  })
);

// POST /api/routing/router/:routerId/routes — tambah static route di RouterOS
router.post(
  '/routing/router/:routerId/routes',
  requireAuth,
  blockDemo,
  requireRole(ROUTING_ROLES),
  asyncHandler(async (req, res) => {
    const db = getDb();
    const project = resolveProject(req, { required: true });
    const r = findProjectRouter(db, project.id, req.params.routerId);
    const body = req.body || {};

    let dstAddress;
    try {
      dstAddress = validateRouterDst(body.dstAddress);
    } catch (err) {
      throw httpError(400, err.message);
    }
    const gateway = cleanText(body.gateway, 100);
    if (!gateway) throw httpError(400, 'Gateway wajib diisi (IP atau nama interface).');
    const distance = body.distance !== undefined && body.distance !== ''
      ? Math.max(0, Math.min(255, Number(body.distance) || 1))
      : 1;

    await mikrotik.createRoute(routerConfig(r), {
      dstAddress,
      gateway,
      distance,
      routingTable: cleanText(body.routingTable, 64),
      comment: cleanText(body.comment, 140),
      disabled: Boolean(body.disabled),
    });
    pushActivity(db, {
      userId: req.user.id,
      userName: req.user.name,
      projectId: project.id,
      action: 'routing.router.create',
      detail: `Menambah static route ${dstAddress} -> ${gateway} di router ${r.name || r.host}.`,
    });
    save();
    res.status(201).json({ ok: true, message: `Static route ${dstAddress} ditambahkan ke ${r.name || r.host}.` });
  })
);

// POST /api/routing/router/:routerId/routes/:routeId/toggle — aktif/nonaktifkan static route
router.post(
  '/routing/router/:routerId/routes/:routeId/toggle',
  requireAuth,
  blockDemo,
  requireRole(ROUTING_ROLES),
  asyncHandler(async (req, res) => {
    const db = getDb();
    const project = resolveProject(req, { required: true });
    const r = findProjectRouter(db, project.id, req.params.routerId);
    const disabled = Boolean(req.body?.disabled);
    await mikrotik.toggleRoute(routerConfig(r), req.params.routeId, disabled);
    pushActivity(db, {
      userId: req.user.id,
      userName: req.user.name,
      projectId: project.id,
      action: 'routing.router.toggle',
      detail: `${disabled ? 'Menonaktifkan' : 'Mengaktifkan'} route ${req.params.routeId} di ${r.name || r.host}.`,
    });
    save();
    res.json({ ok: true, message: disabled ? 'Route dinonaktifkan.' : 'Route diaktifkan.' });
  })
);

// DELETE /api/routing/router/:routerId/routes/:routeId — hapus static route dari RouterOS
router.delete(
  '/routing/router/:routerId/routes/:routeId',
  requireAuth,
  blockDemo,
  requireRole(ROUTING_ROLES),
  asyncHandler(async (req, res) => {
    const db = getDb();
    const project = resolveProject(req, { required: true });
    const r = findProjectRouter(db, project.id, req.params.routerId);
    await mikrotik.deleteRoute(routerConfig(r), req.params.routeId);
    pushActivity(db, {
      userId: req.user.id,
      userName: req.user.name,
      projectId: project.id,
      action: 'routing.router.delete',
      detail: `Menghapus route ${req.params.routeId} di ${r.name || r.host}.`,
    });
    save();
    res.json({ ok: true, message: 'Static route RouterOS dihapus.' });
  })
);

export default router;
