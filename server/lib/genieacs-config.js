import { unseal } from './secret.js';

export const EMPTY_GENIEACS_CONFIG = {
  enabled: false,
  url: '',
  username: '',
  passwordEnc: '',
  pollSeconds: 180,
  offlineAfterSec: 600,
};

export const EMPTY_GENIEACS_CACHE = {
  devices: [],
  faults: [],
  rebooting: {},
  lastRunAt: null,
  error: null,
};

function normKey(value) {
  return String(value || '').replace(/[^a-z0-9]/gi, '').toUpperCase();
}

export function ensureGenieMaps(db) {
  if (!db.settings) db.settings = {};
  if (!db.settings.integrations) db.settings.integrations = {};
  if (
    !db.settings.integrations.genieacsByProject ||
    typeof db.settings.integrations.genieacsByProject !== 'object' ||
    Array.isArray(db.settings.integrations.genieacsByProject)
  ) {
    db.settings.integrations.genieacsByProject = {};
  }
  if (!db.cache) db.cache = {};
  if (
    !db.cache.genieacsByProject ||
    typeof db.cache.genieacsByProject !== 'object' ||
    Array.isArray(db.cache.genieacsByProject)
  ) {
    db.cache.genieacsByProject = {};
  }
}

export function projectGenieSettings(db, projectId) {
  ensureGenieMaps(db);
  if (!projectId) return { ...EMPTY_GENIEACS_CONFIG };
  const stored = db.settings.integrations.genieacsByProject[projectId];
  return stored ? { ...EMPTY_GENIEACS_CONFIG, ...stored } : { ...EMPTY_GENIEACS_CONFIG };
}

export function ensureProjectGenieSettings(db, projectId) {
  ensureGenieMaps(db);
  if (!db.settings.integrations.genieacsByProject[projectId]) {
    db.settings.integrations.genieacsByProject[projectId] = { ...EMPTY_GENIEACS_CONFIG };
  }
  return db.settings.integrations.genieacsByProject[projectId];
}

export function genieConfigForProject(db, projectId, override = {}) {
  const g = projectGenieSettings(db, projectId);
  return {
    ...g,
    ...(override.url !== undefined ? { url: String(override.url || '').trim().replace(/\/+$/, '') } : {}),
    ...(override.username !== undefined ? { username: String(override.username || '').trim() } : {}),
    password:
      override.password !== undefined && override.password !== null && override.password !== ''
        ? String(override.password)
        : unseal(g.passwordEnc),
    offlineAfterSec: Number(g.offlineAfterSec || db.settings?.monitor?.offlineAfterSec || 600),
  };
}

export function projectGenieCache(db, projectId) {
  ensureGenieMaps(db);
  if (!projectId) return { ...EMPTY_GENIEACS_CACHE };
  const c = db.cache.genieacsByProject[projectId];
  return c ? { ...EMPTY_GENIEACS_CACHE, ...c } : { ...EMPTY_GENIEACS_CACHE };
}

export function setProjectGenieCache(db, projectId, next) {
  ensureGenieMaps(db);
  if (!projectId) return { ...EMPTY_GENIEACS_CACHE };
  const prev = db.cache.genieacsByProject[projectId];
  const merged = {
    ...EMPTY_GENIEACS_CACHE,
    ...next,
    rebooting:
      next && next.rebooting !== undefined
        ? next.rebooting
        : (prev?.rebooting && typeof prev.rebooting === 'object' ? prev.rebooting : {}),
  };
  db.cache.genieacsByProject[projectId] = merged;
  return merged;
}

