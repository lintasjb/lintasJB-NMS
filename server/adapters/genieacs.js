import { HttpClient } from '../lib/http.js';

// GenieACS NBI adapter (default NBI port 7557).
// Docs: https://docs.genieacs.com/en/latest/nbi.html

function client(config = {}) {
  if (!config.url) throw new Error('URL GenieACS belum dikonfigurasi.');
  return new HttpClient({
    baseUrl: config.url.replace(/\/+$/, ''),
    username: config.username || '',
    password: config.password || '',
    timeout: config.timeout || 12000,
    insecure: config.insecure !== false,
  });
}

function friendlyError(err, config) {
  const msg = String(err?.message || err);
  if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN|Timeout/.test(msg)) {
    const wrapped = new Error(
      `GenieACS tidak dapat dihubungi di ${config?.url || '-'}. Pastikan service NBI berjalan dan port 7557 terbuka. (${msg})`
    );
    wrapped.status = err?.status;
    return wrapped;
  }
  const wrapped = new Error(msg);
  wrapped.status = err?.status;
  return wrapped;
}

async function request(config, path, opts) {
  try {
    const c = client(config);
    const res = await c.request(path, opts);
    if (!res.ok) {
      let detail = res.text?.slice(0, 300);
      if (res.data) detail = JSON.stringify(res.data).slice(0, 300);
      const err = new Error(`GenieACS HTTP ${res.status}: ${detail || 'tanpa respons'}`);
      err.status = res.status;
      throw err;
    }
    return res.data ?? res.text;
  } catch (err) {
    throw friendlyError(err, config);
  }
}

function unwrap(value) {
  if (value && typeof value === 'object' && '_value' in value) return value._value;
  return value;
}

function flatten(node, prefix = '', out = {}, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 14) return out;
  for (const [key, value] of Object.entries(node)) {
    if (key.startsWith('_') && key !== '_value') continue;
    if (value && typeof value === 'object') {
      if ('_value' in value) out[`${prefix}${key}`] = unwrap(value);
      flatten(value, `${prefix}${key}.`, out, depth + 1);
    }
  }
  return out;
}

function pick(params, patterns) {
  for (const pattern of patterns) {
    const re = pattern instanceof RegExp ? pattern : new RegExp(pattern, 'i');
    const keys = Object.keys(params)
      .filter((k) => re.test(k))
      .sort((a, b) => a.length - b.length);
    for (const key of keys) {
      const val = params[key];
      if (val !== null && val !== undefined && String(val).trim() !== '' && val !== '0.0.0.0') {
        return val;
      }
    }
    if (keys.length) return params[keys[0]];
  }
  return null;
}

function toNumber(v) {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
  const text = String(v).trim();
  if (!text || /infinity|nan/i.test(text)) return null;
  const n = Number(text.replace(/[^0-9+.-]/g, ''));
  return Number.isFinite(n) ? n : null;
}

function convertOpticalPower(raw, { linearMicrowattTenth = false } = {}) {
  if (raw === null || raw === undefined || !Number.isFinite(raw)) return null;
  // Nilai sentinel / tidak terbaca pada beberapa firmware Huawei/ZTE
  if (raw > 100000 || raw < -100000) return null;
  if (raw < -1000) return raw / 1000;
  if (raw < -60) return raw / 100;
  // X_CT-COM_{Epon,Gpon}InterfaceConfig.{RX,TX}Power melaporkan satuan 0.1 µW (raw = mW * 10000)
  if (linearMicrowattTenth) {
    if (raw <= 0) return null;
    return 10 * Math.log10(raw / 10000);
  }
  // Nilai RX/TX optik non-linear positif > +20 dBm tidak valid untuk ONT, hampir pasti satuan 0.1 µW
  if (raw > 20) {
    return 10 * Math.log10(raw / 10000);
  }
  return raw;
}

