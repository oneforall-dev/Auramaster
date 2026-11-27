import crypto from 'crypto';
import { IncomingMessage, ServerResponse } from 'http';
import { storage, UserProfile } from './storage';

const MCP_PROTOCOL_VERSION = '2024-11-05';

interface BridgeClient {
  id: string;
  userId: string;
  res: ServerResponse;
  connectedAt: number;
  heartbeat: ReturnType<typeof setInterval>;
}

interface PendingCommand {
  userId: string;
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const activeBridges = new Map<string, BridgeClient>(); // userId -> latest active DAW tab
const pendingCommands = new Map<string, PendingCommand>(); // commandId -> pending promise

export function isDawBridgeConnected(userId: string): boolean {
  const client = activeBridges.get(userId);
  return Boolean(client && !client.res.writableEnded);
}

export function registerDawBridge(userId: string, req: IncomingMessage, res: ServerResponse): void {
  const existing = activeBridges.get(userId);
  if (existing) {
    clearInterval(existing.heartbeat);
    try { existing.res.end(); } catch {}
  }

  const clientId = crypto.randomUUID();
  res.statusCode = 200;
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');

  const sendEvent = (event: string, data: any) => {
    if (!res.writableEnded) {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    }
  };

  sendEvent('bridge_ready', { clientId, userId, connectedAt: Date.now() });

  const heartbeat = setInterval(() => {
    if (!res.writableEnded) {
      res.write(`: keepalive ${Date.now()}\n\n`);
    }
  }, 20_000);
  heartbeat.unref();

  activeBridges.set(userId, { id: clientId, userId, res, connectedAt: Date.now(), heartbeat });

  req.on('close', () => {
    clearInterval(heartbeat);
    const current = activeBridges.get(userId);
    if (current?.id === clientId) {
      activeBridges.delete(userId);
    }
  });
}

export function resolveDawBridgeResult(userId: string, commandId: string, result: any, error?: string): boolean {
  const pending = pendingCommands.get(commandId);
  if (!pending || pending.userId !== userId) return false;
  clearTimeout(pending.timer);
  pendingCommands.delete(commandId);
  if (error) {
    pending.reject(new Error(error));
  } else {
    pending.resolve(result);
  }
  return true;
}

export async function dispatchToDawBridge(
  userId: string,
  action: string,
  args: Record<string, any> = {},
  timeoutMs = 15_000
): Promise<any> {
  const client = activeBridges.get(userId);
  if (!client || client.res.writableEnded) {
    throw new Error('NO_ACTIVE_DAW_TAB: Abre AuraMaster en tu navegador e inicia sesión para ejecutar esta herramienta en vivo.');
  }

  const commandId = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingCommands.delete(commandId);
      reject(new Error(`Tiempo de espera agotado (${Math.round(timeoutMs / 1000)}s) esperando respuesta del DAW.`));
    }, timeoutMs);

    pendingCommands.set(commandId, { userId, resolve, reject, timer });
    client.res.write(`event: mcp_command\ndata: ${JSON.stringify({ commandId, action, args })}\n\n`);
  });
}

const clamp = (val: unknown, min: number, max: number): number | undefined => {
  if (typeof val !== 'number' || !Number.isFinite(val)) return undefined;
  return Math.max(min, Math.min(max, val));
};

