import { IncomingMessage, ServerResponse } from 'http';
import crypto from 'crypto';
import { encryptApiKey, decryptApiKey } from './crypto';
import { storage, StoredUserCredential, PaymentTransaction } from './storage';
import { verifyGoogleIdToken, exchangeGoogleAuthCode, createDevUser, createSessionToken, verifySessionToken, createGoogleOAuthState, verifyGoogleOAuthState, parseCookies, buildSessionCookie, buildClearedSessionCookie, revokeSessionToken, SESSION_COOKIE_NAME } from './googleAuth';
import { executeAiMasteringSuggestion } from './aiProxy';
import { escapeHtml, validateExternalAiBaseUrl, createRateLimiter } from './security';
import { handleMcpRpcRequest, isDawBridgeConnected, registerDawBridge, resolveDawBridgeResult } from './mcpServer';
import { buildInstallPowerShellScript, buildInstallShellScript, isValidMcpTokenFormat } from './mcpInstallers';

const authLimiter = createRateLimiter({ windowMs: 60_000, max: 30 });
const aiLimiter = createRateLimiter({ windowMs: 60_000, max: 20 });
const billingLimiter = createRateLimiter({ windowMs: 60_000, max: 20 });
const mcpLimiter = createRateLimiter({ windowMs: 60_000, max: 120 });
const ALLOWED_AI_PROVIDERS = new Set(['gemini', 'openai', 'groq', 'anthropic', 'custom']);

const getPublicOrigin = (req: IncomingMessage): string => {
  const protoHeader = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost:3000').split(',')[0].trim();
  const protocol = protoHeader || (host.includes('localhost') || host.includes('127.0.0.1') ? 'http' : 'https');
  return `${protocol}://${host}`;
};

const planDescriptions = {
  payg: 'AuraMaster - 1 master completo',
  pro_monthly: 'AuraMaster Pro Ilimitado - Mensual',
  pro_annual: 'AuraMaster Pro Ilimitado - Anual'
};

const effectiveAmount = (baseAmount: number, discountPercent: number) =>
  Number((baseAmount * (1 - discountPercent / 100)).toFixed(2));

