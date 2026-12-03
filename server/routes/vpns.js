/* =============================================================================
 * lintasJB NMS — VPN Management (L2TP) + generator script MikroTik
 * ========================================================================== */
import express from 'express';
import { getDb, save } from '../lib/store.js';
import { requireAuth, requireRole } from '../lib/auth.js';
import { pushActivity, uid } from '../lib/faults.js';
import { randomToken, seal, unseal } from '../lib/secret.js';
import {
  asyncHandler,
  cleanText,
  httpError,
  requireEntityProjectAccess,
  requireFields,
  resolveProject,
  visibleProjects,
} from './helpers.js';

const router = express.Router();
const ROLES = ['superadmin', 'admin', 'operator'];

function publicVpn(item) {
  const { passwordEnc, ...rest } = item;
  return { ...rest, password: unseal(passwordEnc || '') };
}

function accountPayload(db, body, projectId, existing = null) {
  requireFields(body, ['username', 'password']);
  const username = cleanText(body.username, 64).replace(/\s+/g, '');
  if (!/^[A-Za-z0-9._@-]+$/.test(username)) {
    throw httpError(400, 'Username hanya boleh huruf, angka, titik, _ , -, atau @.');
  }
  const duplicate = (db.vpns || []).find(
    (v) => v.id !== existing?.id && v.projectId === projectId && v.username.toLowerCase() === username.toLowerCase()
  );
  if (duplicate) throw httpError(409, 'Username VPN sudah digunakan di project ini.');
  const password = String(body.password || '');
  if (password.length < 6) throw httpError(400, 'Password minimal 6 karakter.');
  const remoteAddress = cleanText(body.remoteAddress, 40);
  if (remoteAddress && !/^[0-9.]+$/.test(remoteAddress)) {
    throw httpError(400, 'Alamat IP klien tidak valid.');
  }
  return {
    projectId,
    username,
    passwordEnc: seal(password),
    remoteAddress,
    profile: cleanText(body.profile, 60) || 'ljb-vpn',
    comment: cleanText(body.comment, 160),
    enabled: body.enabled === undefined ? (existing?.enabled !== false) : Boolean(body.enabled),
  };
}

// Nilai di dalam script RouterOS perlu di-escape agar tidak memutus tanda kutip.
function scriptValue(value) {
  return String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\$/g, '\\$');
}

function vpnSettings(db) {
  if (!db.settings.vpn) db.settings.vpn = {};
  const s = db.settings.vpn;
  if (!s.ipsecSecret) s.ipsecSecret = randomToken(12);
  if (!s.localAddress) s.localAddress = '10.75.75.1';
  if (!s.poolStart) s.poolStart = '10.75.75.10';
  if (!s.poolEnd) s.poolEnd = '10.75.75.200';
  return {
    ipsecSecret: String(s.ipsecSecret),
    localAddress: String(s.localAddress),
    poolStart: String(s.poolStart),
    poolEnd: String(s.poolEnd),
  };
}

function buildScript(items, settings, project) {
  const lines = [
    '# ============================================================',
    `# lintasJB NMS — VPN L2TP untuk project: ${project?.name || '-'}`,
    `# Dibuat ${new Date().toISOString()}`,
    '# ============================================================',
    '',
    '/ip pool',
    `add name=ljb-vpn-pool ranges=${scriptValue(settings.poolStart)}-${scriptValue(settings.poolEnd)} comment="lintasJB VPN"`,
    '',
    '/ppp profile',
    `add name=ljb-vpn local-address=${scriptValue(settings.localAddress)} remote-address=ljb-vpn-pool use-encryption=yes comment="lintasJB VPN"`,
    '',
    '/interface l2tp-server server',
    `set enabled=yes default-profile=ljb-vpn authentication=mschap2 use-ipsec=yes ipsec-secret="${scriptValue(settings.ipsecSecret)}"`,
    '',
    '/ip firewall filter',
    'add chain=input protocol=udp dst-port=1701 action=accept place-before=0 comment="L2TP"',
    'add chain=input protocol=udp dst-port=500,4500 action=accept place-before=1 comment="L2TP IPsec"',
    'add chain=input protocol=gre action=accept place-before=2 comment="L2TP GRE"',
    '',
    '/ppp secret',
  ];
  for (const item of items) {
    if (!item.enabled) continue;
    lines.push(
      `add name="${scriptValue(item.username)}" password="${scriptValue(unseal(item.passwordEnc || ''))}" service=l2tp profile="${scriptValue(item.profile)}"${item.remoteAddress ? ` remote-address="${scriptValue(item.remoteAddress)}"` : ''} comment="${scriptValue(item.comment || 'lintasJB VPN')}"`
    );
  }
  if (!items.some((i) => i.enabled)) lines.push('# Tidak ada akun VPN aktif.');
  lines.push('', '# Simpan: /system script add name=ljb-vpn source=...');
  return lines.join('\n');
}

