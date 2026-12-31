param([string]$BaseDir = (Split-Path -Parent $PSScriptRoot), [int]$CheckIntervalSec = 10, [int]$StaleLogSec = 600)
$logDir = Join-Path $BaseDir "logs"; New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$wdLog = Join-Path $logDir "watchdog.log"; $brokerScript = Join-Path $BaseDir "broker\server.mjs"; $brokerLog = Join-Path $logDir "broker.log"
function Log($m) { Add-Content -Path $wdLog -Value "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') [WATCHDOG] $m" -Encoding UTF8 }
Log "Starting self-healing watchdog pid=$PID"; $proc = $null
while ($true) {
  try {
    $start = ($null -eq $proc -or $proc.HasExited)
    if ($start -and $null -ne $proc) { Log "Broker exited code=$($proc.ExitCode); restarting..." }
    if (-not $start -and (Test-Path $brokerLog) -and ((Get-Date) - (Get-Item $brokerLog).LastWriteTime).TotalSeconds -gt $StaleLogSec) {
      $ok = $false; try { $ok = (Invoke-RestMethod -Uri "http://127.0.0.1:18866/api/state?roomId=main-group" -TimeoutSec 3).ok -eq $true } catch {}
      if (-not $ok) { Log "Health check failed; killing pid=$($proc.Id)"; Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue; $start = $true }
    }
    if ($start) {
      $nodeExe = if (Test-Path "C:\Program Files\nodejs\node.exe") { "C:\Program Files\nodejs\node.exe" } else { "node.exe" }
      $env:NODE_USE_ENV_PROXY = "1"
      $p = Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $_.LocalPort -in @(10808,7890,7897) } | Select-Object -ExpandProperty LocalPort -First 1
      if ($p) { $env:HTTPS_PROXY = $env:HTTP_PROXY = "http://127.0.0.1:$p" }
      $errLog = Join-Path $logDir "broker_stderr.log"
      $proc = Start-Process -FilePath $nodeExe -ArgumentList "`"$brokerScript`"" -WorkingDirectory $BaseDir -RedirectStandardError $errLog -WindowStyle Hidden -PassThru
      Log "Broker launched pid=$($proc.Id) node=$nodeExe"
    }
  } catch { Log "Watchdog error: $($_.Exception.Message)" }
  Start-Sleep -Seconds $CheckIntervalSec
}
