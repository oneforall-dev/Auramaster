export interface McpTokenInfo {
  configured: boolean;
  maskedToken: string | null;
  token?: string;
  mcpUrl?: string;
  bridgeConnected?: boolean;
  createdAt?: number;
  lastUsedAt?: number;
}

export async function getMcpTokenInfo(): Promise<McpTokenInfo | null> {
  try {
    const res = await fetch('/api/agent/token', { credentials: 'include' });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

export async function rotateMcpToken(): Promise<McpTokenInfo> {
  const res = await fetch('/api/agent/token', {
    method: 'POST',
    credentials: 'include'
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'No se pudo generar el token MCP');
  return data;
}

export async function revokeMcpToken(): Promise<boolean> {
  const res = await fetch('/api/agent/token', {
    method: 'DELETE',
    credentials: 'include'
  });
  return res.ok;
}

export interface DawMcpHandlers {
  getStudioState: () => any;
  getAudioAnalysis: () => any;
  applyChainParams: (patch: Record<string, any>) => any;
  runMastering: (mode: 'combo' | 'spotify' | 'peak' | 'punch') => Promise<any>;
}

export function connectDawMcpBridge(handlers: DawMcpHandlers): () => void {
  if (typeof window === 'undefined' || typeof EventSource === 'undefined') {
    return () => {};
  }

  const es = new EventSource('/api/mcp/bridge', { withCredentials: true });

  const postResult = async (commandId: string, result?: any, error?: string) => {
    await fetch('/api/mcp/bridge/result', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ commandId, result, error })
    }).catch(() => {});
  };

  es.addEventListener('mcp_command', async (event: MessageEvent) => {
    let payload: { commandId: string; action: string; args?: any };
    try {
      payload = JSON.parse(event.data);
    } catch {
      return;
    }

    const { commandId, action, args } = payload;
    try {
      let result: any;
      if (action === 'get_studio_state') {
        result = handlers.getStudioState();
      } else if (action === 'get_audio_analysis') {
        result = handlers.getAudioAnalysis();
      } else if (action === 'apply_chain_params') {
        result = handlers.applyChainParams(args?.patch || {});
      } else if (action === 'run_mastering') {
        result = await handlers.runMastering(args?.mode || 'combo');
      } else {
        throw new Error(`Acción DAW no soportada: ${action}`);
      }
      await postResult(commandId, result);
    } catch (err: any) {
      await postResult(commandId, undefined, err?.message || 'Error ejecutando comando en el DAW');
    }
  });

  return () => {
    es.close();
  };
}