/** Sinkronkan status, RX/TX power, IP, uptime, & SSID dari perangkat GenieACS ke node ONT tertaut. */
export function applyDeviceUpdatesToLinkedNodes(db, projectId, devices = []) {
  const projectOnts = (db.nodes || []).filter((n) => n.projectId === projectId && n.type === 'ont');
  const serialSet = new Set(devices.map((d) => normKey(d.serial)).filter(Boolean));
  const bySerial = new Map();
  for (const d of devices) {
    const key = normKey(d.serial);
    if (key) bySerial.set(key, d);
  }
  const ontByName = new Map();
  for (const n of projectOnts) {
    for (const key of [normKey(n.name), normKey(n.code)]) {
      if (!key) continue;
      if (!ontByName.has(key)) ontByName.set(key, new Set());
      ontByName.get(key).add(n);
    }
  }

  const at = new Date().toISOString();
  let linked = 0;
  let updated = 0;
  let statusChanged = false;
  const matchedSerials = new Set();

  for (const dev of devices) {
    const serialKey = normKey(dev.serial);
    if (!serialKey) continue;
    const candidates = [...(ontByName.get(normKey(dev.pppoeUser)) || [])];
    if (candidates.length === 1) {
      const n = candidates[0];
      if (!n.genieacsSerial || !serialSet.has(normKey(n.genieacsSerial))) {
        n.genieacsSerial = dev.serial;
        n.updatedAt = at;
        updated += 1;
      }
    }
  }

  for (const node of projectOnts) {
    const serialKey = normKey(node.genieacsSerial);
    const dev = serialKey ? bySerial.get(serialKey) : null;
    if (!dev) continue;
    matchedSerials.add(serialKey);
    linked += 1;
    const next = dev.online ? 'online' : 'offline';
    if (node.status !== next) {
      node.status = next;
      node.updatedAt = at;
      updated += 1;
      statusChanged = true;
    }
    if (dev.lastInform) node.lastSeenAt = dev.lastInform;
    if (dev.rxPower !== null && dev.rxPower !== undefined) node.rxPower = dev.rxPower;
    if (dev.txPower !== null && dev.txPower !== undefined) node.txPower = dev.txPower;
    if (dev.ip && node.ip !== dev.ip) node.ip = dev.ip;
    if (dev.uptime !== null && dev.uptime !== undefined && node.uptimeSec !== dev.uptime) {
      node.uptimeSec = dev.uptime;
    }
    if (!node.properties || typeof node.properties !== 'object') node.properties = {};
    if (dev.ssid) node.properties.ssid = dev.ssid;
    if (dev.rxPower !== null && dev.rxPower !== undefined) node.properties.rxPower = dev.rxPower;
    if (dev.ip) node.properties.ip = dev.ip;
  }

  return { linked, updated, statusChanged, matchedSerials };
}

/**
 * Migrasikan konfigurasi & cache GenieACS global lama ke project pemiliknya
 * agar tidak terbaca oleh akun/project lain.
 */
export function migrateLegacyGenieacs(db) {
  ensureGenieMaps(db);
  const byProject = db.settings.integrations.genieacsByProject;
  const legacy = db.settings.integrations.genieacs;
  const legacyCache = db.cache.genieacs;
  if (Object.keys(byProject).length > 0) return false;

  const hasCustomUrl = Boolean(legacy?.url && legacy.url !== 'http://127.0.0.1:7557');
  const hasDevices = Array.isArray(legacyCache?.devices) && legacyCache.devices.length > 0;
  const hasLegacyData = Boolean(
    legacy && (legacy.enabled || hasCustomUrl || legacy.username || legacy.passwordEnc || hasDevices)
  );
  if (!hasLegacyData) return false;

  const projects = (db.projects || []).filter((p) => !p.demo);
  if (!projects.length) return false;

  const deviceKeys = new Set();
  for (const d of legacyCache?.devices || []) {
    if (d.serial) deviceKeys.add(normKey(d.serial));
    if (d.pppoeUser) deviceKeys.add(normKey(d.pppoeUser));
  }

  let bestProject = null;
  let bestScore = -1;
  for (const p of projects) {
    const pNodes = (db.nodes || []).filter((n) => n.projectId === p.id && n.type === 'ont');
    let score = 0;
    for (const n of pNodes) {
      if (deviceKeys.size) {
        if (n.genieacsSerial && deviceKeys.has(normKey(n.genieacsSerial))) score += 10;
        if (n.name && deviceKeys.has(normKey(n.name))) score += 5;
        if (n.code && deviceKeys.has(normKey(n.code))) score += 5;
      }
      if (n.genieacsSerial) score += 1;
    }
    if (score > bestScore) {
      bestScore = score;
      bestProject = p;
    }
  }

  if (bestProject) {
    byProject[bestProject.id] = {
      ...EMPTY_GENIEACS_CONFIG,
      enabled: Boolean(legacy.enabled),
      url: String(legacy.url || '').replace(/\/+$/, ''),
      username: String(legacy.username || ''),
      passwordEnc: String(legacy.passwordEnc || ''),
      pollSeconds: Number(legacy.pollSeconds) || 180,
      offlineAfterSec: Number(legacy.offlineAfterSec) || 600,
    };
    if (hasDevices || legacyCache?.lastRunAt || legacyCache?.error) {
      db.cache.genieacsByProject[bestProject.id] = {
        ...EMPTY_GENIEACS_CACHE,
        ...structuredClone(legacyCache),
      };
    }
  }

  db.settings.integrations.genieacs = { ...EMPTY_GENIEACS_CONFIG };
  db.cache.genieacs = { ...EMPTY_GENIEACS_CACHE };
  return true;
}

export default {
  EMPTY_GENIEACS_CONFIG,
  EMPTY_GENIEACS_CACHE,
  ensureGenieMaps,
  projectGenieSettings,
  ensureProjectGenieSettings,
  genieConfigForProject,
  projectGenieCache,
  setProjectGenieCache,
  migrateLegacyGenieacs,
};
