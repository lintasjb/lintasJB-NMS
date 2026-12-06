/* =============================================================================
 * lintasJB NMS — VPS L2TP/IPsec & Static Route Control Bridge
 * Berkomunikasi secara aman dengan helper root `/usr/local/bin/lintasjb-vpnctl`
 * via `sudo -n` (tanpa shell interpolation, dengan validasi ketat di kedua sisi).
 * Saat berjalan di Windows / container terisolasi tanpa helper, otomatis
 * beralih ke mode simpan-lokal (supported: false) tanpa merusak aplikasi.
 * ========================================================================== */
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const VPNCTL_BIN = process.env.LINTASJB_VPNCTL || '/usr/local/bin/lintasjb-vpnctl';
const DEFAULT_VPN_HOST = process.env.VPN_PUBLIC_HOST || '191.222.34.204';
const DEFAULT_VPN_LOCAL_IP = process.env.VPN_LOCAL_IP || '192.168.77.1';

export function isVpsCtlAvailable() {
  if (process.platform !== 'linux') return false;
  try {
    fs.accessSync(VPNCTL_BIN, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function runCtl(args = []) {
  if (!isVpsCtlAvailable()) {
    return { supported: false, ok: false, error: 'Helper VPN host tidak tersedia di lingkungan ini.' };
  }
  const { stdout } = await execFileAsync('sudo', ['-n', VPNCTL_BIN, ...args], {
    timeout: 12000,
    maxBuffer: 1024 * 1024,
  });
  const text = String(stdout || '').trim();
  if (!text) return { supported: true, ok: true };
  try {
    return { supported: true, ok: true, ...JSON.parse(text) };
  } catch {
    return { supported: true, ok: true, raw: text };
  }
}

export function validateVpnUsername(raw) {
  const name = String(raw || '').trim();
  if (!/^[a-zA-Z0-9._ -]{2,40}$/.test(name)) {
    throw new Error('Username VPN harus 2-40 karakter (huruf, angka, spasi, titik, garis bawah, atau hubung).');
  }
  return name;
}

export function validateVpnPassword(raw) {
  const pass = String(raw || '');
  if (pass.length < 6 || pass.length > 64 || /["'\r\n\t\\]/.test(pass)) {
    throw new Error('Password VPN harus 6-64 karakter dan tidak boleh mengandung tanda kutip, backslash, atau baris baru.');
  }
  return pass;
}

export function validateTunnelIp(raw) {
  const ip = String(raw || '').trim();
  const m = ip.match(/^192\.168\.77\.(\d{1,3})$/);
  const last = m ? Number(m[1]) : -1;
  if (!m || last < 2 || last > 250) {
    throw new Error('IP tunnel harus berada di rentang 192.168.77.2 – 192.168.77.250.');
  }
  return ip;
}

function ipToInt(ip) {
  const parts = String(ip).split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return (((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0);
}

function intToIp(num) {
  return [(num >>> 24) & 255, (num >>> 16) & 255, (num >>> 8) & 255, num & 255].join('.');
}

function isPrivateOrCgnat(ipInt) {
  const a = (ipInt >>> 24) & 255;
  const b = (ipInt >>> 16) & 255;
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10
  return false;
}

const TUNNEL_NET_START = ((192 << 24) | (168 << 16) | (77 << 8) | 0) >>> 0;
const TUNNEL_NET_END = ((192 << 24) | (168 << 16) | (77 << 8) | 255) >>> 0;

function parseCidrRange(cidr) {
  const m = String(cidr || '').trim().match(/^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/);
  if (!m) return null;
  const prefix = Number(m[2]);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return null;
  const ipInt = ipToInt(m[1]);
  if (ipInt === null) return null;
  const mask = prefix === 0 ? 0 : ((0xffffffff << (32 - prefix)) >>> 0);
  const start = (ipInt & mask) >>> 0;
  const end = (start | (~mask >>> 0)) >>> 0;
  return { start, end, prefix };
}

export function cidrOverlaps(cidrA, cidrB) {
  const a = parseCidrRange(cidrA);
  const b = parseCidrRange(cidrB);
  if (!a || !b) return false;
  return a.start <= b.end && b.start <= a.end;
}

/** Validasi dan normalisasi CIDR privat/CGNAT (melarang default route, loopback, atau subnet tunnel 192.168.77.0/24). */
export function validatePrivateCidr(raw) {
  const text = String(raw || '').trim();
  const m = text.match(/^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/);
  if (!m) throw new Error('Subnet harus berformat CIDR IPv4, contoh: 10.45.45.0/24.');
  const prefix = Number(m[2]);
  if (!Number.isInteger(prefix) || prefix < 8 || prefix > 32) {
    throw new Error('Prefix CIDR harus antara /8 sampai /32.');
  }
  const ipInt = ipToInt(m[1]);
  if (ipInt === null) throw new Error('Alamat IP subnet tidak valid.');
  const mask = prefix === 0 ? 0 : ((0xffffffff << (32 - prefix)) >>> 0);
  const netInt = (ipInt & mask) >>> 0;
  const endInt = (netInt | (~mask >>> 0)) >>> 0;
  const normalizedIp = intToIp(netInt);
  if (!isPrivateOrCgnat(netInt)) {
    throw new Error('Subnet route VPS hanya boleh IP privat/CGNAT (10.x, 172.16-31.x, 192.168.x, atau 100.64-127.x).');
  }
  if (netInt <= TUNNEL_NET_END && TUNNEL_NET_START <= endInt) {
    throw new Error('Subnet tidak boleh bertabrakan dengan subnet tunnel VPN 192.168.77.0/24.');
  }
  return `${normalizedIp}/${prefix}`;
}

export function allocateTunnelIp(db, systemIps = []) {
  const used = new Set([
    ...(db.vpnClients || []).map((c) => c.tunnelIp).filter(Boolean),
    ...systemIps.filter(Boolean),
  ]);
  for (let host = 2; host <= 250; host += 1) {
    const candidate = `192.168.77.${host}`;
    if (!used.has(candidate)) return candidate;
  }
  throw new Error('Pool IP tunnel 192.168.77.2–250 sudah penuh.');
}

export async function readVpsStatus() {
  if (!isVpsCtlAvailable()) {
    return {
      supported: false,
      host: DEFAULT_VPN_HOST,
      localIp: DEFAULT_VPN_LOCAL_IP,
      protocol: 'L2TP/IPsec',
      psk: '',
      activeTunnels: [],
      systemRoutes: [],
      systemClients: [],
      message: 'Kontrol VPN host hanya aktif saat aplikasi berjalan langsung di VPS Linux.',
    };
  }
  try {
    const data = await runCtl(['status']);
    return {
      supported: true,
      host: data.host || DEFAULT_VPN_HOST,
      localIp: data.localIp || DEFAULT_VPN_LOCAL_IP,
      protocol: 'L2TP/IPsec',
      psk: data.psk || '',
      activeTunnels: Array.isArray(data.activeTunnels) ? data.activeTunnels : [],
      systemRoutes: Array.isArray(data.systemRoutes) ? data.systemRoutes : [],
      systemClients: Array.isArray(data.systemClients) ? data.systemClients : [],
      xl2tpdActive: Boolean(data.xl2tpdActive),
      strongswanActive: Boolean(data.strongswanActive),
    };
  } catch (err) {
    return {
      supported: true,
      error: err.message,
      host: DEFAULT_VPN_HOST,
      localIp: DEFAULT_VPN_LOCAL_IP,
      protocol: 'L2TP/IPsec',
      psk: '',
      activeTunnels: [],
      systemRoutes: [],
      systemClients: [],
    };
  }
}

export async function applyVpsClient({ username, password, tunnelIp, enabled = true }) {
  if (!isVpsCtlAvailable()) return { supported: false, applied: false };
  if (!enabled) {
    return runCtl(['del-client', validateVpnUsername(username)]);
  }
  return runCtl([
    'set-client',
    validateVpnUsername(username),
    validateVpnPassword(password),
    validateTunnelIp(tunnelIp),
  ]);
}

export async function removeVpsClient(username) {
  if (!isVpsCtlAvailable()) return { supported: false, applied: false };
  return runCtl(['del-client', validateVpnUsername(username)]);
}

export async function syncVpsStaticRoutes(routes = []) {
  if (!isVpsCtlAvailable()) return { supported: false, applied: false };
  const activePairs = routes
    .filter((r) => r.enabled !== false && r.dstSubnet && r.viaTunnelIp)
    .map((r) => `${validatePrivateCidr(r.dstSubnet)}=${validateTunnelIp(r.viaTunnelIp)}`);
  return runCtl(['sync-routes', activePairs.join(',')]);
}

export async function applyVpsRoute({ dstSubnet, viaTunnelIp }) {
  if (!isVpsCtlAvailable()) return { supported: false, applied: false };
  return runCtl(['set-route', validatePrivateCidr(dstSubnet), validateTunnelIp(viaTunnelIp)]);
}

export async function removeVpsRoute({ dstSubnet, viaTunnelIp }) {
  if (!isVpsCtlAvailable()) return { supported: false, applied: false };
  return runCtl(['del-route', validatePrivateCidr(dstSubnet), validateTunnelIp(viaTunnelIp)]);
}

export function buildMikrotikL2tpScript({ host, psk, username, password, comment = 'lintasJB-NMS L2TP', lanSubnet = '' }) {
  const safeName = 'l2tp-lintasjb';
  const lines = [
    `# === Script Koneksi L2TP/IPsec MikroTik ke VPS (${host}) ===`,
    `/interface l2tp-client remove [find name="${safeName}"]`,
    `/interface l2tp-client add name="${safeName}" connect-to="${host}" user="${username}" password="${password}" use-ipsec=yes ipsec-secret="${psk}" allow=mschap2 disabled=no comment="${comment}"`,
    `/ip firewall nat remove [find comment="NAT-VPN-lintasJB"]`,
    `/ip firewall nat add chain=srcnat out-interface="${safeName}" action=masquerade comment="NAT-VPN-lintasJB"`,
    `# Pastikan VPS diizinkan akses Winbox/API/Ping/Subnet LAN via interface ${safeName}`,
    `/ip firewall filter add chain=input in-interface="${safeName}" action=accept place-before=0 comment="Allow-VPN-lintasJB"`,
    `/ip firewall filter add chain=forward in-interface="${safeName}" action=accept place-before=0 comment="Allow-Forward-VPN-lintasJB"`,
  ];
  if (lanSubnet) {
    lines.push(`# Jangan lupa tambahkan static route di menu Routing -> VPS: ${lanSubnet} -> ${username}`);
  }
  return lines.join('\n');
}
