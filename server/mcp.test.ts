import { describe, expect, it, beforeEach } from 'vitest';
import { handleMcpRpcRequest, sanitizeChainPatch } from './mcpServer';
import { buildInstallPowerShellScript, buildInstallShellScript, isValidMcpTokenFormat } from './mcpInstallers';
import { storage } from './storage';

describe('MCP server and 1-click installers', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_MASTER_KEY = 'test_master_encryption_key_over_32_characters_long';
  });

  it('issues, resolves, and revokes personal MCP tokens with Pro gating', () => {
    const proUser = storage.upsertUser({
      id: 'google_mcp_pro',
      email: 'pro@auramaster.ai',
      name: 'Pro User',
      role: 'user',
      plan: 'pro_monthly',
      subscriptionStatus: 'active',
      subscriptionExpiresAt: Date.now() + 86_400_000,
      createdAt: Date.now(),
      lastLogin: Date.now()
    });

    const freeUser = storage.upsertUser({
      id: 'google_mcp_free',
      email: 'free@auramaster.ai',
      name: 'Free User',
      role: 'user',
      plan: 'free',
      createdAt: Date.now(),
      lastLogin: Date.now()
    });

    expect(storage.isAgentAuthorized(proUser.id)).toBe(true);
    expect(storage.isAgentAuthorized(freeUser.id)).toBe(false);

    const issued = storage.issueMcpToken(proUser.id);
    expect(isValidMcpTokenFormat(issued.token)).toBe(true);
    expect(storage.findUserByMcpToken(issued.token)?.id).toBe(proUser.id);

    expect(storage.revokeMcpToken(proUser.id)).toBe(true);
    expect(storage.findUserByMcpToken(issued.token)).toBeNull();
  });

  it('handles MCP initialize, tools/list, and am_auth_status', async () => {
    const user = storage.upsertUser({
      id: 'google_mcp_rpc',
      email: 'rpc@auramaster.ai',
      name: 'RPC User',
      role: 'owner',
      createdAt: Date.now(),
      lastLogin: Date.now()
    });

    const initRes = await handleMcpRpcRequest(user, { jsonrpc: '2.0', id: 1, method: 'initialize' });
    expect(initRes.status).toBe(200);
    expect(initRes.body.result.serverInfo.name).toBe('auramaster-mcp');

    const listRes = await handleMcpRpcRequest(user, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    expect(listRes.body.result.tools.map((t: any) => t.name)).toContain('am_run_mastering');

    const statusRes = await handleMcpRpcRequest(user, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'am_auth_status', arguments: {} }
    });
    const parsed = JSON.parse(statusRes.body.result.content[0].text);
    expect(parsed.authenticated).toBe(true);
    expect(parsed.authorizedForMcp).toBe(true);
  });

  it('clamps out-of-range DSP parameters from MCP tool calls', () => {
    const clamped = sanitizeChainPatch({
      gain: 99,
      stereoWidth: -5,
      eq: { low: { frequency: 5, gain: 40, q: 50 } },
      limiter: { threshold: 2.0, breathe: 250 }
    });

    expect(clamped.gain).toBe(4.0);
    expect(clamped.stereoWidth).toBe(0.0);
    expect(clamped.eq.low.frequency).toBe(20);
    expect(clamped.eq.low.gain).toBe(12);
    expect(clamped.eq.low.q).toBe(10);
    expect(clamped.limiter.threshold).toBe(-0.3);
    expect(clamped.limiter.breathe).toBe(100);
  });

  it('generates valid 1-click installer scripts for Unix and Windows', () => {
    const token = 'am_mcp_0123456789abcdef0123456789abcdef';
    const sh = buildInstallShellScript('https://auramaster.melodia.top', token);
    const ps1 = buildInstallPowerShellScript('https://auramaster.melodia.top', token);

    expect(sh).toContain('https://auramaster.melodia.top/mcp');
    expect(sh).toContain(token);
    expect(sh).toContain('mcp_config.json');
    expect(sh).toContain('config.toml');

    expect(ps1).toContain('https://auramaster.melodia.top/mcp');
    expect(ps1).toContain(token);
    expect(ps1).toContain('mcp_config.json');
    expect(ps1).toContain('config.toml');
  });
});
