/* =============================================================================
 * lintasJB NMS — Test ping dari server ke host/IP perangkat
 * ========================================================================== */
import express from 'express';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getDb } from '../lib/store.js';
import { requireAuth, requireRole } from '../lib/auth.js';
import { pushActivity } from '../lib/faults.js';
import { routerConfig } from '../lib/router-config.js';
import * as mikrotik from '../adapters/mikrotik.js';
import {
  asyncHandler,
  blockDemo,
  cleanText,
  httpError,
  requireEntityProjectAccess,
} from './helpers.js';

const router = express.Router();
const run = promisify(execFile);

function parseRouterPing(rows, count) {
  const times = (Array.isArray(rows) ? rows : [])
    .map((row) => String(row?.time ?? row?.['=time'] ?? '').replace(/[^\d.]/g, ''))
    .filter((v) => v && Number.isFinite(Number(v)))
    .map(Number);
  const received = times.length;
  return {
    transmitted: count,
    received,
    lossPercent: Math.round(((count - received) / Math.max(1, count)) * 100),
    avgMs: received ? Number((times.reduce((a, b) => a + b, 0) / received).toFixed(2)) : null,
  };
}

function isPrivateLan(value) {
  const h = String(value || '').trim();
  if (/^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) return true;
  const m = h.match(/^172\.(\d+)\./);
  if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) return true;
  return false;
}

function parsePing(output) {
  const text = String(output || '');
  const lossMatch = text.match(/(\d+(?:\.\d+)?)%\s*(?:packet\s*)?loss/i);
  const sentMatch = text.match(/(\d+)\s+packets?\s+transmitted/i) || text.match(/Sent\s*=\s*(\d+)/i);
  const recvMatch = text.match(/,\s*(\d+)\s+(?:packets?\s+)?received/i) || text.match(/Received\s*=\s*(\d+)/i);
  const avgMatch = text.match(/rtt\s[^=]*=\s[\d.]+\/([\d.]+)\//i) || text.match(/Average\s*=\s*(\d+(?:\.\d+)?)\s*ms/i);
  return {
    lossPercent: lossMatch ? Number(lossMatch[1]) : null,
    transmitted: sentMatch ? Number(sentMatch[1]) : null,
    received: recvMatch ? Number(recvMatch[1]) : null,
    avgMs: avgMatch ? Number(avgMatch[1]) : null,
  };
}

router.get(
  '/nodes/:id/router-info',
  requireAuth,
  blockDemo,
  requireEntityProjectAccess('node'),
  requireRole('superadmin', 'admin', 'operator'),
  asyncHandler(async (req, res) => {
    const db = getDb();
    const node = (db.nodes || []).find((n) => n.id === req.params.id);
    if (!node) throw httpError(404, 'Node tidak ditemukan.');
    const routerId = cleanText(req.query.routerId, 80);
    const hostQuery = cleanText(req.query.host, 253);
    const candidates = (db.routers || []).filter(
      (r) => r.enabled !== false && (!routerId || r.id === routerId)
    );
    const targetRouter = routerId
      ? candidates[0]
      : candidates.find((r) => r.projectId === node.projectId) || candidates[0];
    if (!targetRouter) throw httpError(400, 'Router aktif tidak ditemukan.');
    try {
      const info = await mikrotik.getRouterDeviceInfo(routerConfig(targetRouter), [
        node.serial,
        node.genieacsSerial,
        node.code,
        node.name,
        hostQuery,
      ]);
      res.json({ ok: true, router: targetRouter.name, ...info });
    } catch (err) {
      throw httpError(502, `Gagal mengambil info dari router: ${err.message}`);
    }
  })
);

router.post(
  '/nodes/:id/ping',
  requireAuth,
  blockDemo,
  requireEntityProjectAccess('node'),
  requireRole('superadmin', 'admin', 'operator'),
  asyncHandler(async (req, res) => {
    const db = getDb();
    const node = (db.nodes || []).find((n) => n.id === req.params.id);
    if (!node) throw httpError(404, 'Node tidak ditemukan.');
    const host = cleanText(req.body?.host ?? node.properties?.ip ?? node.ip ?? '', 253);
    if (!host || !/^[a-zA-Z0-9._:-]+$/.test(host) || host.startsWith('-')) {
      throw httpError(400, 'Host/IP tidak valid. Gunakan alamat IPv4, IPv6, atau hostname.');
    }
    const source = String(req.body?.source || 'server');
    if (source === 'router') {
      const routerId = cleanText(req.body?.routerId, 80);
      const candidates = (db.routers || []).filter(
        (r) => r.enabled !== false && (!routerId || r.id === routerId)
      );
      const targetRouter = routerId
        ? candidates[0]
        : candidates.find((r) => r.projectId === node.projectId) || candidates[0];
      if (!targetRouter) {
        throw httpError(400, 'Tidak ada router aktif yang bisa dipakai untuk ping dari site.');
      }
      try {
        const result = await mikrotik.pingViaRouter(routerConfig(targetRouter), host, 4);
        const stats = parseRouterPing(result.rows, 4);
        pushActivity(db, {
          userId: req.user.id,
          userName: req.user.name,
          projectId: node.projectId,
          action: 'node.ping.router',
          detail: `Ping ${node.name} → ${host} lewat router ${targetRouter.name} (loss ${stats.lossPercent}%).`,
        });
        return res.json({
          ok: true,
          host,
          reachable: stats.received > 0,
          source: 'router',
          router: targetRouter.name,
          transport: result.transport,
          ...stats,
        });
      } catch (err) {
        throw httpError(502, `Ping lewat router gagal: ${err.message}`);
      }
    }

    if (isPrivateLan(host)) {
      return res.json({
        ok: false,
        host,
        reason: 'private-network',
        reachable: false,
        lossPercent: 100,
        message: `${host} adalah alamat privat (LAN). Server NMS berada di VPS sehingga tidak dapat menjangkau jaringan lokal tersebut. Gunakan IP publik/DDNS perangkat, atau lakukan ping dari router/site — hasil 0% loss di MikroTik berasal dari jaringan lokal.`,
      });
    }
    const win = process.platform === 'win32';
    const args = win
      ? ['-n', '4', '-w', '2000', host]
      : ['-c', '4', '-W', '2', '-q', host];
    let output = '';
    try {
      const result = await run('ping', args, { timeout: 12000, maxBuffer: 1024 * 512 });
      output = `${result.stdout || ''}${result.stderr || ''}`;
    } catch (err) {
      output = `${err.stdout || ''}${err.stderr || ''}`;
      if (!output.trim()) throw httpError(502, `Ping gagal: ${err.message}`);
    }
    const stats = parsePing(output);
    const reachable = stats.received !== null ? stats.received > 0 : /(\d+)% packet loss/i.test(output) && !/100% packet loss/i.test(output);
    pushActivity(db, {
      userId: req.user.id,
      userName: req.user.name,
      projectId: node.projectId,
      action: 'node.ping',
      detail: `Ping ${node.name} → ${host}${stats.lossPercent !== null ? ` (loss ${stats.lossPercent}%)` : ''}.`,
    });
    res.json({
      ok: true,
      host,
      source: 'server',
      reachable,
      ...stats,
      output: output.trim().slice(0, 3000),
    });
  })
);

export default router;
