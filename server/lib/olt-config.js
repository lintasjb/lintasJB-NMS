import { unseal } from './secret.js';

/**
 * Siapkan konfigurasi OLT untuk adapter: password dan private key diambil dari
 * override (form/draft), lalu record tersegel. Nilai plaintext tidak pernah
 * dikirim kembali ke klien.
 */
export function oltConfig(olt, override = {}) {
  const merged = { ...olt, ...override };
  const password = override.password !== undefined && override.password !== null && override.password !== ''
    ? String(override.password)
    : merged.password
      ? String(merged.password)
      : unseal(merged.passwordEnc);

  let sshPrivateKey = override.sshPrivateKey || merged.sshPrivateKey || '';
  if (!sshPrivateKey && merged.sshKeyEnc) sshPrivateKey = unseal(merged.sshKeyEnc);

  // Host boleh diketik sebagai "host:port"; pisahkan agar URL tidak menjadi
  // "http://host:port:port" (penyebab error Invalid URL pada OLT lama).
  const rawHost = String(merged.host || '').trim();
  const withPort = rawHost.match(/^(.*?):(\d+)$/);
  const cleanHost = withPort && !rawHost.startsWith('[') ? withPort[1] : rawHost;
  const protocol = String(merged.protocol || 'http').toLowerCase();
  const fallbackPort = protocol === 'ssh' || protocol === 'cli' ? 22 : protocol === 'snmp' ? 161 : protocol === 'rest' ? 443 : 80;

  return {
    ...merged,
    host: cleanHost,
    password: password || '',
    sshPrivateKey: sshPrivateKey || '',
    sshKeyPassphrase: override.sshKeyPassphrase || (merged.sshPassEnc ? unseal(merged.sshPassEnc) : ''),
    port: Number(merged.port) || (withPort ? Number(withPort[2]) : fallbackPort),
    protocol,
  };
}

export default oltConfig;
