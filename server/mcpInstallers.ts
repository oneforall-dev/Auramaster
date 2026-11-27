const TOKEN_PATTERN = /^am_mcp_[a-f0-9]{32}$/;

export function isValidMcpTokenFormat(token: string): boolean {
  return TOKEN_PATTERN.test(String(token || '').trim());
}

export function buildInstallShellScript(origin: string, token: string): string {
  const mcpUrl = `${origin.replace(/\/$/, '')}/mcp`;
  return `#!/usr/bin/env bash
set -euo pipefail

AURAMASTER_URL="${mcpUrl}"
AURAMASTER_TOKEN="${token}"

echo "=== AuraMaster MCP 1-Click Setup ==="

# 1. Claude Code CLI if installed
if command -v claude >/dev/null 2>&1; then
  claude mcp add --transport http --scope user auramaster "$AURAMASTER_URL" --header "Authorization: Bearer $AURAMASTER_TOKEN" >/dev/null 2>&1 || true
  echo "[OK] Claude Code configurado"
fi

# 2. Update JSON MCP configs (Antigravity, Cursor, Claude Desktop) using python3 or node
update_json_config() {
  local file="$1"
  local use_server_url="$2"
  mkdir -p "$(dirname "$file")"
  if [ -f "$file" ]; then
    cp "$file" "$file.bak.$(date +%s)" 2>/dev/null || true
  fi
  if command -v node >/dev/null 2>&1; then
    node -e '
      const fs = require("fs");
      const [file, url, token, useServerUrl] = process.argv.slice(1);
      let data = {};
      try { data = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
      data.mcpServers = data.mcpServers || {};
      const entry = useServerUrl === "1"
        ? { serverUrl: url, headers: { Authorization: "Bearer " + token } }
        : { url: url, headers: { Authorization: "Bearer " + token } };
      data.mcpServers.auramaster = entry;
      fs.writeFileSync(file, JSON.stringify(data, null, 2));
    ' "$file" "$AURAMASTER_URL" "$AURAMASTER_TOKEN" "$use_server_url"
    echo "[OK] Actualizado $file"
  elif command -v python3 >/dev/null 2>&1; then
    python3 - "$file" "$AURAMASTER_URL" "$AURAMASTER_TOKEN" "$use_server_url" <<'PYEOF'
import json, sys, pathlib
file_path, url, token, use_server_url = sys.argv[1:5]
p = pathlib.Path(file_path)
try:
    data = json.loads(p.read_text(encoding="utf-8")) if p.exists() else {}
except Exception:
    data = {}
if not isinstance(data, dict):
    data = {}
servers = data.setdefault("mcpServers", {})
key = "serverUrl" if use_server_url == "1" else "url"
servers["auramaster"] = {key: url, "headers": {"Authorization": f"Bearer {token}"}}
p.write_text(json.dumps(data, indent=2), encoding="utf-8")
PYEOF
    echo "[OK] Actualizado $file"
  fi
}

update_json_config "$HOME/.gemini/antigravity/mcp_config.json" "1"
update_json_config "$HOME/.cursor/mcp.json" "0"

# 3. Codex CLI (~/.codex/config.toml)
CODEX_CFG="$HOME/.codex/config.toml"
mkdir -p "$(dirname "$CODEX_CFG")"
if [ -f "$CODEX_CFG" ]; then
  cp "$CODEX_CFG" "$CODEX_CFG.bak.$(date +%s)" 2>/dev/null || true
fi
if [ -f "$CODEX_CFG" ] && grep -q "\\[mcp_servers\\.auramaster\\]" "$CODEX_CFG"; then
  echo "[INFO] Codex ya tiene una entrada [mcp_servers.auramaster] en $CODEX_CFG"
else
  cat >> "$CODEX_CFG" <<EOF

[mcp_servers.auramaster]
url = "$AURAMASTER_URL"
http_headers = { Authorization = "Bearer $AURAMASTER_TOKEN" }
EOF
  echo "[OK] Actualizado $CODEX_CFG"
fi

echo ""
echo "Listo. Abre AuraMaster en tu navegador y pidele a tu IA que llame a am_auth_status."
`;
}

export function buildInstallPowerShellScript(origin: string, token: string): string {
  const mcpUrl = `${origin.replace(/\/$/, '')}/mcp`;
  return `$ErrorActionPreference = 'Stop'
$AuraMasterUrl = '${mcpUrl}'
$AuraMasterToken = '${token}'

Write-Host '=== AuraMaster MCP 1-Click Setup (Windows) ===' -ForegroundColor Green

if (Get-Command claude -ErrorAction SilentlyContinue) {
  try {
    & claude mcp add --transport http --scope user auramaster $AuraMasterUrl --header "Authorization: Bearer $AuraMasterToken" | Out-Null
    Write-Host '[OK] Claude Code configurado'
  } catch {}
}

function Update-McpJsonConfig {
  param([string]$FilePath, [bool]$UseServerUrl)
  $dir = Split-Path -Parent $FilePath
  if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
  if (Test-Path $FilePath) {
    Copy-Item $FilePath "$FilePath.bak" -Force -ErrorAction SilentlyContinue
    try { $json = Get-Content $FilePath -Raw | ConvertFrom-Json } catch { $json = [PSCustomObject]@{} }
  } else {
    $json = [PSCustomObject]@{}
  }
  if (-not $json.PSObject.Properties['mcpServers']) {
    $json | Add-Member -MemberType NoteProperty -Name 'mcpServers' -Value ([PSCustomObject]@{})
  }
  $entry = if ($UseServerUrl) {
    [PSCustomObject]@{ serverUrl = $AuraMasterUrl; headers = [PSCustomObject]@{ Authorization = "Bearer $AuraMasterToken" } }
  } else {
    [PSCustomObject]@{ url = $AuraMasterUrl; headers = [PSCustomObject]@{ Authorization = "Bearer $AuraMasterToken" } }
  }
  $json.mcpServers | Add-Member -MemberType NoteProperty -Name 'auramaster' -Value $entry -Force
  $json | ConvertTo-Json -Depth 10 | Set-Content -Path $FilePath -Encoding UTF8
  Write-Host "[OK] Actualizado $FilePath"
}

Update-McpJsonConfig -FilePath (Join-Path $HOME '.gemini\\antigravity\\mcp_config.json') -UseServerUrl $true
Update-McpJsonConfig -FilePath (Join-Path $HOME '.cursor\\mcp.json') -UseServerUrl $false

$codexCfg = Join-Path $HOME '.codex\\config.toml'
$codexDir = Split-Path -Parent $codexCfg
if (-not (Test-Path $codexDir)) { New-Item -ItemType Directory -Force -Path $codexDir | Out-Null }
$existingToml = if (Test-Path $codexCfg) { Get-Content $codexCfg -Raw } else { '' }
if ($existingToml -notmatch '\\[mcp_servers\\.auramaster\\]') {
  Add-Content -Path $codexCfg -Value ("\`n[mcp_servers.auramaster]\`nurl = \`"$AuraMasterUrl\`"\`nhttp_headers = { Authorization = \`"Bearer $AuraMasterToken\`" }\`n") -Encoding UTF8
  Write-Host "[OK] Actualizado $codexCfg"
} else {
  Write-Host "[INFO] Codex ya tiene [mcp_servers.auramaster] en $codexCfg"
}

Write-Host ''
Write-Host 'Listo. Abre AuraMaster en tu navegador y pidele a tu IA que llame a am_auth_status.' -ForegroundColor Cyan
`;
}
