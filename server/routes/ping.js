/* =============================================================================
 * lintasJB NMS — Test ping dari server ke host/IP perangkat
 * ========================================================================== */
import express from 'express';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getDb } from '../lib/store.js';
import { requireAuth, requireRole } from '../lib/auth.js';
import { pushActivity } from '../lib/faults.js';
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
    const host = cleanText(req.body?.host ?? node.properties?.ip ?? node.ip ?? '', 253);
    if (!host || !/^[a-zA-Z0-9._:-]+$/.test(host) || host.startsWith('-')) {
      throw httpError(400, 'Host/IP tidak valid. Gunakan alamat IPv4, IPv6, atau hostname.');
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
      reachable,
      ...stats,
      output: output.trim().slice(0, 3000),
    });
  })
);

export default router;
