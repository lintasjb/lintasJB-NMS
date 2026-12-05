/* =============================================================================
 * lintasJB NMS — Ganti nama WiFi (SSID) & password WiFi ONT via GenieACS
 * ========================================================================== */
import express from 'express';
import { getDb, save } from '../lib/store.js';
import { requireAuth, requireRole } from '../lib/auth.js';
import { unseal } from '../lib/secret.js';
import { pushActivity } from '../lib/faults.js';
import * as genieacs from '../adapters/genieacs.js';
import { asyncHandler, blockDemo, cleanText, httpError, requireEntityProjectAccess } from './helpers.js';

const router = express.Router();

function normKey(value) {
  return String(value || '').replace(/[^a-z0-9]/gi, '').toUpperCase();
}

function unwrap(v) {
  return v && typeof v === 'object' && '_value' in v ? v._value : v;
}

function genieConfig(settings) {
  const g = settings.integrations?.genieacs || {};
  return {
    ...g,
    url: g.url,
    username: g.username || '',
    password: unseal(g.passwordEnc),
    offlineAfterSec: Number(g.offlineAfterSec || settings.monitor?.offlineAfterSec || 600),
  };
}

function getNode(db, id) {
  const node = (db.nodes || []).find((n) => n.id === id);
  if (!node) throw httpError(404, 'Node tidak ditemukan.');
  return node;
}

async function findDeviceId(cfg, db, node) {
  const serial = normKey(node.genieacsSerial || node.serial);
  const cached = (db.cache?.genieacs?.devices || []).find((d) => normKey(d.serial) === serial);
  if (cached?.id) return cached.id;
  const devices = await genieacs.listDevices(cfg, { limit: 500 });
  const d = devices.find((x) => normKey(x.serial) === serial);
  return d?.id || null;
}

function writableLeaf(obj, key) {
  if (!obj || typeof obj !== 'object' || !(key in obj)) return false;
  const leaf = obj[key];
  if (leaf && typeof leaf === 'object') return leaf._writable !== false;
  return true;
}

/** Ekstrak konfigurasi WLAN (SSID + lokasi parameter password) dari pohon perangkat GenieACS. */
function extractWlans(raw) {
  const out = [];
  const lan = raw?.InternetGatewayDevice?.LANDevice || {};
  for (const [ldKey, ld] of Object.entries(lan)) {
    if (ldKey.startsWith('_') || !ld || typeof ld !== 'object') continue;
    const wlan = ld.WLANConfiguration || {};
    for (const [wKey, w] of Object.entries(wlan)) {
      if (wKey.startsWith('_') || !w || typeof w !== 'object') continue;
      const base = `InternetGatewayDevice.LANDevice.${ldKey}.WLANConfiguration.${wKey}`;
      const keyPaths = [];
      if (writableLeaf(w, 'KeyPassphrase')) keyPaths.push(`${base}.KeyPassphrase`);
      const psk1 = w.PreSharedKey?.['1'];
      if (psk1 && typeof psk1 === 'object') {
        if (writableLeaf(psk1, 'KeyPassphrase')) keyPaths.push(`${base}.PreSharedKey.1.KeyPassphrase`);
        if (writableLeaf(psk1, 'PreSharedKey')) keyPaths.push(`${base}.PreSharedKey.1.PreSharedKey`);
      }
      out.push({ index: wKey, base, ssid: unwrap(w.SSID) || '', keyPaths });
    }
  }
  return out;
}