function extractOpticalPower(params, kind = 'rx') {
  const candidates = kind === 'tx'
    ? [
        { re: /^VirtualParameters\.(?:OpticalTxPower|TxPower|OpticalTx)$/i, linear: false },
        { re: /\.X_(?:Gpon|Epon)Interaf?ceConfig\.TXPower$/i, linear: false },
        { re: /\.X_CT-COM_(?:Epon|Gpon|Xpon)InterfaceConfig\.TXPower$/i, linear: true },
        { re: /\.WANDevice\..*\.(?:OpticalTxPower|TxPower|TXPower)$/i, linear: false },
      ]
    : [
        { re: /^VirtualParameters\.(?:OpticalRxPower|RxPower|OpticalRx)$/i, linear: false },
        { re: /\.X_(?:Gpon|Epon)Interaf?ceConfig\.RXPower$/i, linear: false },
        { re: /\.X_CT-COM_(?:Epon|Gpon|Xpon)InterfaceConfig\.RXPower$/i, linear: true },
        { re: /\.OpticalSignalLevel$/i, linear: false },
        { re: /\.WANDevice\..*\.(?:OpticalRxPower|RxPower|RXPower)$/i, linear: false },
      ];

  for (const { re, linear } of candidates) {
    const keys = Object.keys(params)
      .filter((k) => re.test(k))
      .sort((a, b) => a.length - b.length);
    for (const key of keys) {
      const num = toNumber(params[key]);
      if (linear && num !== null && num <= 0) return null;
      const dbm = convertOpticalPower(num, { linearMicrowattTenth: linear });
      if (dbm !== null && Number.isFinite(dbm)) {
        return Number(dbm.toFixed(2));
      }
    }
  }
  return null;
}

function extractSsidInfo(params) {
  const entries = [];
  for (const [key, val] of Object.entries(params)) {
    const m = key.match(/^(InternetGatewayDevice\.LANDevice\.\d+\.WLANConfiguration\.(\d+)|Device\.WiFi\.SSID\.(\d+))\.SSID$/i);
    if (!m) continue;
    const ssidText = String(val ?? '').trim();
    if (!ssidText) continue;
    const prefix = m[1];
    const idx = Number(m[2] || m[3] || 999);
    const enabled = params[`${prefix}.Enable`] !== false && params[`${prefix}.RadioEnabled`] !== false;
    entries.push({ idx, ssid: ssidText, enabled });
  }
  entries.sort((a, b) => {
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
    return a.idx - b.idx;
  });

  const vpSsid = String(params['VirtualParameters.WifiSSID'] ?? '').trim();
  const vpSsid5g = String(params['VirtualParameters.WifiSSID5G'] ?? '').trim();
  const enabledEntries = entries.filter((e) => e.enabled);
  let primary = enabledEntries[0]?.ssid || vpSsid || entries[0]?.ssid || vpSsid5g || '';

  if (!primary) {
    // Fallback terakhir: kunci yang benar-benar berakhiran ".SSID" (menghindari BSSID / PeerBSSID)
    const dotSsidKeys = Object.keys(params)
      .filter((k) => /\.SSID$/i.test(k))
      .sort((a, b) => a.length - b.length);
    for (const k of dotSsidKeys) {
      const s = String(params[k] ?? '').trim();
      if (s) {
        primary = s;
        break;
      }
    }
  }

  const ssids = [];
  for (const e of enabledEntries) {
    if (!ssids.includes(e.ssid)) ssids.push(e.ssid);
  }
  if (!ssids.length && primary) ssids.push(primary);
  return { ssid: primary, ssids };
}

