import 'dotenv/config';
import crypto from 'node:crypto';
import express from 'express';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getDb, saveNow, setStoreRole, DATA_DIR, VPN_DB_FILE } from './lib/store.js';
import {
  checkPassword,
  loginThrottle,
  publicUser,
  requireAuth,
  signToken,
} from './lib/auth.js';
import { getJwtSecret } from './lib/secret.js';
import { removeVpsClient, syncVpsStaticRoutes } from './lib/vps-ctl.js';
import vpnRoutes from './routes/vpn.js';
import routingRoutes from './routes/routing.js';
import {
  asyncHandler,
  cleanText,
  httpError,
  isDemoUser,
  resolveProject,
  visibleProjects,
} from './routes/helpers.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const ALLOWED_ROLES = new Set(['superadmin', 'admin', 'operator']);

function verifyInternalAuth(projectId, headerValue) {
  const sig = String(headerValue || '').trim();
  if (!sig) return false;
  const expected = crypto
    .createHmac('sha256', getJwtSecret())
    .update(String(projectId || ''))
    .digest('hex');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function internalCleanupSignature(projectId) {
  return crypto
    .createHmac('sha256', getJwtSecret())
    .update(String(projectId || ''))
    .digest('hex');
}

export function createVpnApp() {
  setStoreRole('vpn');
  process.env.STORE_ROLE = 'vpn';

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    next();
  });

  app.use(express.json({ limit: '2mb' }));
  app.use(express.urlencoded({ extended: true, limit: '1mb' }));

  app.get('/api/health', (req, res) => {
    const db = getDb();
    res.json({
      ok: true,
      app: 'lintasJB VPN & Routing',
      service: 'lintasjb-vpn',
      version: '1.0.0',
      uptimeSec: Math.round(process.uptime()),
      nodeVersion: process.version,
      vpnClients: (db.vpnClients || []).length,
      vpsRoutes: (db.vpsRoutes || []).length,
      serverTime: new Date().toISOString(),
    });
  });

  app.post(
    '/api/auth/login',
    asyncHandler(async (req, res) => {
      const db = getDb();
      const identifier = cleanText(req.body.email || req.body.username, 120).toLowerCase();
      const password = String(req.body.password || '');
      if (!identifier || !password) throw httpError(400, 'Email/username dan password wajib diisi.');
      const throttle = loginThrottle(`${req.ip}:${identifier}`);
      if (throttle.blocked) {
        throw httpError(429, `Terlalu banyak percobaan. Coba lagi dalam ${throttle.retryAfter} detik.`);
      }
      const user = db.users.find(
        (u) => u.email.toLowerCase() === identifier || u.username.toLowerCase() === identifier
      );
      if (!user || !checkPassword(password, user.passwordHash)) {
        throw httpError(401, 'Email/username atau password salah.');
      }
      if (user.status !== 'active') {
        throw httpError(403, 'Akun dinonaktifkan. Hubungi administrator.');
      }
      if (isDemoUser(user) || !ALLOWED_ROLES.has(user.role)) {
        throw httpError(403, 'Portal Management VPN & Routing hanya untuk akun operator atau administrator.');
      }
      res.json({ token: signToken(user), user: publicUser(user) });
    })
  );

  app.get(
    '/api/auth/me',
    requireAuth,
    asyncHandler(async (req, res) => {
      res.json({ user: publicUser(req.user) });
    })
  );

  app.get(
    '/api/bootstrap',
    requireAuth,
    asyncHandler(async (req, res) => {
      if (isDemoUser(req.user) || !ALLOWED_ROLES.has(req.user.role)) {
        throw httpError(403, 'Portal Management VPN & Routing hanya untuk akun operator atau administrator.');
      }
      const db = getDb();
      const accessible = visibleProjects(db, req.user).filter((p) => !p.demo);
      let project = null;
      if (req.query.projectId) {
        project = resolveProject(req, { required: false });
        if (project?.demo) project = accessible[0] || null;
      } else {
        project = accessible[0] || null;
      }
      const ownerName = (p) => {
        if (!p.createdBy) return null;
        return db.users.find((u) => u.id === p.createdBy)?.name || null;
      };
      res.json({
        user: publicUser(req.user),
        settings: {
          branding: db.settings?.branding || {},
        },
        projects: accessible.map((p) => ({
          id: p.id,
          name: p.name,
          code: p.code,
          ownerName: ownerName(p),
        })),
        project: project
          ? { id: project.id, name: project.name, code: project.code, ownerName: ownerName(project) }
          : null,
        nmsUrl: process.env.NMS_PUBLIC_URL || '',
        serverTime: new Date().toISOString(),
      });
    })
  );

  app.post(
    '/api/internal/projects/:id/cleanup',
    asyncHandler(async (req, res) => {
      const projectId = String(req.params.id || '');
      if (!verifyInternalAuth(projectId, req.headers['x-internal-auth'])) {
        throw httpError(403, 'Tanda tangan internal tidak valid.');
      }
      const db = getDb();
      const removedClients = (db.vpnClients || []).filter((c) => c.projectId === projectId);
      const removedRoutes = (db.vpsRoutes || []).filter((r) => r.projectId === projectId);
      db.vpnClients = (db.vpnClients || []).filter((c) => c.projectId !== projectId);
      db.vpsRoutes = (db.vpsRoutes || []).filter((r) => r.projectId !== projectId);
      for (const vc of removedClients) {
        await removeVpsClient(vc.username).catch(() => {});
      }
      if (removedRoutes.length) {
        await syncVpsStaticRoutes(db.vpsRoutes).catch(() => {});
      }
      saveNow();
      res.json({
        ok: true,
        removedClients: removedClients.length,
        removedRoutes: removedRoutes.length,
      });
    })
  );

  app.use('/api', vpnRoutes);
  app.use('/api', routingRoutes);

  app.use('/api', (req, res) => {
    res.status(404).json({ error: `Endpoint API tidak ditemukan: ${req.method} ${req.originalUrl}` });
  });

  app.use(
    express.static(PUBLIC_DIR, {
      index: false,
      setHeaders: (res, filePath) => {
        if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-store');
        else if (/\.(js|css|mjs)$/.test(filePath)) res.setHeader('Cache-Control', 'no-cache');
        else res.setHeader('Cache-Control', 'public, max-age=3600');
      },
    })
  );

  app.get('/favicon.ico', (req, res) => res.redirect(302, '/assets/lintasjb-mark.png'));

  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/')) return next();
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(path.join(PUBLIC_DIR, 'vpn.html'));
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (res.headersSent) return;
    const status = err.status || err.statusCode || 500;
    const message = err.message || 'Terjadi kesalahan pada server.';
    if (status >= 500) console.error('[vpn-error]', err.stack || err.message);
    res.status(status).json({ error: message });
  });

  return app;
}

const isEntrypoint = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

if (isEntrypoint) {
  const PORT = Number(process.env.VPN_PORT || process.env.PORT) || 8788;
  const app = createVpnApp();
  getDb();
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`lintasJB VPN & Routing v1.0.0 • http://localhost:${PORT}`);
    console.log(`Data: ${DATA_DIR} (VPN DB: ${VPN_DB_FILE})`);
  });

  process.on('unhandledRejection', (reason) => {
    console.error('[vpn unhandledRejection]', reason);
  });
  process.on('uncaughtException', (err) => {
    console.error('[vpn uncaughtException]', err);
  });
}

export default createVpnApp;
