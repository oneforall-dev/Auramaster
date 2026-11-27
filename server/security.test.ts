import { describe, expect, it, beforeEach } from 'vitest';
import { escapeHtml, assertSafeExternalUrlFormat, createRateLimiter } from './security';
import { createSessionToken, verifySessionToken, revokeSessionToken, parseCookies, buildSessionCookie } from './googleAuth';
import type { UserProfile } from './storage';

describe('server security controls', () => {
  beforeEach(() => {
    process.env.SESSION_SECRET = 'test_session_secret_with_more_than_32_characters_long';
  });

  it('escapes HTML special characters in OAuth error rendering', () => {
    const escaped = escapeHtml('<script>alert("xss")</script> & \'test\'');
    expect(escaped).toBe('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt; &amp; &#39;test&#39;');
    expect(escaped).not.toContain('<script>');
  });

  it('blocks SSRF targets in custom AI base URLs', () => {
    expect(() => assertSafeExternalUrlFormat('http://api.openai.com/v1')).toThrow();
    expect(() => assertSafeExternalUrlFormat('https://localhost:8080/v1')).toThrow();
    expect(() => assertSafeExternalUrlFormat('https://127.0.0.1/v1')).toThrow();
    expect(() => assertSafeExternalUrlFormat('https://169.254.169.254/latest/meta-data')).toThrow();
    expect(() => assertSafeExternalUrlFormat('https://10.0.0.5/v1')).toThrow();
    expect(() => assertSafeExternalUrlFormat('https://192.168.1.1/v1')).toThrow();
    expect(() => assertSafeExternalUrlFormat('https://user:pass@api.openai.com/v1')).toThrow();
    expect(assertSafeExternalUrlFormat('https://api.openai.com/v1').hostname).toBe('api.openai.com');
  });

  it('enforces per-key rate limits and returns retry-after', () => {
    const limiter = createRateLimiter({ windowMs: 60_000, max: 2 });
    expect(limiter.check('ai:1.2.3.4').allowed).toBe(true);
    expect(limiter.check('ai:1.2.3.4').allowed).toBe(true);
    const blocked = limiter.check('ai:1.2.3.4');
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBeGreaterThan(0);
    expect(limiter.check('ai:5.6.7.8').allowed).toBe(true);
  });

  it('verifies session tokens and rejects revoked or tampered tokens', () => {
    const user: UserProfile = {
      id: 'google_123',
      email: 'artist@example.com',
      name: 'Artist',
      role: 'user',
      createdAt: Date.now(),
      lastLogin: Date.now()
    };
    const token = createSessionToken(user);
    expect(verifySessionToken(token)?.userId).toBe('google_123');

    const tampered = `${token.slice(0, -2)}xx`;
    expect(verifySessionToken(tampered)).toBeNull();

    revokeSessionToken(token);
    expect(verifySessionToken(token)).toBeNull();
  });

  it('builds HttpOnly session cookies and parses cookie headers', () => {
    const cookie = buildSessionCookie('abc.def', true, 3600);
    expect(cookie).toContain('auramaster_session=abc.def');
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).toContain('Secure');

    const parsed = parseCookies('foo=bar; auramaster_session=abc.def');
    expect(parsed.auramaster_session).toBe('abc.def');
  });
});