export function normalizeDevice(device = {}, offlineAfterSec = 600) {
  const params = flatten(device);
  const devId = device._deviceId || {};
  const serial =
    devId._SerialNumber || devId.serialNumber || device._serialNumber || String(device._id || '').split('-').pop();
  const lastInform = device._lastInform ? new Date(device._lastInform) : null;
  const lastBoot = device._lastBoot ? new Date(device._lastBoot) : null;
  const ageSec = lastInform ? (Date.now() - lastInform.getTime()) / 1000 : Infinity;
  const rxPower = extractOpticalPower(params, 'rx');
  const txPower = extractOpticalPower(params, 'tx');
  const { ssid, ssids } = extractSsidInfo(params);
  return {
    id: device._id,
    serial,
    oui: devId._OUI || '',
    manufacturer: devId._Manufacturer || device._deviceId?._Manufacturer || '',
    model: devId._ProductClass || device._deviceId?._ProductClass || '',
    hardwareVersion: pick(params, [/HardwareVersion$/i]) || '',
    softwareVersion: pick(params, [/SoftwareVersion$/i, /FirmwareVersion$/i]) || '',
    lastInform: lastInform && !Number.isNaN(lastInform.getTime()) ? lastInform.toISOString() : null,
    lastBoot: lastBoot && !Number.isNaN(lastBoot.getTime()) ? lastBoot.toISOString() : null,
    online: ageSec <= offlineAfterSec,
    rebooting: false,
    ageSec: Number.isFinite(ageSec) ? Math.round(ageSec) : null,
    ip:
      pick(params, [
        /WANPPPConnection.*ExternalIPAddress$/i,
        /WANIPConnection.*ExternalIPAddress$/i,
        /ExternalIPAddress$/i,
        /WANIPAddress$/i,
      ]) || '',
    pppoeUser: pick(params, [/WANPPPConnection.*Username$/i, /PPP.*Username$/i]) || '',
    ssid,
    ssids,
    uptime: toNumber(pick(params, [/^VirtualParameters\.Uptime$/i, /DeviceInfo\.UpTime$/i, /\.UpTime$/i])),
    rxPower,
    txPower,
    temperature: toNumber(pick(params, [/Temperature$/i])),
    tags: Array.isArray(device._tags) ? device._tags : [],
    connectionRequestUrl: pick(params, [/ConnectionRequestURL$/i]) || '',
    softwareVersionFull: device._softwareVersion || '',
  };
}

/**
 * Menandai perangkat yang sedang reboot tetap offline sampai GenieACS menerima
 * inform pasca-reboot (`_lastBoot` baru, reset `UpTime`, atau inform baru pasca-reboot).
 */
export function applyRebootTracking(
  devices = [],
  prevCache = {},
  pendingRebootIds = new Set(),
  offlineAfterSec = 600
) {
  const prevMap =
    prevCache?.rebooting && typeof prevCache.rebooting === 'object' ? prevCache.rebooting : {};
  const bySerial = new Map();
  for (const [id, entry] of Object.entries(prevMap)) {
    if (entry?.serial) bySerial.set(String(entry.serial).toUpperCase(), { id, entry });
  }
  const nextRebooting = {};
  const now = Date.now();
  const maxTrackMs = Math.max(Number(offlineAfterSec || 600) * 1000, 600_000);

  const updated = devices.map((d) => {
    const byId = prevMap[d.id];
    const bySer = d.serial ? bySerial.get(String(d.serial).toUpperCase())?.entry : null;
    const rb = byId || bySer || null;
    const hasPending = pendingRebootIds instanceof Set ? pendingRebootIds.has(d.id) : false;

    if (!rb && !hasPending) {
      return { ...d, rebooting: false };
    }
    if (!rb && hasPending) {
      nextRebooting[d.id] = {
        requestedAt: new Date(now).toISOString(),
        requestedAtMs: now,
        prevLastInform: d.lastInform || null,
        prevLastBoot: d.lastBoot || null,
        prevUptime: d.uptime ?? null,
        serial: d.serial || '',
      };
      return { ...d, online: false, rebooting: true };
    }

    const informMs = d.lastInform ? new Date(d.lastInform).getTime() : 0;
    const bootMs = d.lastBoot ? new Date(d.lastBoot).getTime() : 0;
    const prevInformMs = rb.prevLastInform ? new Date(rb.prevLastInform).getTime() : 0;
    const prevBootMs = rb.prevLastBoot ? new Date(rb.prevLastBoot).getTime() : 0;
    const reqMs = Number(rb.requestedAtMs) || new Date(rb.requestedAt || 0).getTime() || now;

    const bootUpdated = bootMs > prevBootMs && bootMs >= reqMs - 10_000;
    const uptimeReset =
      informMs > prevInformMs &&
      rb.prevUptime !== null &&
      rb.prevUptime !== undefined &&
      d.uptime !== null &&
      d.uptime !== undefined &&
      d.uptime < rb.prevUptime &&
      d.uptime < 300;
    const postRebootInform = !hasPending && informMs > prevInformMs && informMs >= reqMs + 45_000;
    const expired = now - reqMs > maxTrackMs;

    if ((!hasPending && (bootUpdated || uptimeReset || postRebootInform)) || expired) {
      return { ...d, rebooting: false };
    }

    nextRebooting[d.id] = rb;
    return { ...d, online: false, rebooting: true };
  });

  return { devices: updated, rebooting: nextRebooting };
}

