param(
    [Parameter(Mandatory = $true)]
    [string]$BridgeSecret,

    [string]$InstallDir = "C:\ctic-ad-bridge",
    [string]$LdapUrl = "ldaps://192.168.1.252:636",
    [string]$Domain = "iftm.edu.br",
    [string]$BaseDn = "DC=iftm,DC=edu,DC=br",
    [string]$TiGroups = "CTIC,DTIC,Domain Admins",
    [int]$Port = 3080,
    [string]$CloudflareToken = ""
)

$ErrorActionPreference = "Stop"

Write-Host "=== Instalando CTIC AD Auth Bridge em $InstallDir ===" -ForegroundColor Cyan

# 1. Validar Node.js
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
    throw "Node.js nao encontrado no PATH. Instale Node.js 20+ LTS (https://nodejs.org) e rode novamente."
}
$nodePath = $nodeCmd.Source
Write-Host "Node encontrado: $nodePath"

# 2. Criar pasta e copiar server.js se existir ao lado do script
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
$localServerJs = Join-Path $PSScriptRoot "dist\server.js"
$sameDirServerJs = Join-Path $PSScriptRoot "server.js"
$targetServerJs = Join-Path $InstallDir "server.js"

if (Test-Path $localServerJs) {
    Copy-Item -Force $localServerJs $targetServerJs
} elseif (Test-Path $sameDirServerJs) {
    Copy-Item -Force $sameDirServerJs $targetServerJs
} elseif (-not (Test-Path $targetServerJs)) {
    throw "Copie server.js para $targetServerJs (ou ao lado deste script) antes de executar."
}

# 3. Criar launcher .cmd com variaveis de ambiente
$launcherPath = Join-Path $InstallDir "start-bridge.cmd"
$launcherContent = @"
@echo off
set AD_LDAP_URL=$LdapUrl
set AD_DOMAIN=$Domain
set AD_BASE_DN=$BaseDn
set AD_TI_GROUPS=$TiGroups
set AD_BRIDGE_PORT=$Port
set AD_BRIDGE_SECRET=$BridgeSecret
"$nodePath" "$targetServerJs" >> "$InstallDir\bridge.log" 2>&1
"@
Set-Content -Path $launcherPath -Value $launcherContent -Encoding ASCII

# Restringir permissao do arquivo .cmd para SYSTEM (*S-1-5-18) e Administradores (*S-1-5-32-544) — independe do idioma do Windows
icacls $launcherPath /inheritance:r /grant:r "*S-1-5-18:(F)" "*S-1-5-32-544:(F)" | Out-Null

# 4. Registrar Tarefa Agendada (roda 24/7 como SYSTEM ao iniciar o servidor)
$taskName = "CticAdAuthBridge"
if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
}

$action = New-ScheduledTaskAction -Execute "cmd.exe" -Argument "/c `"$launcherPath`"" -WorkingDirectory $InstallDir
$trigger = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit (New-TimeSpan -Days 0)

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings | Out-Null
Start-ScheduledTask -TaskName $taskName
Start-Sleep -Seconds 2

# 5. Validar /health local
try {
    $health = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 5
    Write-Host "Bridge ativo: $($health | ConvertTo-Json -Compress)" -ForegroundColor Green
} catch {
    Write-Warning "Bridge iniciado, mas /health ainda nao respondeu. Verifique $InstallDir\bridge.log"
}

# 6. Cloudflare Tunnel (opcional se passou -CloudflareToken)
if ($CloudflareToken) {
    $cf = Get-Command cloudflared -ErrorAction SilentlyContinue
    if (-not $cf) {
        Write-Warning "cloudflared nao encontrado. Instale com: winget install --id Cloudflare.cloudflared"
    } else {
        & $cf.Source service install $CloudflareToken
        Write-Host "Servico cloudflared instalado e iniciado!" -ForegroundColor Green
    }
} else {
    Write-Host ""
    Write-Host "Proximo passo (expor via HTTPS sem abrir porta no firewall):" -ForegroundColor Yellow
    Write-Host "  Teste rapido (SEM conta Cloudflare): cloudflared tunnel --url http://127.0.0.1:$Port"
    Write-Host "  Producao 24/7 (URL fixa, conta gratis): rode novamente passando -CloudflareToken <TOKEN>"
}
