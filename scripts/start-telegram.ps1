param([ValidateSet('preview','send','watch','poll','republish','auto','auto-preview','fix-photos','urgent','control')][string]$Mode = 'preview')
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path $PSScriptRoot -Parent)
$bunPath = Join-Path $env:USERPROFILE '.bun\bin\bun.exe'
if (-not (Test-Path $bunPath)) { $bunPath = (Get-Command bun -ErrorAction Stop).Source }
try {
    if ($Mode -in @('send','watch','republish','auto','fix-photos','urgent','control')) {
        $secureToken = Read-Host 'Введите токен @blrnewsdigestbot (ввод скрыт)' -AsSecureString
        $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureToken)
        try { $env:TELEGRAM_BOT_TOKEN = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) }
        finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr); $secureToken.Dispose() }
    }
    if ($Mode -eq 'control') { & $bunPath run scripts/telegram-control.ts } else { & $bunPath run scripts/telegram.ts $Mode }
} finally {
    Remove-Item Env:TELEGRAM_BOT_TOKEN -ErrorAction SilentlyContinue
}