export async function testConnection(config) {
  const started = Date.now();
  const data = await request(config, '/devices/?query=%7B%7D&limit=1');
  return {
    ok: true,
    latencyMs: Date.now() - started,
    deviceCount: Array.isArray(data) ? data.length : 0,
    message: 'Koneksi GenieACS NBI berhasil.',
  };
}

export async function listDevices(config, { limit = 300, query = {} } = {}) {
  const q = encodeURIComponent(JSON.stringify(query));
  const data = await request(config, `/devices/?query=${q}&limit=${Number(limit) || 300}`);
  if (!Array.isArray(data)) return [];
  return data.map((d) => normalizeDevice(d, config.offlineAfterSec || 600));
}

export async function getDeviceRaw(config, id) {
  const q = encodeURIComponent(JSON.stringify({ _id: id }));
  const data = await request(config, `/devices/?query=${q}&limit=1`);
  return Array.isArray(data) ? data[0] || null : null;
}

export async function listFaults(config, { limit = 100 } = {}) {
  const data = await request(config, `/faults/?query=%7B%7D&limit=${Number(limit) || 100}`);
  if (!Array.isArray(data)) return [];
  return data.map((f) => ({
    id: f._id,
    deviceId: typeof f.device === 'string' ? f.device : f.device?._id || '',
    channel: f.channel || '',
    code: f.code || '',
    message: f.message || '',
    timestamp: f._timestamp || f.timestamp || null,
    retries: f.retries || 0,
  }));
}

export async function listPendingRebootIds(config) {
  try {
    const q = encodeURIComponent(JSON.stringify({ name: 'reboot' }));
    const data = await request(config, `/tasks/?query=${q}&limit=200`);
    if (!Array.isArray(data)) return new Set();
    return new Set(data.map((t) => t.device).filter(Boolean));
  } catch {
    return new Set();
  }
}

export async function createTask(config, deviceId, task, { connectionRequest = true } = {}) {
  const path = `/devices/${encodeURIComponent(deviceId)}/tasks`;
  if (!connectionRequest) {
    return request(config, `${path}?timeout=5000`, { method: 'POST', json: task });
  }
  try {
    return await request(config, `${path}?timeout=5000&connection_request`, {
      method: 'POST',
      json: task,
    });
  } catch (err) {
    if (err?.status === 504) {
      return request(config, `${path}?timeout=5000`, { method: 'POST', json: task });
    }
    throw err;
  }
}

export function refreshDevice(config, deviceId, objectName = '') {
  return createTask(config, deviceId, { name: 'refreshObject', objectName });
}

export function rebootDevice(config, deviceId) {
  return createTask(config, deviceId, { name: 'reboot' });
}

export function setParameterValues(config, deviceId, values) {
  return createTask(config, deviceId, {
    name: 'setParameterValues',
    parameterValues: values,
  });
}

export async function countDevices(config) {
  const devices = await listDevices(config, { limit: 1000 });
  return {
    total: devices.length,
    online: devices.filter((d) => d.online).length,
    offline: devices.filter((d) => !d.online).length,
    devices,
  };
}

export default {
  testConnection,
  listDevices,
  listFaults,
  listPendingRebootIds,
  refreshDevice,
  rebootDevice,
  setParameterValues,
  countDevices,
  normalizeDevice,
  applyRebootTracking,
};