// GET /api/nodes/:id/wifi — daftar konfigurasi WiFi yang bisa diubah
router.get(
  '/nodes/:id/wifi',
  requireAuth,
  requireEntityProjectAccess('node'),
  requireRole('superadmin', 'admin', 'operator'),
  asyncHandler(async (req, res) => {
    const db = getDb();
    const node = getNode(db, req.params.id);
    if (!node.genieacsSerial) {
      return res.json({ ok: true, linked: false, wlans: [], message: 'Node ini belum tertaut GenieACS.' });
    }
    const cfg = genieConfig(db.settings);
    const deviceId = await findDeviceId(cfg, db, node);
    if (!deviceId) throw httpError(502, 'Device GenieACS tidak ditemukan untuk serial ' + node.genieacsSerial + '.');
    const raw = await genieacs.getDeviceRaw(cfg, deviceId);
    const wlans = extractWlans(raw);
    res.json({ ok: true, linked: true, deviceId, wlans });
  })
);

// POST /api/nodes/:id/wifi — ubah nama WiFi (SSID) dan/atau password WiFi
router.post(
  '/nodes/:id/wifi',
  requireAuth,
  blockDemo,
  requireEntityProjectAccess('node'),
  requireRole('superadmin', 'admin', 'operator'),
  asyncHandler(async (req, res) => {
    const db = getDb();
    const node = getNode(db, req.params.id);
    if (!node.genieacsSerial) throw httpError(400, 'Node ini belum tertaut GenieACS.');

    const base = cleanText(req.body?.base, 200);
    if (!base || !/^InternetGatewayDevice\.LANDevice\.[\w.-]+\.WLANConfiguration\.[\w.-]+$/.test(base)) {
      throw httpError(400, 'Parameter WLANConfiguration tidak valid.');
    }
    const ssid = req.body?.ssid !== undefined ? cleanText(req.body.ssid, 32) : undefined;
    const password = req.body?.password !== undefined ? String(req.body.password || '') : undefined;
    if (ssid !== undefined && ssid.length === 0) throw httpError(400, 'Nama WiFi (SSID) tidak boleh kosong.');
    if (password !== undefined && password !== null && password !== '') {
      if (password.length < 8) throw httpError(400, 'Password WiFi minimal 8 karakter.');
      if (password.length > 63) throw httpError(400, 'Password WiFi maksimal 63 karakter.');
    }
    if ((ssid === undefined || ssid === null) && !password) {
      throw httpError(400, 'Isi nama WiFi baru dan/atau password baru.');
    }

    const cfg = genieConfig(db.settings);
    const deviceId = await findDeviceId(cfg, db, node);
    if (!deviceId) throw httpError(502, 'Device GenieACS tidak ditemukan untuk serial ' + node.genieacsSerial + '.');
    const raw = await genieacs.getDeviceRaw(cfg, deviceId);
    const target = extractWlans(raw).find((x) => x.base === base);
    if (!target) throw httpError(400, 'Konfigurasi WiFi tidak ditemukan di perangkat.');

    const parameters = [];
    if (ssid) parameters.push([`${base}.SSID`, ssid, 'xsd:string']);
    if (password) {
      if (!target.keyPaths.length) throw httpError(400, 'Perangkat tidak menyediakan parameter password WiFi yang bisa ditulis.');
      for (const kp of target.keyPaths) parameters.push([kp, password, 'xsd:string']);
    }
    if (!parameters.length) throw httpError(400, 'Tidak ada perubahan untuk dikirim.');

    let task;
    try {
      task = await genieacs.setParameterValues(cfg, deviceId, parameters);
    } catch (err) {
      throw httpError(502, 'GenieACS menolak perubahan WiFi: ' + err.message);
    }

    pushActivity(db, {
      userId: req.user.id,
      userName: req.user.name,
      projectId: node.projectId,
      action: 'ont.wifi',
      detail: `Ubah WiFi ${node.name}: ${ssid ? `SSID→"${ssid}" ` : ''}${password ? 'password diperbarui' : ''}`.trim(),
    });
    save();
    res.json({
      ok: true,
      message: 'Perubahan WiFi dikirim ke perangkat. ONT akan menerapkan & mungkin restart sebentar.',
      task: task || null,
      applied: { ssid: ssid || undefined, passwordChanged: Boolean(password), base, keyPaths: target.keyPaths },
    });
  })
);

export default router;
