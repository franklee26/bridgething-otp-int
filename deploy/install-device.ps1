if (-not (Get-Command bun -ErrorAction SilentlyContinue)) {
    Write-Error "Bun is required. Install it with: winget install Oven-sh.Bun"
    exit 1
}

& bun (Join-Path $PSScriptRoot "install-device.ts") @args
exit $LASTEXITCODE
