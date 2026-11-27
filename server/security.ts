import dns from 'dns/promises';
import net from 'net';

export function escapeHtml(input: string): string {
  return String(input)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function isPrivateOrReservedIpv6(ip: string): boolean {
  const normalized = ip.toLowerCase();
  if (normalized === '::' || normalized === '::1') return true;
  if (normalized.startsWith('fe80:') || normalized.startsWith('fc') || normalized.startsWith('fd')) return true;
  if (normalized.startsWith('::ffff:')) {
    const v4 = normalized.slice(7);
    if (net.isIPv4(v4)) return isPrivateOrReservedIpv4(v4);
  }
  return false;
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const version = net.isIP(ip);
  if (version === 4) return isPrivateOrReservedIpv4(ip);
  if (version === 6) return isPrivateOrReservedIpv6(ip);
  return true;
}

export function assertSafeExternalUrlFormat(rawUrl: string): URL {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    throw new Error('La URL base no puede estar vacía.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('La URL base no tiene un formato válido.');
  }

  if (parsed.username || parsed.password) {
    throw new Error('La URL base no puede incluir credenciales.');
  }

  const host = parsed.hostname.toLowerCase();
  const isLocalHostName = host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal');
  const allowLocal = process.env.ALLOW_LOCAL_AI_BASE_URL === 'true';

  if (parsed.protocol !== 'https:') {
    if (!(allowLocal && parsed.protocol === 'http:' && (host === 'localhost' || host === '127.0.0.1'))) {
      throw new Error('La URL base debe usar HTTPS.');
    }
  }

  if (!allowLocal && isLocalHostName) {
    throw new Error('No se permiten hosts locales o internos en la URL base.');
  }

  if (net.isIP(host) && !(allowLocal && (host === '127.0.0.1' || host === '::1')) && isPrivateOrReservedIp(host)) {
    throw new Error('No se permiten direcciones IP privadas o reservadas.');
  }

  return parsed;
}

export async function validateExternalAiBaseUrl(rawUrl: string): Promise<string> {
  const parsed = assertSafeExternalUrlFormat(rawUrl);
  const allowLocal = process.env.ALLOW_LOCAL_AI_BASE_URL === 'true';

  if (!net.isIP(parsed.hostname) && !allowLocal) {
    const records = await dns.lookup(parsed.hostname, { all: true }).catch(() => []);
    if (records.length === 0) {
      throw new Error('No se pudo resolver el host de la URL base.');
    }
    for (const record of records) {
      if (isPrivateOrReservedIp(record.address)) {
        throw new Error('La URL base resuelve a una dirección IP privada o reservada.');
      }
    }
  }

  return parsed.toString().replace(/\/$/, '');
}

export interface RateLimiter {
  check: (key: string) => { allowed: boolean; retryAfterSeconds: number };
}

export function createRateLimiter(options: { windowMs: number; max: number }): RateLimiter {
  const hits = new Map<string, { count: number; resetAt: number }>();

  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits.entries()) {
      if (entry.resetAt <= now) hits.delete(key);
    }
  }, Math.max(30_000, options.windowMs));
  cleanup.unref();

  return {
    check(key: string) {
      const now = Date.now();
      const existing = hits.get(key);
      if (!existing || existing.resetAt <= now) {
        hits.set(key, { count: 1, resetAt: now + options.windowMs });
        return { allowed: true, retryAfterSeconds: 0 };
      }
      if (existing.count >= options.max) {
        return {
          allowed: false,
          retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAt - now) / 1000))
        };
      }
      existing.count += 1;
      return { allowed: true, retryAfterSeconds: 0 };
    }
  };
}
