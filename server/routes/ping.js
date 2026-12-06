/* =============================================================================
 * lintasJB NMS — Test ping dari server ke host/IP perangkat
 * ========================================================================== */
import express from 'express';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getDb, save } from '../lib/store.js';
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

function isPrivateLan(value) {
  const h = String(value || '').trim();
  if (/^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) return true;
  const m = h.match(/^172\.(\d+)\./);
  if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) return true;
  return false;
}

function parseMs(value) {
  const m = String(value ?? '').match(/[\d.]+/);
  return m ? Number(m[0]) : null;
}

function parseRouterPing(rows, count) {
  const list = Array.isArray(rows) ? rows : [];
  const last = list[list.length - 1] || {};
  let lossPercent = Number(last['packet-loss'] ?? last.packetLoss);
  if (!Number.isFinite(lossPercent)) {
    const total = list.length || count;
    const recv = list.filter((r) => {
      if (r.received !== undefined) return Number(r.received) > 0;
      if (r['packet-loss'] !== undefined) return r['packet-loss'] !== '100' && r['packet-loss'] !== '100.0';
      return String(r.status || '').toLowerCase() !== 'timeout';
    }).length;
    lossPercent = total ? Math.round(((total - recv) / total) * 100) : 100;
  }
  const avgMs = parseMs(last['avg-rtt']) ?? parseMs(last.time) ?? parseMs(last['min-rtt']);
  const received = Math.round(((1 - lossPercent / 100) * (list.length || count)) * 100) / 100;
  return { transmitted: count, received, lossPercent, avgMs };
}

/** Ping host lewat router site pada project yang sama (untuk jaringan LAN/privat). */
async function pingViaProjectRouter(db, node, host, count = 4) {
  const routers = (db.routers || []).filter((r) => r.enabled !== false);
  const inProject = routers.filter((r) => r.projectId === node.projectId);
  const candidates = (inProject.length ? inProject : routers).sort(
    (a, b) => (a.transport === 'api' ? 0 : 1) - (b.transport === 'api' ? 0 : 1)
  );
  for (const r of candidates) {
    try {
      const result = await mikrotik.pingViaRouter(routerConfig(r), host, count);
      const stats = parseRouterPing(result.rows, count);
      return { router: r.name, transport: result.transport, ...stats };
    } catch {
      // coba router berikutnya
    }
  }
  return null;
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
    // Ping hanya untuk perangkat aktif (ONT/router); perangkat pasif (ODP/ODC/JC/POP) & lainnya tidak merespons.
    if (!['ont', 'router'].includes(node.type)) {
      throw httpError(400, 'Ping hanya untuk perangkat aktif (ONT/router MikroTik), bukan perangkat pasif.');
    }
    const host = cleanText(req.body?.host ?? node.properties?.ip ?? node.ip ?? '', 253);
    if (!host || !/^[a-zA-Z0-9._:-]+$/.test(host) || host.startsWith('-')) {
      throw httpError(400, 'Host/IP tidak valid. Gunakan alamat IPv4, IPv6, atau hostname.');
    }
    if (isPrivateLan(host)) {
      // Server NMS (VPS) tidak bisa menjangkau LAN. Coba ping lewat router site.
      const routerResult = await pingViaProjectRouter(db, node, host, 4);
      if (routerResult) {
        pushActivity(db, {
          userId: req.user.id,
          userName: req.user.name,
          projectId: node.projectId,
          action: 'node.ping',
          detail: `Ping ${node.name} → ${host} lewat router ${routerResult.router} (loss ${routerResult.lossPercent}%).`,
        });
        save();
        return res.json({
          ok: true,
          host,
          source: 'router',
          reachable: routerResult.lossPercent < 100,
          router: routerResult.router,
          ...routerResult,
        });
      }
      return res.json({
        ok: false,
        host,
        reason: 'private-network',
        reachable: false,
        lossPercent: 100,
        message: `${host} adalah alamat privat (LAN) dan tidak ada router aktif di project ini yang bisa menjangkau jaringan lokal. Gunakan IP publik/DDNS perangkat, atau pastikan router site menyala.`,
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
    save();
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