export async function handleApiRequest(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const url = req.url || '';
  if (!url.startsWith('/api/') && !url.startsWith('/auth/google/callback') && !url.startsWith('/mcp')) {
    return false;
  }

  // JSON helper
  const sendJson = (status: number, data: any): boolean => {
    if (!res.writableEnded) {
      res.statusCode = status;
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Cache-Control', 'no-store');
      res.end(JSON.stringify(data));
    }
    return true;
  };

  let rawBodyPromise: Promise<Buffer> | null = null;
  const getRawBody = async (): Promise<Buffer> => {
    if (rawBodyPromise) return rawBodyPromise;
    rawBodyPromise = new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      req.on('data', chunk => {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buffer.length;
        if (total > 1e6) {
          req.destroy();
          reject(new Error('Request payload too large'));
          return;
        }
        chunks.push(buffer);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
    return rawBodyPromise;
  };

  const getBody = async (): Promise<any> => {
    const raw = await getRawBody();
    return raw.length ? JSON.parse(raw.toString('utf8')) : {};
  };

  // Extract auth session from Bearer header or HttpOnly session cookie
  const authHeader = req.headers.authorization || '';
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
  const cookies = parseCookies(req.headers.cookie);
  const cookieToken = cookies[SESSION_COOKIE_NAME] || '';
  const token = bearerToken || cookieToken;
  const session = verifySessionToken(token);
  const publicOrigin = getPublicOrigin(req);
  const isHttpsRequest = publicOrigin.startsWith('https://');
  const clientIp = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '127.0.0.1').split(',')[0].trim();
  if (session && !storage.getUser(session.userId)) {
    storage.upsertUser({
      id: session.userId,
      email: session.email,
      name: session.name,
      picture: session.picture,
      role: 'user',
      createdAt: Date.now(),
      lastLogin: Date.now(),
      provider: 'Recovered signed session'
    }, {
      ip: String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim(),
      userAgent: req.headers['user-agent'] || 'Unknown'
    });
  }

  const pathname = url.split('?')[0];
  const query = new URL(url, 'http://localhost:3000').searchParams;

  const enforceRateLimit = (limiter: ReturnType<typeof createRateLimiter>, scope: string): boolean => {
    const check = limiter.check(`${scope}:${clientIp}`);
    if (!check.allowed) {
      res.setHeader('Retry-After', String(check.retryAfterSeconds));
      sendJson(429, { error: 'Demasiadas solicitudes. Intenta nuevamente en unos segundos.' });
      return false;
    }
    return true;
  };

  try {
    // 0. Direct OAuth 2.0 Callback Route (Browser Redirect Flow)
    if (pathname === '/auth/google/callback') {
      const code = query.get('code');
      const errorParam = query.get('error');
      const state = query.get('state') || '';

      if (errorParam) {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(`
          <!DOCTYPE html>
          <html>
            <head><title>Error de Autenticación</title></head>
            <body style="background:#030712;color:#f87171;font-family:sans-serif;display:flex;flex-direction:column;align-items:center;justify-content:center;height:100vh;padding:20px;text-align:center;">
              <h2>Acceso cancelado</h2>
              <p>${escapeHtml(errorParam)}</p>
              <button onclick="window.close()" style="margin-top:15px;padding:8px 16px;background:#1e293b;color:#fff;border:1px solid #334155;border-radius:8px;cursor:pointer;">Cerrar Ventana</button>
            </body>
          </html>
        `);
        return true;
      }

      const origin = publicOrigin;
      const redirectUri = `${origin}/auth/google/callback`;

      const ip = clientIp;
      const userAgent = req.headers['user-agent'] || 'Unknown';

      if (code && verifyGoogleOAuthState(state, redirectUri)) {
        const user = await exchangeGoogleAuthCode(code, redirectUri, { ip, userAgent });
        if (user) {
          const sessionToken = createSessionToken(user);
          const safeUserJson = JSON.stringify(user).replace(/</g, '\\u003c');
          const safeOriginJson = JSON.stringify(origin);
          res.statusCode = 200;
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.setHeader('Set-Cookie', buildSessionCookie(sessionToken, isHttpsRequest));
          res.end(`
            <!DOCTYPE html>
            <html>
              <head><title>Autenticado con Google</title></head>
              <body style="background:#030712;color:#fff;font-family:sans-serif;display:flex;flex-direction:column;align-items:center;justify-content:center;height:100vh;">
                <div style="text-align:center;">
                  <h3 style="margin:0 0 8px 0;font-weight:700;">¡Autenticación Exitosa!</h3>
                  <p style="margin:0;color:#94a3b8;font-size:14px;">Ingresando a AuraMaster DAW...</p>
                </div>
                <script>
                  try {
                    localStorage.removeItem('auramaster_session_token');
                    localStorage.setItem('auramaster_user_profile', JSON.stringify(${safeUserJson}));
                    if (window.opener) {
                      try {
                        window.opener.postMessage({ type: 'AURAMASTER_AUTH_SUCCESS', user: ${safeUserJson} }, ${safeOriginJson});
                      } catch (e) {}
                    }
                  } catch (e) {
                    console.error(e);
                  }
                  setTimeout(function() {
                    window.close();
                  }, 600);
                </script>
              </body>
            </html>
          `);
          return true;
        }
      }

      // If exchange failed, provide clear diagnostic message instead of infinite reload
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(`
        <!DOCTYPE html>
        <html>
          <head><title>Error de Autenticación</title></head>
          <body style="background:#030712;color:#fff;font-family:sans-serif;display:flex;flex-direction:column;align-items:center;justify-content:center;height:100vh;padding:24px;text-align:center;">
            <h3 style="color:#f87171;margin:0 0 10px 0;">Error al verificar credenciales con Google</h3>
            <p style="color:#94a3b8;font-size:13px;max-width:440px;line-height:1.5;margin:0 0 15px 0;">
              El servidor no pudo intercambiar el código OAuth. Revisa que <code>GOOGLE_CLIENT_ID</code> y <code>GOOGLE_CLIENT_SECRET</code> estén definidos en tu archivo <code>.env</code> y que la URI <code>${escapeHtml(redirectUri)}</code> esté autorizada en Google Cloud Console.
            </p>
            <button onclick="window.close()" style="padding:8px 20px;background:#1e293b;color:#fff;border:1px solid #334155;border-radius:10px;font-weight:bold;cursor:pointer;">Cerrar Ventana</button>
          </body>
        </html>
      `);
      return true;
    }

    // 0.05 Server-generated OAuth URL with signed state and proxy-safe redirect URI.
    if (pathname === '/api/auth/google/start' && req.method === 'GET') {
      const clientId = process.env.GOOGLE_CLIENT_ID || process.env.VITE_GOOGLE_CLIENT_ID || '';
      if (!clientId) return sendJson(503, { error: 'Google OAuth no está configurado' });
      const redirectUri = `${getPublicOrigin(req)}/auth/google/callback`;
      const state = createGoogleOAuthState(redirectUri);
      const params = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: 'openid email profile',
        prompt: 'select_account',
        state
      });
      return sendJson(200, { authorizationUrl: `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}` });
    }

    // 0.1 Public Google OAuth Client ID endpoint
    if (pathname === '/api/auth/google-client-id' && req.method === 'GET') {
      const clientId = process.env.GOOGLE_CLIENT_ID || process.env.VITE_GOOGLE_CLIENT_ID || '';
      return sendJson(200, { clientId });
    }

    // 1. Google OAuth Login Endpoint (JSON API)
    if (pathname === '/api/auth/google' && req.method === 'POST') {
      if (!enforceRateLimit(authLimiter, 'auth')) return true;
      const body = await getBody();
      let user = null;

      if (body.idToken) {
        user = await verifyGoogleIdToken(body.idToken);
      } else if (body.code) {
        user = await exchangeGoogleAuthCode(body.code, body.redirectUri || `${publicOrigin}/auth/google/callback`);
      } else if (body.isDevLogin && process.env.ALLOW_DEV_LOGIN === 'true') {
        user = createDevUser(body.email || 'studio.engineer@auramaster.ai', body.name || 'Google Audio Engineer');
      }

      if (!user) {
        return sendJson(401, { error: 'Token de autenticación de Google inválido o expirado' });
      }

      const sessionToken = createSessionToken(user);
      res.setHeader('Set-Cookie', buildSessionCookie(sessionToken, isHttpsRequest));
      return sendJson(200, {
        success: true,
        user
      });
    }

    // 2. Get Current User Profile
    if (pathname === '/api/auth/me' && req.method === 'GET') {
      if (!session) {
        return sendJson(401, { error: 'No autenticado' });
      }
      return sendJson(200, { success: true, user: storage.getUser(session.userId) || session });
    }

    // Billing status and current commercial tiers.
    if (pathname === '/api/site-config' && req.method === 'GET') {
      const commercial = storage.getCommercialConfig();
      const publicPlan = (key: keyof typeof commercial.plans) => ({
        enabled: commercial.plans[key].enabled,
        originalPriceUsd: commercial.plans[key].displayPriceUsd,
        priceUsd: effectiveAmount(commercial.plans[key].displayPriceUsd, commercial.plans[key].discountPercent),
        discountPercent: commercial.plans[key].discountPercent
      });
      return sendJson(200, {
        announcement: commercial.announcement,
        freeGenerations: commercial.freeGenerations,
        currency: commercial.currency,
        plans: {
          payg: publicPlan('payg'),
          pro_monthly: publicPlan('pro_monthly'),
          pro_annual: publicPlan('pro_annual')
        }
      });
    }

    // Billing status and current commercial tiers.
    if (pathname === '/api/billing/status' && req.method === 'GET') {
      if (!session) return sendJson(401, { error: 'No autenticado' });
      const user = storage.getUser(session.userId);
      const commercial = storage.getCommercialConfig();
      const publicPlan = (key: keyof typeof commercial.plans) => ({
        enabled: commercial.plans[key].enabled,
        originalPriceUsd: commercial.plans[key].displayPriceUsd,
        priceUsd: effectiveAmount(commercial.plans[key].displayPriceUsd, commercial.plans[key].discountPercent),
        discountPercent: commercial.plans[key].discountPercent,
        amount: effectiveAmount(commercial.plans[key].baseAmount, commercial.plans[key].discountPercent),
        currency: commercial.currency
      });
      return sendJson(200, {
        user,
        tiers: {
          free: { priceUsd: 0, generations: commercial.freeGenerations },
          payg: { ...publicPlan('payg'), credits: 1 },
          pro_monthly: { ...publicPlan('pro_monthly'), unlimited: true, apiKeyVault: true },
          pro_annual: { ...publicPlan('pro_annual'), unlimited: true, apiKeyVault: true }
        }
      });
    }

    // Create a Bold payment link. The secret credentials remain server-side.
    if (pathname === '/api/billing/bold/checkout' && req.method === 'POST') {
      if (!enforceRateLimit(billingLimiter, 'checkout')) return true;
      if (!session) return sendJson(401, { error: 'Debes iniciar sesión con Google' });
      if (storage.isOwnerUser(session.userId)) {
        return sendJson(409, { code: 'OWNER_BYPASS', error: 'La cuenta owner tiene acceso ilimitado y no necesita realizar pagos.' });
      }
      const body = await getBody();
      const plan = body.plan as 'payg' | 'pro_monthly' | 'pro_annual';
      const commercial = storage.getCommercialConfig();
      const planConfig = commercial.plans[plan];
      if (!planConfig) return sendJson(400, { error: 'Plan no válido' });
      if (!planConfig.enabled) return sendJson(409, { error: 'Esta oferta no está disponible actualmente.' });
      const quantity = plan === 'payg' ? Math.max(1, Math.min(100, Number.parseInt(body.quantity || '1', 10))) : 1;
      const unitAmount = effectiveAmount(planConfig.baseAmount, planConfig.discountPercent);
      const expectedAmount = Number((unitAmount * quantity).toFixed(2));
      const currency = commercial.currency;
      const apiKey = process.env.BOLD_API_KEY || '';
      if (!apiKey) return sendJson(503, { error: 'Bold aún no está configurado en el servidor' });

      const reference = `AM-${crypto.randomBytes(10).toString('hex')}-${Date.now().toString(36)}`;
      const user = storage.getUser(session.userId);
      const boldPayload = {
        amount_type: 'CLOSE',
        amount: { currency, total_amount: expectedAmount, tip_amount: 0 },
        reference,
        description: quantity > 1 ? `${planDescriptions[plan]} x${quantity}` : planDescriptions[plan],
        callback_url: process.env.BOLD_REDIRECT_URL || `${getPublicOrigin(req)}/?payment=completed`,
        payer_email: user?.email || session.email
      };
      const boldRes = await fetch('https://integrations.api.bold.co/online/link/v1', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `x-api-key ${apiKey}` },
        body: JSON.stringify(boldPayload)
      });
      const boldData: any = await boldRes.json().catch(() => ({}));
      const checkoutUrl = boldData?.payload?.url;
      const paymentLink = boldData?.payload?.payment_link;
      if (!boldRes.ok || !checkoutUrl || !paymentLink) {
        console.error('[Bold] Checkout creation failed', boldRes.status, boldData?.errors || 'Unknown response');
        return sendJson(502, { error: 'Bold no pudo crear el enlace de pago. Intenta nuevamente.' });
      }
      const now = Date.now();
      const transaction: PaymentTransaction = {
        reference, userId: session.userId, plan, quantity, expectedAmount, currency,
        status: 'PENDING', paymentLink, checkoutUrl, notificationIds: [], createdAt: now, updatedAt: now
      };
      storage.createPaymentTransaction(transaction);
      return sendJson(200, { checkoutUrl, reference });
    }

    // Signed Bold webhook. Bold signs Base64(raw body) with HMAC-SHA256.
    if (pathname === '/api/webhooks/bold' && req.method === 'POST') {
      const secret = process.env.BOLD_SECRET_KEY || '';
      if (!secret) return sendJson(503, { error: 'Webhook Bold no configurado' });
      const raw = await getRawBody();
      const receivedSignature = String(req.headers['x-bold-signature'] || '').trim().toLowerCase();
      const calculated = crypto.createHmac('sha256', secret).update(raw.toString('base64')).digest('hex');
      const received = Buffer.from(receivedSignature, 'hex');
      const expected = Buffer.from(calculated, 'hex');
      if (!receivedSignature || received.length !== expected.length || !crypto.timingSafeEqual(received, expected)) {
        return sendJson(400, { error: 'Firma Bold inválida' });
      }
      const event = raw.length ? JSON.parse(raw.toString('utf8')) : {};
      const data = event.data || {};
      const referenceOrLink = data?.metadata?.reference || data.reference || data.payment_link || '';
      if (!event.id || !event.type || !referenceOrLink) return sendJson(400, { error: 'Evento Bold incompleto' });
      try {
        const result = storage.recordPaymentEvent(referenceOrLink, {
          notificationId: String(event.id),
          type: String(event.type),
          paymentId: data.payment_id ? String(data.payment_id) : undefined,
          amount: data.amount?.total === undefined ? undefined : Number(data.amount.total),
          currency: data.amount?.currency ? String(data.amount.currency) : undefined
        });
        return sendJson(200, { received: true, duplicate: result.duplicate });
      } catch (e: any) {
        console.error('[Bold] Rejected verified webhook:', e.message);
        return sendJson(400, { error: e.message || 'No se pudo asociar la transacción' });
      }
    }

    if (pathname === '/api/usage/consume' && req.method === 'POST') {
      if (!enforceRateLimit(billingLimiter, 'usage')) return true;
      if (!session) return sendJson(401, { error: 'No autenticado' });
      const body = await getBody();
      const count = Number(body.count || 1);
      const operationId = String(body.operationId || '');
      if (!operationId) return sendJson(400, { error: 'Falta operationId' });
      const user = storage.consumeGenerations(session.userId, count, operationId);
      return sendJson(200, { success: true, user });
    }

    // 3. Logout (Revokes active token + clears HttpOnly session cookie)
    if (pathname === '/api/auth/logout' && req.method === 'POST') {
      if (token) revokeSessionToken(token);
      res.setHeader('Set-Cookie', buildClearedSessionCookie(isHttpsRequest));
      return sendJson(200, { success: true });
    }

    // 4. Get User AI Config (Masked - never returns plain key!)
    if (pathname === '/api/ai/config' && req.method === 'GET') {
      if (!session) {
        return sendJson(401, { error: 'Debes iniciar sesión con Google para acceder al baúl de IA' });
      }
      if (!storage.isProUser(session.userId)) {
        return sendJson(403, { code: 'PRO_REQUIRED', error: 'El baúl de API Keys está disponible únicamente en Pro Ilimitado.' });
      }

      const cred = storage.getCredential(session.userId);
      if (!cred) {
        return sendJson(200, {
          configured: false,
          provider: 'gemini',
          model: 'gemini-2.5-flash',
          maskedKey: null
        });
      }

      return sendJson(200, {
        configured: true,
        provider: cred.provider,
        model: cred.model,
        baseUrl: cred.baseUrl,
        maskedKey: cred.maskedKey,
        updatedAt: cred.updatedAt
      });
    }

    // 5. Save & Encrypt User API Key (AES-256-GCM)
    if (pathname === '/api/ai/config' && req.method === 'POST') {
      if (!enforceRateLimit(aiLimiter, 'ai_config')) return true;
      if (!session) {
        return sendJson(401, { error: 'Debes iniciar sesión con Google' });
      }
      if (!storage.isProUser(session.userId)) {
        return sendJson(403, { code: 'PRO_REQUIRED', error: 'Necesitas Pro Ilimitado para añadir una API Key.' });
      }

      const body = await getBody();
      const { provider = 'gemini', model = 'gemini-2.5-flash', apiKey, baseUrl } = body;

      if (!ALLOWED_AI_PROVIDERS.has(String(provider))) {
        return sendJson(400, { error: 'Proveedor de IA no válido' });
      }
      if (!model || typeof model !== 'string' || model.trim().length > 120) {
        return sendJson(400, { error: 'Modelo de IA no válido' });
      }
      if (!apiKey || typeof apiKey !== 'string' || !apiKey.trim() || apiKey.trim().length > 512) {
        return sendJson(400, { error: 'La API Key no puede estar vacía o exceder el límite permitido' });
      }

      let safeBaseUrl: string | undefined;
      if (baseUrl !== undefined && String(baseUrl).trim() !== '') {
        try {
          safeBaseUrl = await validateExternalAiBaseUrl(String(baseUrl));
        } catch (err: any) {
          return sendJson(400, { error: err?.message || 'URL base inválida' });
        }
      }

      // Encrypt with AES-256-GCM + User Isolation
      const { encryptedKey, iv, authTag, maskedKey } = encryptApiKey(apiKey, session.userId);

      const credential: StoredUserCredential = {
        userId: session.userId,
        email: session.email,
        provider,
        model: model.trim(),
        baseUrl: safeBaseUrl,
        encryptedKey,
        iv,
        authTag,
        maskedKey,
        updatedAt: Date.now()
      };

      storage.saveCredential(credential);

      return sendJson(200, {
        success: true,
        message: '¡API Key cifrada con AES-256-GCM y resguardada exitosamente en el VPS!',
        config: {
          configured: true,
          provider,
          model: credential.model,
          baseUrl: safeBaseUrl,
          maskedKey,
          updatedAt: credential.updatedAt
        }
      });
    }

    // 6. Delete User API Key (Purge from Vault)
    if (pathname === '/api/ai/config' && req.method === 'DELETE') {
      if (!session) {
        return sendJson(401, { error: 'Debes iniciar sesión con Google' });
      }
      if (!storage.isProUser(session.userId)) {
        return sendJson(403, { code: 'PRO_REQUIRED', error: 'Necesitas Pro Ilimitado para gestionar el baúl de API Keys.' });
      }

      const deleted = storage.deleteCredential(session.userId);
      return sendJson(200, {
        success: true,
        message: deleted ? 'API Key eliminada del baúl seguro del VPS' : 'No había clave guardada'
      });
    }

    // 7. Test AI Connection Server-Side
    if (pathname === '/api/ai/test' && req.method === 'POST') {
      if (!enforceRateLimit(aiLimiter, 'ai_test')) return true;
      if (!session) {
        return sendJson(401, { error: 'Debes iniciar sesión con Google' });
      }
      if (!storage.isProUser(session.userId)) {
        return sendJson(403, { code: 'PRO_REQUIRED', error: 'Necesitas Pro Ilimitado para usar una API Key propia.' });
      }

      try {
        const testResult = await executeAiMasteringSuggestion(
          session.userId,
          'Test connection: natural acoustic warm polish',
          {}
        );
        return sendJson(200, { success: true, message: '¡Conexión y cifrado verificados con éxito!', testResult });
      } catch (e: any) {
        return sendJson(400, { success: false, error: e.message || 'Error al conectar con la API' });
      }
    }

    // 8. Core Secure AI Mastering Suggestion Proxy
    if (pathname === '/api/ai/mastering-suggestion' && req.method === 'POST') {
      if (!enforceRateLimit(aiLimiter, 'ai_suggest')) return true;
      if (!session) {
        return sendJson(401, { error: 'Debes iniciar sesión con Google para usar el Asistente IA' });
      }
      if (!storage.isProUser(session.userId)) {
        return sendJson(403, { code: 'PRO_REQUIRED', error: 'El Asistente con API Key propia está disponible únicamente en Pro Ilimitado.' });
      }

      const body = await getBody();
      const { prompt, currentParams } = body;

      if (!prompt || !prompt.trim()) {
        return sendJson(400, { error: 'El prompt no puede estar vacío' });
      }

      const suggestedParams = await executeAiMasteringSuggestion(session.userId, prompt, currentParams);
      return sendJson(200, { success: true, suggestedParams });
    }

    // 8.5 Universal MCP Endpoint (Streamable HTTP JSON-RPC 2.0) + Browser DAW Bridge + 1-Click Installers
    if (pathname === '/mcp') {
      if (!enforceRateLimit(mcpLimiter, 'mcp')) return true;
      if (req.method === 'GET') {
        return sendJson(200, {
          name: 'auramaster-mcp',
          protocolVersion: '2024-11-05',
          transport: 'streamable-http',
          endpoint: `${publicOrigin}/mcp`
        });
      }
      if (req.method !== 'POST') {
        return sendJson(405, { error: 'Method not allowed' });
      }

      let mcpUser = bearerToken.startsWith('am_mcp_')
        ? storage.findUserByMcpToken(bearerToken)
        : (session ? storage.getUser(session.userId) : null);

      if (!mcpUser) {
        return sendJson(401, { error: 'Token MCP inválido o no autenticado' });
      }
      if (!storage.isAgentAuthorized(mcpUser.id)) {
        return sendJson(403, { code: 'PRO_REQUIRED', error: 'El servidor MCP está disponible únicamente en Pro Ilimitado.' });
      }

      const rpc = await getBody();
      const mcpResult = await handleMcpRpcRequest(mcpUser, rpc);
      if (mcpResult.status === 202) {
        res.statusCode = 202;
        res.end();
        return true;
      }
      return sendJson(mcpResult.status, mcpResult.body);
    }

    if (pathname === '/api/mcp/bridge' && req.method === 'GET') {
      if (!session) return sendJson(401, { error: 'No autenticado' });
      if (!storage.isAgentAuthorized(session.userId)) {
        return sendJson(403, { code: 'PRO_REQUIRED', error: 'Requiere Pro Ilimitado' });
      }
      registerDawBridge(session.userId, req, res);
      return true;
    }

    if (pathname === '/api/mcp/bridge/result' && req.method === 'POST') {
      if (!session) return sendJson(401, { error: 'No autenticado' });
      const body = await getBody();
      const ok = resolveDawBridgeResult(session.userId, String(body.commandId || ''), body.result, body.error);
      return sendJson(ok ? 200 : 404, { success: ok });
    }

    if (pathname === '/api/agent/token' && req.method === 'GET') {
      if (!session) return sendJson(401, { error: 'Debes iniciar sesión con Google' });
      if (!storage.isAgentAuthorized(session.userId)) {
        return sendJson(403, { code: 'PRO_REQUIRED', error: 'El conector MCP requiere Pro Ilimitado.' });
      }
      let info = storage.getMcpTokenInfo(session.userId);
      if (!info.configured || !info.token) {
        const issued = storage.issueMcpToken(session.userId);
        info = { configured: true, maskedToken: issued.maskedToken, token: issued.token, createdAt: issued.createdAt };
      }
      return sendJson(200, {
        ...info,
        mcpUrl: `${publicOrigin}/mcp`,
        bridgeConnected: isDawBridgeConnected(session.userId)
      });
    }

    if (pathname === '/api/agent/token' && req.method === 'POST') {
      if (!enforceRateLimit(mcpLimiter, 'mcp_token')) return true;
      if (!session) return sendJson(401, { error: 'Debes iniciar sesión con Google' });
      if (!storage.isAgentAuthorized(session.userId)) {
        return sendJson(403, { code: 'PRO_REQUIRED', error: 'El conector MCP requiere Pro Ilimitado.' });
      }
      const issued = storage.issueMcpToken(session.userId);
      return sendJson(200, {
        configured: true,
        ...issued,
        mcpUrl: `${publicOrigin}/mcp`,
        bridgeConnected: isDawBridgeConnected(session.userId)
      });
    }

    if (pathname === '/api/agent/token' && req.method === 'DELETE') {
      if (!session) return sendJson(401, { error: 'Debes iniciar sesión con Google' });
      if (!storage.isAgentAuthorized(session.userId)) {
        return sendJson(403, { code: 'PRO_REQUIRED', error: 'El conector MCP requiere Pro Ilimitado.' });
      }
      const revoked = storage.revokeMcpToken(session.userId);
      return sendJson(200, { success: true, revoked });
    }

    if ((pathname === '/api/agent/install.sh' || pathname === '/api/agent/install.ps1') && req.method === 'GET') {
      if (!enforceRateLimit(mcpLimiter, 'mcp_install')) return true;
      const queryToken = String(query.get('token') || '').trim();
      const mcpUser = isValidMcpTokenFormat(queryToken)
        ? storage.findUserByMcpToken(queryToken)
        : (session ? storage.getUser(session.userId) : null);

      if (!mcpUser) {
        return sendJson(401, { error: 'Token MCP inválido o faltante' });
      }
      if (!storage.isAgentAuthorized(mcpUser.id)) {
        return sendJson(403, { code: 'PRO_REQUIRED', error: 'Requiere Pro Ilimitado' });
      }
      const tokenToInject = isValidMcpTokenFormat(queryToken)
        ? queryToken
        : (storage.getMcpTokenInfo(mcpUser.id).token || storage.issueMcpToken(mcpUser.id).token);

      res.statusCode = 200;
      res.setHeader('Cache-Control', 'no-store');
      if (pathname.endsWith('.ps1')) {
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.end(buildInstallPowerShellScript(publicOrigin, tokenToInject));
      } else {
        res.setHeader('Content-Type', 'text/x-shellscript; charset=utf-8');
        res.end(buildInstallShellScript(publicOrigin, tokenToInject));
      }
      return true;
    }

    // 9. Admin Registered Users List & Email Audit
    if (pathname === '/api/admin/users' && req.method === 'GET') {
      if (!session || !storage.isAdminUser(session.userId)) return sendJson(403, { error: 'Acceso de administrador requerido' });
      const users = storage.getAllUsers();
      return sendJson(200, {
        success: true,
        totalRegistered: users.length,
        users
      });
    }

    // Admin-managed prices, discounts and offer availability. Checkout always reads this server-side value.
    if (pathname === '/api/admin/commercial-config' && req.method === 'GET') {
      if (!session || !storage.isAdminUser(session.userId)) return sendJson(403, { error: 'Acceso de administrador requerido' });
      return sendJson(200, { success: true, config: storage.getCommercialConfig() });
    }

    if (pathname === '/api/admin/commercial-config' && req.method === 'PUT') {
      if (!session || !storage.isAdminUser(session.userId)) return sendJson(403, { error: 'Acceso de administrador requerido' });
      const body = await getBody();
      if (!body?.plans) return sendJson(400, { error: 'Configuración comercial incompleta' });
      const config = storage.updateCommercialConfig(body);
      return sendJson(200, { success: true, config });
    }

    // 10. Admin Export All Users as CSV
    if (pathname === '/api/admin/emails.csv' && req.method === 'GET') {
      if (!session || !storage.isAdminUser(session.userId)) return sendJson(403, { error: 'Acceso de administrador requerido' });
      const fs = await import('fs');
      const csvPath = storage.getCsvFilePath();
      if (fs.existsSync(csvPath)) {
        const content = fs.readFileSync(csvPath, 'utf8');
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="auramaster_users_emails.csv"');
        res.end(content);
        return true;
      } else {
        return sendJson(404, { error: 'No se encontró el registro de correos' });
      }
    }

    return sendJson(404, { error: 'Endpoint no encontrado' });
  } catch (error: any) {
    console.error('[API Router Error]', error);
    return sendJson(500, { error: error.message || 'Error interno del servidor' });
  }
}
