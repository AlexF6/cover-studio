# Lanza Cover Studio en modo desarrollo en Windows.
# Cierra restos de ejecuciones anteriores (app, vite en 1420) y arranca `cargo tauri dev`.
# Uso: .\scripts\dev.ps1            -> ASIO
#      .\scripts\dev.ps1 -Wasapi    -> WASAPI
param([switch]$Wasapi)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location (Join-Path $root 'src-tauri')

# 1. Cerrar la app anterior (si no, Windows bloquea target\debug\cover-studio.exe)
Get-Process -Name 'cover-studio' -ErrorAction SilentlyContinue | ForEach-Object {
    Write-Host "Cerrando cover-studio (PID $($_.Id))..."
    Stop-Process -Id $_.Id -Force
}

# 2. Liberar el puerto 1420 de vite si quedó ocupado por una sesión anterior
Get-NetTCPConnection -LocalPort 1420 -State Listen -ErrorAction SilentlyContinue | ForEach-Object {
    $p = Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue
    if ($p -and $p.Name -eq 'node') {
        Write-Host "Liberando puerto 1420 (node PID $($p.Id))..."
        Stop-Process -Id $p.Id -Force
    }
}
Start-Sleep -Milliseconds 500

# 3. Driver: ASIO por defecto, WASAPI con -Wasapi
$cmdArgs = @('tauri', 'dev')
if (-not $Wasapi) {
    if (-not $env:CPAL_ASIO_DIR) {
        $sdk = Join-Path $root 'vendor\asio_sdk'
        if (Test-Path $sdk) { $env:CPAL_ASIO_DIR = $sdk }
        else { Write-Warning 'CPAL_ASIO_DIR no está definido; la compilación ASIO puede fallar. Usa -Wasapi si no tienes el SDK.' }
    }
    $cmdArgs += @('--features', 'windows-asio')
}

Write-Host "cargo $($cmdArgs -join ' ')"
& cargo @cmdArgs
