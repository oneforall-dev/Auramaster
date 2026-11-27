import React, { useState, useEffect, useRef } from 'react';
import { X, Key, Cpu, CheckCircle2, AlertCircle, Eye, EyeOff, Sparkles, ShieldCheck, RefreshCw, Trash2, Lock, UserCheck, Plug, Copy, Check, ExternalLink, Terminal } from 'lucide-react';
import { AIProviderConfig, AIProvider } from '../types';
import { DEFAULT_MODELS, getSecureVaultConfig, saveSecureVaultConfig, deleteSecureVaultConfig, testSecureVaultConnection, SecureVaultStatus } from '../services/aiService';
import { authService, UserProfile } from '../services/authService';
import { getMcpTokenInfo, McpTokenInfo, revokeMcpToken, rotateMcpToken } from '../services/mcpBridge';
import { showToast } from './Toast';

interface AISettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
  onConfigSaved: (config: AIProviderConfig | null) => void;
}

export const AISettingsModal: React.FC<AISettingsModalProps> = ({ isOpen, onClose, onConfigSaved }) => {
  const [provider, setProvider] = useState<AIProvider>('gemini');
  const [apiKey, setApiKey] = useState('');
  const [model, setModel] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testResult, setTestResult] = useState<{ success: boolean; message: string } | null>(null);
  const [vaultStatus, setVaultStatus] = useState<SecureVaultStatus | null>(null);
  const [user, setUser] = useState<UserProfile | null>(null);
  const [activeTab, setActiveTab] = useState<'mcp' | 'apikey'>('mcp');
  const [mcpInfo, setMcpInfo] = useState<McpTokenInfo | null>(null);
  const [mcpLoading, setMcpLoading] = useState(false);
  const [mcpClientTab, setMcpClientTab] = useState<'oneclick' | 'antigravity' | 'codex' | 'claude' | 'cursor'>('oneclick');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const focusTimer = window.setTimeout(() => closeButtonRef.current?.focus(), 0);
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.clearTimeout(focusTimer);
      window.removeEventListener('keydown', handleKeyDown);
      document.body.style.overflow = previousOverflow;
      previousFocusRef.current?.focus();
    };
  }, [isOpen, onClose]);

  useEffect(() => {
    if (isOpen) {
      const u = authService.getUser();
      setUser(u);

      getSecureVaultConfig().then(status => {
        setVaultStatus(status);
        if (status && status.configured) {
          setProvider(status.provider || 'gemini');
          setModel(status.model || DEFAULT_MODELS[status.provider] || '');
          setBaseUrl(status.baseUrl || '');
        } else {
          setProvider('gemini');
          setModel(DEFAULT_MODELS.gemini);
        }
      });

      setMcpLoading(true);
      getMcpTokenInfo()
        .then(info => setMcpInfo(info))
        .finally(() => setMcpLoading(false));

      setTestResult(null);
      setApiKey('');
    }
  }, [isOpen]);

  const handleProviderChange = (newProvider: AIProvider) => {
    setProvider(newProvider);
    setModel(DEFAULT_MODELS[newProvider] || '');
    setTestResult(null);
    if (newProvider === 'custom' && !baseUrl) {
      setBaseUrl('http://localhost:11434/v1');
    }
  };

  const handleTest = async () => {
    setTesting(true);
    setTestResult(null);

    // If typing a new key, save and test
    if (apiKey.trim()) {
      try {
        await saveSecureVaultConfig({
          provider,
          model: model || DEFAULT_MODELS[provider],
          apiKey: apiKey.trim(),
          baseUrl: provider === 'custom' ? baseUrl : undefined
        });
      } catch (err: any) {
        setTesting(false);
        setTestResult({ success: false, message: err.message || 'Error guardando clave' });
        return;
      }
    }

    const result = await testSecureVaultConnection();
    setTesting(false);
    setTestResult(result);
  };

  const handleSave = async () => {
    if (!apiKey.trim() && (!vaultStatus || !vaultStatus.configured)) {
      setTestResult({ success: false, message: 'Por favor ingresa una API Key válida.' });
      return;
    }

    setSaving(true);
    try {
      if (apiKey.trim()) {
        const res = await saveSecureVaultConfig({
          provider,
          model: model || DEFAULT_MODELS[provider],
          apiKey: apiKey.trim(),
          baseUrl: provider === 'custom' ? baseUrl : undefined
        });
        if (res.config) setVaultStatus(res.config);
      }

      onConfigSaved({
        provider,
        apiKey: 'encrypted_in_vps',
        model: model || DEFAULT_MODELS[provider],
        baseUrl
      });
      showToast('Configuración de IA guardada en el baúl seguro.', 'success');
      onClose();
    } catch (e: any) {
      setTestResult({ success: false, message: e.message || 'Error al resguardar la clave en el baúl' });
    } finally {
      setSaving(false);
    }
  };

  const handleRemove = async () => {
    if (confirm('¿Deseas eliminar permanentemente tu API Key del baúl cifrado en el VPS?')) {
      await deleteSecureVaultConfig();
      setVaultStatus(null);
      setApiKey('');
      setTestResult(null);
      onConfigSaved(null);
      onClose();
    }
  };

  const copySnippet = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      showToast('Copiado al portapapeles.', 'success');
      window.setTimeout(() => setCopiedId(prev => (prev === id ? null : prev)), 2000);
    } catch {
      showToast('No se pudo copiar automáticamente.', 'error');
    }
  };

  const handleRotateMcp = async () => {
    setMcpLoading(true);
    try {
      const updated = await rotateMcpToken();
      setMcpInfo(updated);
      showToast('Nuevo token MCP generado. El token anterior fue revocado.', 'success');
    } catch (e: any) {
      showToast(e?.message || 'Error rotando token MCP', 'error');
    } finally {
      setMcpLoading(false);
    }
  };

  const handleRevokeMcp = async () => {
    setMcpLoading(true);
    try {
      await revokeMcpToken();
      setMcpInfo({ configured: false, maskedToken: null, bridgeConnected: mcpInfo?.bridgeConnected });
      showToast('Token MCP revocado.', 'info');
    } finally {
      setMcpLoading(false);
    }
  };

  if (!isOpen) return null;

  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://auramaster.melodia.top';
  const mcpUrl = mcpInfo?.mcpUrl || `${origin}/mcp`;
  const mcpToken = mcpInfo?.token || 'GENERA_TU_TOKEN_MCP';
  const winInstallCmd = `irm "${origin}/api/agent/install.ps1?token=${mcpToken}" | iex`;
  const unixInstallCmd = `curl -fsSL "${origin}/api/agent/install.sh?token=${mcpToken}" | bash`;
  const claudeCmd = `claude mcp add --transport http --scope user auramaster ${mcpUrl} --header "Authorization: Bearer ${mcpToken}"`;
  const antigravityJson = JSON.stringify({
    mcpServers: {
      auramaster: {
        serverUrl: mcpUrl,
        headers: { Authorization: `Bearer ${mcpToken}` }
      }
    }
  }, null, 2);
  const codexToml = `[mcp_servers.auramaster]\nurl = "${mcpUrl}"\nhttp_headers = { Authorization = "Bearer ${mcpToken}" }`;
  const cursorConfigBase64 = typeof window !== 'undefined'
    ? btoa(unescape(encodeURIComponent(JSON.stringify({ url: mcpUrl, headers: { Authorization: `Bearer ${mcpToken}` } }))))
    : '';
  const cursorDeeplink = `cursor://anysphere.cursor-deeplink/mcp/install?name=auramaster&config=${cursorConfigBase64}`;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-md p-4 animate-in fade-in duration-200" onMouseDown={e => e.target === e.currentTarget && onClose()}>
      <div className="bg-slate-900 border border-slate-700/90 rounded-3xl w-full max-w-lg overflow-hidden shadow-2xl flex flex-col" role="dialog" aria-modal="true" aria-labelledby="ai-settings-title">

        {/* Header */}
        <div className="flex items-center justify-between p-5 border-b border-slate-800 bg-slate-950/60">
          <div className="flex items-center gap-3">
            <div className="p-2.5 bg-lime-500/10 rounded-2xl border border-lime-500/20 text-lime-400 shadow-lg shadow-lime-500/10">
              <Lock size={20} />
            </div>
            <div>
              <h2 id="ai-settings-title" className="text-base font-bold text-white flex items-center gap-2">
                Baúl Cifrado de IA (VPS)
                <span className="text-[10px] font-extrabold uppercase px-2 py-0.5 bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 rounded-full">
                  AES-256-GCM
                </span>
              </h2>
              <p className="text-xs text-slate-400">
                Tu clave se almacena cifrada en el servidor y nunca se expone al cliente.
              </p>
            </div>
          </div>
          <button
            ref={closeButtonRef}
            onClick={onClose}
            aria-label="Cerrar configuración de IA"
            className="p-2 text-slate-400 hover:text-white rounded-lg hover:bg-slate-800 transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-lime-300"
          >
            <X size={18} />
          </button>
        </div>

        {/* User Account Info Pill */}
        <div className="px-5 pt-4">
          <div className="p-3 rounded-2xl bg-slate-950/90 border border-slate-800 flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <UserCheck size={16} className="text-lime-400 shrink-0" />
              <div className="flex flex-col">
                <span className="text-[11px] font-bold text-slate-200">
                  {user ? user.name : 'Usuario Autenticado'}
                </span>
                <span className="text-[10px] text-slate-400 font-mono truncate max-w-[240px]">
                  {user ? user.email : 'Autenticado vía Google OAuth'}
                </span>
              </div>
            </div>
            {vaultStatus?.configured && (
              <span className="px-2 py-0.5 rounded-md bg-emerald-500/10 text-emerald-400 border border-emerald-500/30 text-[10px] font-mono font-bold">
                CLAVE CIFRADA
              </span>
            )}
          </div>
        </div>

        {/* Mode Tabs: Universal MCP vs API Key */}
        <div className="px-5 pt-4">
          <div className="grid grid-cols-2 gap-1.5 rounded-2xl border border-slate-800 bg-slate-950 p-1">
            <button
              type="button"
              onClick={() => setActiveTab('mcp')}
              className={`flex items-center justify-center gap-2 rounded-xl py-2 text-xs font-bold transition-all ${
                activeTab === 'mcp'
                  ? 'bg-lime-500/20 text-lime-200 border border-lime-400/40 shadow-sm'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              <Plug size={14} />
              <span>Conectar mi IA (MCP)</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('apikey')}
              className={`flex items-center justify-center gap-2 rounded-xl py-2 text-xs font-bold transition-all ${
                activeTab === 'apikey'
                  ? 'bg-lime-500/20 text-lime-200 border border-lime-400/40 shadow-sm'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              <Key size={14} />
              <span>API Key Propia (VPS)</span>
            </button>
          </div>
        </div>

        {activeTab === 'mcp' ? (
          <>
            <div className="p-5 flex flex-col gap-4 overflow-y-auto max-h-[60vh]">
              {/* Live Bridge & Token Status */}
              <div className="rounded-2xl border border-slate-800 bg-slate-950/90 p-3.5 flex flex-col gap-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className={`w-2 h-2 rounded-full ${mcpInfo?.bridgeConnected ? 'bg-emerald-400' : 'bg-amber-400'}`} />
                    <span className="text-xs font-bold text-slate-200">
                      {mcpInfo?.bridgeConnected ? 'DAW conectado en vivo' : 'DAW listo para conectar'}
                    </span>
                  </div>
                  <span className="text-[10px] font-mono text-slate-400 truncate max-w-[200px]">
                    {mcpUrl}
                  </span>
                </div>

                <div className="flex items-center justify-between gap-2 rounded-xl border border-slate-800 bg-slate-900/70 px-3 py-2">
                  <div className="min-w-0">
                    <span className="block text-[10px] uppercase tracking-wider text-slate-400 font-bold">Token MCP Personal</span>
                    <span className="block font-mono text-xs text-lime-300 truncate">
                      {mcpLoading ? 'Cargando...' : (mcpInfo?.maskedToken || 'Sin token activo')}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {mcpInfo?.token && (
                      <button
                        type="button"
                        onClick={() => copySnippet('token', mcpInfo.token!)}
                        className="px-2.5 py-1.5 rounded-lg border border-slate-700 bg-slate-800 hover:bg-slate-700 text-xs font-bold text-slate-200 flex items-center gap-1"
                      >
                        {copiedId === 'token' ? <Check size={12} className="text-emerald-400" /> : <Copy size={12} />}
                        <span>Copiar</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={handleRotateMcp}
                      disabled={mcpLoading}
                      className="px-2.5 py-1.5 rounded-lg border border-lime-500/30 bg-lime-500/10 hover:bg-lime-500/20 text-xs font-bold text-lime-200 flex items-center gap-1 disabled:opacity-50"
                      title="Generar nuevo token y revocar el anterior"
                    >
                      <RefreshCw size={12} className={mcpLoading ? 'animate-spin' : ''} />
                      <span>Rotar</span>
                    </button>
                  </div>
                </div>
              </div>

              {/* Client Selector */}
              <div>
                <span className="block text-xs font-bold uppercase tracking-wider text-slate-300 mb-2">
                  Instalación en 1 clic por cliente
                </span>
                <div className="flex flex-wrap gap-1.5 mb-3">
                  {([
                    { id: 'oneclick', label: '1-Clic Universal' },
                    { id: 'cursor', label: 'Cursor' },
                    { id: 'claude', label: 'Claude Code' },
                    { id: 'antigravity', label: 'Antigravity' },
                    { id: 'codex', label: 'Codex CLI' }
                  ] as const).map(tab => (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setMcpClientTab(tab.id)}
                      className={`px-3 py-1.5 rounded-lg text-xs font-bold border transition-all ${
                        mcpClientTab === tab.id
                          ? 'bg-lime-500/20 border-lime-400 text-lime-200'
                          : 'bg-slate-950/60 border-slate-800 text-slate-400 hover:text-white'
                      }`}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>

                {mcpClientTab === 'oneclick' && (
                  <div className="space-y-3">
                    <div className="rounded-xl border border-slate-800 bg-slate-950 p-3 space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-bold text-slate-200 flex items-center gap-1.5">
                          <Terminal size={13} className="text-lime-400" /> Windows (PowerShell)
                        </span>
                        <button
                          type="button"
                          onClick={() => copySnippet('win', winInstallCmd)}
                          className="text-xs font-bold text-lime-300 hover:text-lime-200 flex items-center gap-1"
                        >
                          {copiedId === 'win' ? <Check size={12} /> : <Copy size={12} />} Copiar
                        </button>
                      </div>
                      <pre className="text-[11px] font-mono text-slate-300 bg-black/50 rounded-lg p-2.5 overflow-x-auto">{winInstallCmd}</pre>
                    </div>

                    <div className="rounded-xl border border-slate-800 bg-slate-950 p-3 space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-bold text-slate-200 flex items-center gap-1.5">
                          <Terminal size={13} className="text-cyan-400" /> macOS / Linux
                        </span>
                        <button
                          type="button"
                          onClick={() => copySnippet('unix', unixInstallCmd)}
                          className="text-xs font-bold text-lime-300 hover:text-lime-200 flex items-center gap-1"
                        >
                          {copiedId === 'unix' ? <Check size={12} /> : <Copy size={12} />} Copiar
                        </button>
                      </div>
                      <pre className="text-[11px] font-mono text-slate-300 bg-black/50 rounded-lg p-2.5 overflow-x-auto">{unixInstallCmd}</pre>
                    </div>
                  </div>
                )}

                {mcpClientTab === 'cursor' && (
                  <div className="rounded-xl border border-slate-800 bg-slate-950 p-4 space-y-3">
                    <p className="text-xs text-slate-300">Haz clic para abrir Cursor e instalar AuraMaster MCP automáticamente:</p>
                    <a
                      href={cursorDeeplink}
                      className="inline-flex items-center gap-2 rounded-xl bg-lime-400 px-4 py-2.5 text-xs font-black text-slate-950 hover:bg-lime-300 transition-colors"
                    >
                      <ExternalLink size={14} /> Instalar en Cursor (1 clic)
                    </a>
                  </div>
                )}

                {mcpClientTab === 'claude' && (
                  <div className="rounded-xl border border-slate-800 bg-slate-950 p-3 space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-bold text-slate-200">Comando Claude Code</span>
                      <button type="button" onClick={() => copySnippet('claude', claudeCmd)} className="text-xs font-bold text-lime-300 flex items-center gap-1">
                        {copiedId === 'claude' ? <Check size={12} /> : <Copy size={12} />} Copiar
                      </button>
                    </div>
                    <pre className="text-[11px] font-mono text-slate-300 bg-black/50 rounded-lg p-2.5 overflow-x-auto">{claudeCmd}</pre>
                  </div>
                )}

                {mcpClientTab === 'antigravity' && (
                  <div className="rounded-xl border border-slate-800 bg-slate-950 p-3 space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-bold text-slate-200">mcp_config.json (Antigravity)</span>
                      <button type="button" onClick={() => copySnippet('agy', antigravityJson)} className="text-xs font-bold text-lime-300 flex items-center gap-1">
                        {copiedId === 'agy' ? <Check size={12} /> : <Copy size={12} />} Copiar
                      </button>
                    </div>
                    <pre className="text-[11px] font-mono text-slate-300 bg-black/50 rounded-lg p-2.5 overflow-x-auto">{antigravityJson}</pre>
                  </div>
                )}

                {mcpClientTab === 'codex' && (
                  <div className="rounded-xl border border-slate-800 bg-slate-950 p-3 space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-bold text-slate-200">~/.codex/config.toml (Codex CLI)</span>
                      <button type="button" onClick={() => copySnippet('codex', codexToml)} className="text-xs font-bold text-lime-300 flex items-center gap-1">
                        {copiedId === 'codex' ? <Check size={12} /> : <Copy size={12} />} Copiar
                      </button>
                    </div>
                    <pre className="text-[11px] font-mono text-slate-300 bg-black/50 rounded-lg p-2.5 overflow-x-auto">{codexToml}</pre>
                  </div>
                )}
              </div>

              <p className="text-[11px] text-slate-400 leading-relaxed">
                Tu modelo IA podrá inspeccionar análisis LUFS/True Peak, leer el reporte Pass A/B, ajustar EQ/dinámica en vivo y ejecutar Masterización Inteligente directamente usando tu propia suscripción sin API Keys adicionales.
              </p>
            </div>

            <div className="p-5 border-t border-slate-800 bg-slate-950/60 flex items-center justify-between gap-3">
              {mcpInfo?.configured ? (
                <button
                  type="button"
                  onClick={handleRevokeMcp}
                  className="px-3.5 py-2 rounded-xl text-rose-400 hover:bg-rose-500/10 border border-transparent text-xs font-bold flex items-center gap-1.5"
                >
                  <Trash2 size={14} />
                  <span>Revocar Token</span>
                </button>
              ) : <div />}
              <button
                type="button"
                onClick={onClose}
                className="px-5 py-2 rounded-xl bg-lime-500 hover:bg-lime-400 text-slate-950 text-xs font-bold"
              >
                Listo
              </button>
            </div>
          </>
        ) : (
        <>
        {/* Body Form */}
        <div className="p-5 flex flex-col gap-4 overflow-y-auto max-h-[60vh]">

          {/* Provider Selection */}
          <div>
            <label className="text-xs font-bold text-slate-300 uppercase tracking-wider block mb-2">
              Proveedor de IA
            </label>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {(['gemini', 'openai', 'groq', 'anthropic'] as AIProvider[]).map((p) => (
                <button
                  key={p}
                  type="button"
                  onClick={() => handleProviderChange(p)}
                  className={`p-2.5 rounded-xl border text-xs font-bold capitalize flex flex-col items-center justify-center gap-1.5 transition-all cursor-pointer ${
                    provider === p
                      ? 'bg-lime-500/20 border-lime-400 text-lime-200 shadow-md shadow-lime-950/50'
                      : 'bg-slate-950/60 border-slate-800 text-slate-400 hover:border-slate-700 hover:text-white'
                  }`}
                >
                  <Cpu size={15} />
                  <span>{p === 'gemini' ? 'Google Gemini' : p}</span>
                </button>
              ))}
            </div>
          </div>

          {/* Model Name */}
          <div>
            <label className="text-xs font-bold text-slate-300 uppercase tracking-wider block mb-1.5">
              Modelo
            </label>
            <input
              type="text"
              value={model}
              onChange={(e) => setModel(e.target.value)}
              placeholder="e.g. gemini-2.5-flash, gpt-4o-mini"
              className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-white placeholder-slate-600 focus:outline-none focus:border-lime-500 font-mono transition-colors"
            />
          </div>

          {/* API Key Input */}
          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label className="text-xs font-bold text-slate-300 uppercase tracking-wider">
                {vaultStatus?.configured ? 'Nueva API Key (opcional)' : 'API Key'}
              </label>
              {vaultStatus?.maskedKey && (
                <span className="text-[10px] text-emerald-400 font-mono">
                  Actual: {vaultStatus.maskedKey}
                </span>
              )}
            </div>

            <div className="relative">
              <input
                type={showKey ? 'text' : 'password'}
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder={vaultStatus?.configured ? 'Dejar en blanco para mantener la clave actual' : 'Pega tu clave (AIzaSy... o sk-...) aquí'}
                className="w-full bg-slate-950 border border-slate-800 rounded-xl pl-3.5 pr-10 py-2.5 text-xs text-white placeholder-slate-600 focus:outline-none focus:border-lime-500 font-mono transition-colors"
              />
              <button
                type="button"
                onClick={() => setShowKey(!showKey)}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-300"
              >
                {showKey ? <EyeOff size={15} /> : <Eye size={15} />}
              </button>
            </div>
            <p className="text-[10px] text-slate-500 mt-1.5 leading-relaxed">
              🔒 Tu clave se cifra con <strong>AES-256-GCM</strong> en el VPS usando un salt derivado de tu cuenta de Google. Las peticiones de masterización se procesan en el backend por proxy seguro.
            </p>
          </div>

          {/* Test Status Feedback */}
          {testResult && (
            <div className={`p-3 rounded-xl border flex items-start gap-2.5 text-xs animate-in fade-in ${
              testResult.success
                ? 'bg-emerald-950/40 border-emerald-500/30 text-emerald-300'
                : 'bg-rose-950/40 border-rose-500/30 text-rose-300'
            }`}>
              {testResult.success ? <CheckCircle2 size={16} className="shrink-0 mt-0.5" /> : <AlertCircle size={16} className="shrink-0 mt-0.5" />}
              <span className="leading-snug">{testResult.message}</span>
            </div>
          )}

        </div>

        {/* Footer Actions */}
        <div className="p-5 border-t border-slate-800 bg-slate-950/60 flex flex-wrap items-center justify-between gap-3">
          {vaultStatus?.configured ? (
            <button
              type="button"
              onClick={handleRemove}
              className="px-3.5 py-2 rounded-xl text-rose-400 hover:bg-rose-500/10 hover:border-rose-500/30 border border-transparent text-xs font-bold flex items-center gap-1.5 transition-all cursor-pointer"
            >
              <Trash2 size={14} />
              <span>Eliminar Clave</span>
            </button>
          ) : <div />}

          <div className="flex items-center gap-2.5 ml-auto">
            <button
              type="button"
              onClick={handleTest}
              disabled={testing}
              className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 text-xs font-bold flex items-center gap-1.5 transition-all cursor-pointer disabled:opacity-50"
            >
              {testing ? <RefreshCw size={13} className="animate-spin" /> : <Sparkles size={13} />}
              <span>{testing ? 'Verificando...' : 'Probar Conexión'}</span>
            </button>

            <button
              type="button"
              onClick={handleSave}
              disabled={saving}
              className="px-5 py-2 rounded-xl bg-gradient-to-r from-lime-500 to-lime-400 hover:from-lime-400 hover:to-lime-300 text-black text-xs font-extrabold flex items-center gap-1.5 shadow-lg shadow-lime-500/20 transition-all cursor-pointer active:scale-95 disabled:opacity-50"
            >
              <ShieldCheck size={14} />
              <span>{saving ? 'Cifrando...' : 'Guardar y Cifrar'}</span>
            </button>
          </div>
        </div>
        </>
        )}

      </div>
    </div>
  );
};