router.get(
  '/vpns',
  requireAuth,
  requireRole(...ROLES),
  asyncHandler(async (req, res) => {
    const db = getDb();
    const allowed = new Set(visibleProjects(db, req.user).map((p) => p.id));
    let items = (db.vpns || []).filter((v) => allowed.has(v.projectId));
    if (req.query.projectId) items = items.filter((v) => v.projectId === req.query.projectId);
    res.json({ vpns: items.map(publicVpn) });
  })
);

router.get(
  '/vpn/settings',
  requireAuth,
  requireRole(...ROLES),
  asyncHandler(async (req, res) => {
    const db = getDb();
    const settings = vpnSettings(db);
    save();
    res.json({ settings });
  })
);

router.put(
  '/vpn/settings',
  requireAuth,
  requireRole(...ROLES),
  asyncHandler(async (req, res) => {
    const db = getDb();
    const current = vpnSettings(db);
    const body = req.body || {};
    const next = {
      ipsecSecret: cleanText(body.ipsecSecret, 120) || current.ipsecSecret,
      localAddress: cleanText(body.localAddress, 40) || current.localAddress,
      poolStart: cleanText(body.poolStart, 40) || current.poolStart,
      poolEnd: cleanText(body.poolEnd, 40) || current.poolEnd,
    };
    db.settings.vpn = next;
    save();
    res.json({ settings: next, message: 'Pengaturan VPN disimpan.' });
  })
);

router.get(
  '/vpn/script',
  requireAuth,
  requireRole(...ROLES),
  asyncHandler(async (req, res) => {
    const db = getDb();
    const allowed = visibleProjects(db, req.user);
    const projectId = cleanText(req.query.projectId, 80);
    const project = allowed.find((p) => p.id === projectId) || allowed[0];
    if (!project) throw httpError(404, 'Project tidak ditemukan.');
    const items = (db.vpns || []).filter((v) => v.projectId === project.id);
    const script = buildScript(items, vpnSettings(db), project);
    save();
    res.json({ script, project: project.name, count: items.length });
  })
);

router.post(
  '/vpns',
  requireAuth,
  requireRole(...ROLES),
  asyncHandler(async (req, res) => {
    const db = getDb();
    const project = resolveProject(req, { required: true });
    const vpn = {
      id: uid('vpn'),
      ...accountPayload(db, req.body || {}, project.id),
      createdBy: req.user.id,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    if (!db.vpns) db.vpns = [];
    db.vpns.push(vpn);
    pushActivity(db, {
      userId: req.user.id,
      userName: req.user.name,
      projectId: project.id,
      action: 'vpn.create',
      detail: `Menambahkan akun VPN L2TP ${vpn.username}.`,
    });
    save();
    res.status(201).json({ vpn: publicVpn(vpn) });
  })
);

router.put(
  '/vpns/:id',
  requireAuth,
  requireEntityProjectAccess('vpn'),
  requireRole(...ROLES),
  asyncHandler(async (req, res) => {
    const db = getDb();
    const vpn = (db.vpns || []).find((v) => v.id === req.params.id);
    if (!vpn) throw httpError(404, 'Akun VPN tidak ditemukan.');
    const next = accountPayload(db, req.body || {}, vpn.projectId, vpn);
    Object.assign(vpn, next, { updatedAt: new Date().toISOString() });
    pushActivity(db, {
      userId: req.user.id,
      userName: req.user.name,
      projectId: vpn.projectId,
      action: 'vpn.update',
      detail: `Memperbarui akun VPN ${vpn.username}.`,
    });
    save();
    res.json({ vpn: publicVpn(vpn) });
  })
);

router.delete(
  '/vpns/:id',
  requireAuth,
  requireEntityProjectAccess('vpn'),
  requireRole(...ROLES),
  asyncHandler(async (req, res) => {
    const db = getDb();
    const vpn = (db.vpns || []).find((v) => v.id === req.params.id);
    if (!vpn) throw httpError(404, 'Akun VPN tidak ditemukan.');
    db.vpns = (db.vpns || []).filter((v) => v.id !== vpn.id);
    pushActivity(db, {
      userId: req.user.id,
      userName: req.user.name,
      projectId: vpn.projectId,
      action: 'vpn.delete',
      detail: `Menghapus akun VPN ${vpn.username}.`,
    });
    save();
    res.json({ ok: true });
  })
);

export default router;