export function sanitizeChainPatch(input: any): Record<string, any> {
  if (!input || typeof input !== 'object') throw new Error('Parámetros inválidos.');
  const patch: Record<string, any> = {};

  const gain = clamp(input.gain, 0.1, 4.0);
  if (gain !== undefined) patch.gain = gain;

  const stereoWidth = clamp(input.stereoWidth, 0.0, 2.0);
  if (stereoWidth !== undefined) patch.stereoWidth = stereoWidth;

  if (input.eq && typeof input.eq === 'object') {
    const eq: Record<string, any> = {};
    if (typeof input.eq.enabled === 'boolean') eq.enabled = input.eq.enabled;
    for (const band of ['low', 'lowMid', 'mid', 'highMid', 'high']) {
      const b = input.eq[band];
      if (b && typeof b === 'object') {
        const cleanBand: Record<string, number> = {};
        const freq = clamp(b.frequency, 20, 20000);
        const bgain = clamp(b.gain, -12, 12);
        const q = clamp(b.q, 0.2, 10);
        if (freq !== undefined) cleanBand.frequency = freq;
        if (bgain !== undefined) cleanBand.gain = bgain;
        if (q !== undefined) cleanBand.q = q;
        if (Object.keys(cleanBand).length > 0) eq[band] = cleanBand;
      }
    }
    if (Object.keys(eq).length > 0) patch.eq = eq;
  }

  if (input.multiband && typeof input.multiband === 'object') {
    const mb: Record<string, any> = {};
    if (typeof input.multiband.enabled === 'boolean') mb.enabled = input.multiband.enabled;
    for (const band of ['low', 'mid', 'high']) {
      const b = input.multiband[band];
      if (b && typeof b === 'object') {
        const cleanBand: Record<string, number> = {};
        const threshold = clamp(b.threshold, -60, 0);
        const ratio = clamp(b.ratio, 1, 20);
        const attack = clamp(b.attack, 0.001, 1.0);
        const release = clamp(b.release, 0.01, 1.5);
        if (threshold !== undefined) cleanBand.threshold = threshold;
        if (ratio !== undefined) cleanBand.ratio = ratio;
        if (attack !== undefined) cleanBand.attack = attack;
        if (release !== undefined) cleanBand.release = release;
        if (Object.keys(cleanBand).length > 0) mb[band] = cleanBand;
      }
    }
    if (Object.keys(mb).length > 0) patch.multiband = mb;
  }

  if (input.transient && typeof input.transient === 'object') {
    const tr: Record<string, any> = {};
    if (typeof input.transient.enabled === 'boolean') tr.enabled = input.transient.enabled;
    const amount = clamp(input.transient.amount, -100, 100);
    const sustain = clamp(input.transient.sustain, -100, 100);
    if (amount !== undefined) tr.amount = amount;
    if (sustain !== undefined) tr.sustain = sustain;
    if (Object.keys(tr).length > 0) patch.transient = tr;
  }

  if (input.distortion && typeof input.distortion === 'object') {
    const dist: Record<string, any> = {};
    if (typeof input.distortion.enabled === 'boolean') dist.enabled = input.distortion.enabled;
    const amount = clamp(input.distortion.amount, 0, 100);
    if (amount !== undefined) dist.amount = amount;
    if (Object.keys(dist).length > 0) patch.distortion = dist;
  }

  if (input.limiter && typeof input.limiter === 'object') {
    const lim: Record<string, any> = {};
    if (typeof input.limiter.enabled === 'boolean') lim.enabled = input.limiter.enabled;
    const threshold = clamp(input.limiter.threshold, -6.0, -0.3);
    const breathe = clamp(input.limiter.breathe, 0, 100);
    if (threshold !== undefined) lim.threshold = threshold;
    if (breathe !== undefined) lim.breathe = breathe;
    if (Object.keys(lim).length > 0) patch.limiter = lim;
  }

  return patch;
}

