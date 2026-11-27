import crypto from 'crypto';
import { storage, UserProfile } from './storage';

const getSessionSecret = (): string => {
  const secret = process.env.SESSION_SECRET || '';
  if (secret.length < 32) throw new Error('SESSION_SECRET debe tener al menos 32 caracteres');
  return secret;
};

export interface AuthSession {
  userId: string;
  email: string;
  name: string;
  picture?: string;
  jti?: string;
  expiresAt: number;
}

export const SESSION_COOKIE_NAME = 'auramaster_session';
const revokedTokens = new Map<string, number>();

function pruneRevokedTokens() {
  const now = Date.now();
  for (const [jti, expiresAt] of revokedTokens.entries()) {
    if (expiresAt <= now) revokedTokens.delete(jti);
  }
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      result[key] = decodeURIComponent(val);
    } catch {
      result[key] = val;
    }
  }
  return result;
}

export function buildSessionCookie(token: string, isHttps: boolean, maxAgeSeconds = 7 * 24 * 60 * 60): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`
  ];
  if (isHttps) parts.push('Secure');
  return parts.join('; ');
}

export function buildClearedSessionCookie(isHttps: boolean): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0'
  ];
  if (isHttps) parts.push('Secure');
  return parts.join('; ');
}

export function createGoogleOAuthState(redirectUri: string): string {
  const payload = Buffer.from(JSON.stringify({ redirectUri, createdAt: Date.now() })).toString('base64url');
  const signature = crypto.createHmac('sha256', getSessionSecret()).update(`oauth:${payload}`).digest('base64url');
  return `${payload}.${signature}`;
}

export function verifyGoogleOAuthState(state: string, redirectUri: string): boolean {
  try {
    const [payload, signature] = state.split('.');
    if (!payload || !signature) return false;
    const expected = crypto.createHmac('sha256', getSessionSecret()).update(`oauth:${payload}`).digest();
    const received = Buffer.from(signature, 'base64url');
    if (received.length !== expected.length || !crypto.timingSafeEqual(received, expected)) return false;
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return decoded.redirectUri === redirectUri && Date.now() - decoded.createdAt < 10 * 60 * 1000;
  } catch {
    return false;
  }
}

/**
 * Creates a tamper-proof signed session token for a user.
 */
export function createSessionToken(user: UserProfile, expiresInHours = 24 * 7): string {
  const expiresAt = Date.now() + expiresInHours * 60 * 60 * 1000;
  const payload = {
    userId: user.id,
    email: user.email,
    name: user.name,
    picture: user.picture,
    jti: crypto.randomUUID(),
    expiresAt
  };

  const payloadBase64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto
    .createHmac('sha256', getSessionSecret())
    .update(payloadBase64)
    .digest('base64url');

  return `${payloadBase64}.${signature}`;
}

export function revokeSessionToken(token: string): void {
  const session = verifySessionToken(token);
  if (session?.jti) {
    pruneRevokedTokens();
    revokedTokens.set(session.jti, session.expiresAt);
  }
}

/**
 * Verifies and decodes a signed session token.
 */
export function verifySessionToken(token: string): AuthSession | null {
  try {
    if (!token || !token.includes('.')) return null;
    const [payloadBase64, signature] = token.split('.');
    
    const expectedSig = crypto
      .createHmac('sha256', getSessionSecret())
      .update(payloadBase64)
      .digest('base64url');

    const received = Buffer.from(signature, 'base64url');
    const expected = Buffer.from(expectedSig, 'base64url');
    if (received.length !== expected.length || !crypto.timingSafeEqual(received, expected)) {
      return null;
    }

    const payload: AuthSession = JSON.parse(Buffer.from(payloadBase64, 'base64url').toString('utf8'));
    if (Date.now() > payload.expiresAt) {
      return null;
    }
    if (payload.jti && revokedTokens.has(payload.jti)) {
      return null;
    }

    return payload;
  } catch (e) {
    return null;
  }
}

/**
 * Verifies a Google OAuth ID Token using Google's public tokeninfo endpoint.
 */
export async function verifyGoogleIdToken(idToken: string, meta?: { ip?: string; userAgent?: string }): Promise<UserProfile | null> {
  try {
    const res = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`);
    if (!res.ok) {
      console.warn('[GoogleAuth] Token verification failed with status:', res.status);
      return null;
    }

    const data: any = await res.json();
    const expectedAudience = process.env.GOOGLE_CLIENT_ID || process.env.VITE_GOOGLE_CLIENT_ID || '';
    if (!data.sub || !data.email || data.email_verified !== 'true' || (expectedAudience && data.aud !== expectedAudience)) {
      return null;
    }

    const user: UserProfile = {
      id: `google_${data.sub}`,
      email: data.email,
      name: data.name || data.email.split('@')[0],
      picture: data.picture,
      role: storage.getUser(`google_${data.sub}`)?.role || 'user',
      createdAt: Date.now(),
      lastLogin: Date.now(),
      provider: 'Google OAuth'
    };

    return storage.upsertUser(user, meta);
  } catch (e) {
    console.error('[GoogleAuth] Error verifying token with Google:', e);
    return null;
  }
}

/**
 * Exchanges an OAuth 2.0 Authorization Code with Google using Client Secret.
 */
export async function exchangeGoogleAuthCode(code: string, redirectUri: string, meta?: { ip?: string; userAgent?: string }): Promise<UserProfile | null> {
  const clientId = process.env.GOOGLE_CLIENT_ID || process.env.VITE_GOOGLE_CLIENT_ID || '';
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET || '';

  try {
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code'
      })
    });

    if (!tokenRes.ok) {
      const err = await tokenRes.text();
      console.error('[GoogleAuth] Token exchange failed:', err);
      return null;
    }

    const tokenData: any = await tokenRes.json();
    if (tokenData.id_token) {
      return await verifyGoogleIdToken(tokenData.id_token, meta);
    }
    return null;
  } catch (e) {
    console.error('[GoogleAuth] Error exchanging code:', e);
    return null;
  }
}

/**
 * Helper for development / testing login mode.
 */
export function createDevUser(email = 'studio.engineer@auramaster.ai', name = 'Audio Engineer', meta?: { ip?: string; userAgent?: string }): UserProfile {
  const user: UserProfile = {
    id: `google_dev_${crypto.createHash('sha256').update(email).digest('hex').slice(0, 12)}`,
    email,
    name,
    picture: 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=100&auto=format&fit=crop&q=80',
    role: 'user',
    createdAt: Date.now(),
    lastLogin: Date.now(),
    provider: 'Studio Demo'
  };
  return storage.upsertUser(user, meta);
}