export const MCP_TOOLS = [
  {
    name: 'am_auth_status',
    description: 'Verify connection to AuraMaster, active user subscription plan, and whether a live browser DAW tab is connected.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'am_get_studio_state',
    description: 'Get loaded tracks, processing mode (stems or bulk), active preset, bypass state, and current DSP mastering chain parameters from the connected AuraMaster DAW.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'am_get_audio_analysis',
    description: 'Get live audio metrics (LUFS-I, True Peak, LRA, Crest Factor) and the latest Quality-First V2 Pass A / Pass B (L0-L4) mastering report from the connected DAW.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'am_apply_chain_params',
    description: 'Apply safe, clamped adjustments to 5-band EQ, 3-band multiband compressor, transient shaper, saturation, gain, stereoWidth, or limiter in the connected AuraMaster DAW for real-time A/B listening.',
    inputSchema: {
      type: 'object',
      properties: {
        eq: { type: 'object', description: '5-band EQ patch (low, lowMid, mid, highMid, high with frequency, gain [-12..12], q [0.2..10])' },
        multiband: { type: 'object', description: '3-band compressor patch (low, mid, high with threshold, ratio, attack, release)' },
        transient: { type: 'object', description: 'Transient shaper patch (amount, sustain)' },
        distortion: { type: 'object', description: 'Tape/harmonic saturation patch (enabled, amount [0..100])' },
        gain: { type: 'number', description: 'Linear output gain [0.1..4.0]' },
        stereoWidth: { type: 'number', description: 'Stereo width multiplier [0.0..2.0]' },
        limiter: { type: 'object', description: 'True-Peak limiter patch (enabled, threshold [-6.0..-0.3], breathe [0..100])' }
      }
    }
  },
  {
    name: 'am_run_mastering',
    description: 'Trigger Quality-First Adaptive Mastering V2 (Pass A tournament + Pass B Spotify boundary loudness exploration) on the active track/stems in the connected AuraMaster DAW.',
    inputSchema: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['combo', 'spotify', 'peak', 'punch'],
          description: 'Mastering preset goal (default: combo)'
        }
      }
    }
  }
];

export async function handleMcpRpcRequest(
  user: UserProfile,
  rpc: any
): Promise<{ status: number; body?: any }> {
  if (!rpc || typeof rpc !== 'object' || rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string') {
    return {
      status: 400,
      body: { jsonrpc: '2.0', id: rpc?.id ?? null, error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' } }
    };
  }

  const id = rpc.id ?? null;

  if (rpc.method === 'notifications/initialized' || rpc.method.startsWith('notifications/')) {
    return { status: 202 };
  }

  if (rpc.method === 'initialize') {
    return {
      status: 200,
      body: {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: 'auramaster-mcp', version: '1.0.0' }
        }
      }
    };
  }

  if (rpc.method === 'ping') {
    return { status: 200, body: { jsonrpc: '2.0', id, result: {} } };
  }

  if (rpc.method === 'tools/list') {
    return {
      status: 200,
      body: { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } }
    };
  }

  if (rpc.method === 'tools/call') {
    const toolName = String(rpc.params?.name || '');
    const args = rpc.params?.arguments || {};

    try {
      let output: any;

      if (toolName === 'am_auth_status') {
        output = {
          authenticated: true,
          userId: user.id,
          email: user.email,
          name: user.name,
          plan: user.plan || 'free',
          role: user.role,
          authorizedForMcp: storage.isAgentAuthorized(user.id),
          dawBridgeConnected: isDawBridgeConnected(user.id)
        };
      } else if (toolName === 'am_get_studio_state') {
        output = await dispatchToDawBridge(user.id, 'get_studio_state', {});
      } else if (toolName === 'am_get_audio_analysis') {
        output = await dispatchToDawBridge(user.id, 'get_audio_analysis', {});
      } else if (toolName === 'am_apply_chain_params') {
        const cleanPatch = sanitizeChainPatch(args);
        output = await dispatchToDawBridge(user.id, 'apply_chain_params', { patch: cleanPatch });
      } else if (toolName === 'am_run_mastering') {
        const mode = ['combo', 'spotify', 'peak', 'punch'].includes(String(args.mode || 'combo'))
          ? String(args.mode || 'combo')
          : 'combo';
        output = await dispatchToDawBridge(user.id, 'run_mastering', { mode }, 90_000);
      } else {
        return {
          status: 200,
          body: {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Herramienta MCP desconocida: ${toolName}` }
          }
        };
      }

      return {
        status: 200,
        body: {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(output, null, 2) }]
          }
        }
      };
    } catch (err: any) {
      return {
        status: 200,
        body: {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: err?.message || 'Error ejecutando herramienta MCP' }]
          }
        }
      };
    }
  }

  return {
    status: 200,
    body: {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Método MCP no soportado: ${rpc.method}` }
    }
  };
}
