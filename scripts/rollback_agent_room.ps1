[CmdletBinding()]
param(
  [Parameter(Mandatory=$true)][string]$BackupDir,
  [switch]$DryRun,
  [int]$HealthTimeoutSec = 60,
  [string]$Port = '18866',
  [string]$OldRoot = (Join-Path $env:USERPROFILE 'AgentBroker'),
  [string]$OldPlugin = (Join-Path $env:USERPROFILE '.dsh\plugins\dsh-agent-room'),
  [string]$BackupBase = (Join-Path (Split-Path -Parent $PSScriptRoot) 'backups')
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$script:Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
if (-not ('AgentOne.CommandLineParser' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
namespace AgentOne {
  public static class CommandLineParser {
    [DllImport("shell32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CommandLineToArgvW(string commandLine, out int argumentCount);
    [DllImport("kernel32.dll")]
    private static extern IntPtr LocalFree(IntPtr memory);
    public static string[] Split(string commandLine) {
      int count;
      IntPtr arguments = CommandLineToArgvW(commandLine, out count);
      if (arguments == IntPtr.Zero) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
      try {
        string[] result = new string[count];
        for (int i = 0; i < count; i++) result[i] = Marshal.PtrToStringUni(Marshal.ReadIntPtr(arguments, i * IntPtr.Size));
        return result;
      } finally { LocalFree(arguments); }
    }
  }
}
'@
}

$newRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..')).TrimEnd('\')
$newPlugin = Join-Path $newRoot 'plugins\dsh-agent-room'
$port = [int]$Port
$oldRoot = $OldRoot
$oldPlugin = $OldPlugin
$backupBase = $BackupBase

function Write-Step([string]$Message) { Write-Host "[rollback] $Message" }
function Get-NormalPath([string]$Value) { return [IO.Path]::GetFullPath($Value).TrimEnd('\').ToLowerInvariant() }
function Get-FileHashValue([string]$Path) { return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash }
function Get-JunctionInfo([string]$Path) {
  $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
  $isReparse = [bool]($item.Attributes -band [IO.FileAttributes]::ReparsePoint)
  $targetValue = $null
  if ($isReparse -and ($item.PSObject.Properties.Name -contains 'Target')) {
    $targetItems = @($item.Target)
    if ($targetItems.Count -gt 0) { $targetValue = [string]$targetItems[0] }
  }
  return [pscustomobject]@{ IsReparse = $isReparse; Target = $targetValue; LinkType = [string]$item.LinkType }
}
function Get-ListenerPids {
  $connections = @(Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue)
  return @($connections | ForEach-Object { [int]$_.OwningProcess } | Sort-Object -Unique)
}
function Find-RootProcesses($Processes, [string]$RootPath, [string]$ScriptName) {
  # Match parsed executable arguments, not incidental path text in -Command / -e wrappers.
  $relativeScript = if ($ScriptName -ieq 'daemon_watchdog.ps1') { Join-Path 'scripts' $ScriptName } else { $ScriptName }
  $expectedScript = Get-NormalPath (Join-Path $RootPath $relativeScript)
  $processList = @($Processes)
  $byPid = @{}
  foreach ($entry in $processList) { $byPid[[int]$entry.ProcessId] = $entry }
  $excludedPids = @{}
  $ancestorPid = [int]$PID
  while ($ancestorPid -gt 0 -and -not $excludedPids.ContainsKey($ancestorPid)) {
    $excludedPids[$ancestorPid] = $true
    if (-not $byPid.ContainsKey($ancestorPid)) { break }
    $parentPid = 0
    [void][int]::TryParse([string]$byPid[$ancestorPid].ParentProcessId, [ref]$parentPid)
    if ($parentPid -le 0 -or $parentPid -eq $ancestorPid) { break }
    $ancestorPid = $parentPid
  }
  $matched = @()
  foreach ($itemProcess in $processList) {
    $itemPid = [int]$itemProcess.ProcessId
    if ($itemPid -le 0 -or $excludedPids.ContainsKey($itemPid)) { continue }
    $imageName = ([IO.Path]::GetFileName([string]$itemProcess.Name)).ToLowerInvariant()
    $commandValue = [string]$itemProcess.CommandLine
    if ([string]::IsNullOrWhiteSpace($commandValue)) { continue }
    try { $tokens = @([AgentOne.CommandLineParser]::Split($commandValue)) } catch { continue }
    if ($tokens.Count -lt 2) { continue }
    $isMatch = $false
    if ($ScriptName -ieq 'daemon_watchdog.ps1') {
      if ($imageName -notin @('powershell.exe','powershell','pwsh.exe','pwsh')) { continue }
      $modeIndex = -1
      $modeSwitches = @('-file','-command','-commandwithargs','-encodedcommand','-c','-e','-ec','-enc')
      for ($tokenIndex = 1; $tokenIndex -lt $tokens.Count; $tokenIndex++) {
        if ($modeSwitches -contains $tokens[$tokenIndex].ToLowerInvariant()) { $modeIndex = $tokenIndex; break }
      }
      if ($modeIndex -lt 1 -or $tokens[$modeIndex].ToLowerInvariant() -ne '-file') { continue }
      if ($modeIndex + 1 -ge $tokens.Count) { continue }
      $candidateScript = $tokens[$modeIndex + 1]
      try {
        if ([IO.Path]::IsPathRooted($candidateScript) -and (Get-NormalPath $candidateScript) -eq $expectedScript) { $isMatch = $true }
      } catch { continue }
    } elseif ($ScriptName -ieq 'broker\server.mjs') {
      if ($imageName -notin @('node.exe','node')) { continue }
      $candidateScript = $tokens[1]
      if ($candidateScript.StartsWith('-')) { continue }
      try {
        if ([IO.Path]::IsPathRooted($candidateScript) -and (Get-NormalPath $candidateScript) -eq $expectedScript) { $isMatch = $true }
      } catch { continue }
    }
    if ($isMatch) { $matched += $itemProcess }
  }
  return $matched
}
function Get-BrokerHealth {
  try {
    $stateValue = Invoke-RestMethod -Uri ('http://127.0.0.1:' + $port + '/api/state?roomId=main-group') -Method Get -TimeoutSec 5 -ErrorAction Stop
    if ($null -eq $stateValue -or -not $stateValue.ok) { return $null }
    return [pscustomobject]@{ Ok = [bool]$stateValue.ok; Pid = [int]$stateValue.pid; MessageCount = @($stateValue.messages).Count }
  } catch { return $null }
}
function Wait-BrokerHealth([int]$MinimumMessages, [int]$TimeoutSeconds) {
  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  do {
    $probe = Get-BrokerHealth
    if ($null -ne $probe -and $probe.Ok -and $probe.MessageCount -ge $MinimumMessages) { return $probe }
    Start-Sleep -Milliseconds 500
  } while ((Get-Date) -lt $deadline)
  throw ('Broker health timeout after ' + $TimeoutSeconds + 's; required messages=' + $MinimumMessages)
}
function Wait-ProcessGone([int[]]$Ids, [int]$TimeoutSeconds) {
  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  do {
    $alive = @($Ids | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue })
    if ($alive.Count -eq 0) { return }
    Start-Sleep -Milliseconds 250
  } while ((Get-Date) -lt $deadline)
  throw ('Processes still alive: ' + ($alive -join ', '))
}
function Get-UniqueSiblingLeaf([string]$ParentDir, [string]$Prefix) {
  $leaf = $Prefix + [DateTime]::Now.ToString('yyyyMMdd-HHmmss')
  $candidate = Join-Path $ParentDir $leaf
  $suffix = 1
  while (Test-Path -LiteralPath $candidate) {
    $leaf = $Prefix + [DateTime]::Now.ToString('yyyyMMdd-HHmmss') + '-' + $suffix
    $candidate = Join-Path $ParentDir $leaf
    $suffix++
  }
  return $leaf
}

$backupDirFull = $null
try {
  $backupDirFull = [IO.Path]::GetFullPath($BackupDir).TrimEnd('\')
  if (-not $backupDirFull.StartsWith((Get-NormalPath $backupBase) + '\', [StringComparison]::OrdinalIgnoreCase)) { throw ('BackupDir must be inside ' + $backupBase + '.') }
  $statePath = Join-Path $backupDirFull 'state.json'
  if (-not (Test-Path -LiteralPath $statePath -PathType Leaf)) { throw ('State file missing: ' + $statePath) }
  $saved = [IO.File]::ReadAllText($statePath, $script:Utf8NoBom) | ConvertFrom-Json
  if ([int]$saved.version -ne 1) { throw 'Unsupported backup state version.' }
  if ((Get-NormalPath ([string]$saved.projectRoot)) -ne (Get-NormalPath $newRoot)) { throw 'Backup state project root does not match this script.' }
  if ((Get-NormalPath ([string]$saved.oldRoot)) -ne (Get-NormalPath $oldRoot)) { throw 'Backup state old root does not match this script.' }
  if ([string]::IsNullOrWhiteSpace([string]$saved.junction.path)) { throw 'Backup state is missing junction path.' }
  $junctionPath = [string]$saved.junction.path
  $junctionParent = Split-Path -Parent $junctionPath
  $junctionLeaf = Split-Path -Leaf $junctionPath
  $junctionBackupPath = [string]$saved.junction.backupPath
  if ((Get-NormalPath (Split-Path -Parent $junctionBackupPath)) -ne (Get-NormalPath $junctionParent)) { throw 'Junction backup is not a sibling of the active junction.' }
  if (-not ([IO.Path]::GetFileName($junctionBackupPath)).StartsWith('.dsh-agent-room.cutover-backup-', [StringComparison]::OrdinalIgnoreCase)) { throw 'Unexpected junction backup name.' }
  $recordedConfigs = @($saved.configs)
  if ($recordedConfigs.Count -ne 5) { throw ('Expected five recorded external configs, found ' + $recordedConfigs.Count) }
  $checkedConfigs = @()
  foreach ($entry in $recordedConfigs) {
    if (-not (Test-Path -LiteralPath ([string]$entry.backup) -PathType Leaf)) { throw ('Missing config backup: ' + $entry.id) }
    $hashValue = Get-FileHashValue ([string]$entry.backup)
    if ($hashValue -ne [string]$entry.sha256) { throw ('Backup hash mismatch: ' + $entry.id) }
    $checkedConfigs += [pscustomobject]@{ id=[string]$entry.id; path=[string]$entry.path; backup=[string]$entry.backup; sha256=$hashValue }
  }
  $minimumMessages = [int]$saved.preStop.messageCount
  if ($minimumMessages -le 0) { throw 'Backup state has an invalid pre-stop message count.' }

  $junctionPlan = ''
  $currentJunction = $null
  if (Test-Path -LiteralPath $junctionPath) { $currentJunction = Get-JunctionInfo $junctionPath }
  $backupJunction = $null
  if (Test-Path -LiteralPath $junctionBackupPath) { $backupJunction = Get-JunctionInfo $junctionBackupPath }
  if ($null -ne $currentJunction -and $currentJunction.IsReparse -and -not [string]::IsNullOrWhiteSpace($currentJunction.Target) -and (Get-NormalPath $currentJunction.Target) -eq (Get-NormalPath $oldPlugin)) {
    $junctionPlan = 'already-old'
  } elseif ($null -ne $backupJunction -and $backupJunction.IsReparse -and -not [string]::IsNullOrWhiteSpace($backupJunction.Target) -and (Get-NormalPath $backupJunction.Target) -eq (Get-NormalPath $oldPlugin)) {
    if ($null -ne $currentJunction) {
      if (-not $currentJunction.IsReparse -or [string]::IsNullOrWhiteSpace($currentJunction.Target) -or (Get-NormalPath $currentJunction.Target) -ne (Get-NormalPath $newPlugin)) { throw 'Active junction points to an unexpected target.' }
      $junctionPlan = 'stage-new-then-restore-old'
    } else { $junctionPlan = 'restore-staged-old' }
  } else { throw 'Cannot find the old junction or its staged backup.' }

  $allProcesses = @(Get-CimInstance Win32_Process -ErrorAction Stop)
  $newWatchdogs = @(Find-RootProcesses $allProcesses $newRoot 'daemon_watchdog.ps1')
  $newBrokerPids = @()
  foreach ($listenerPid in @(Get-ListenerPids)) {
    $listenerProcess = @($allProcesses | Where-Object { [int]$_.ProcessId -eq $listenerPid })
    if (@(Find-RootProcesses $listenerProcess $newRoot 'broker\server.mjs').Count -eq 1) { $newBrokerPids += [int]$listenerPid }
  }

  if ($DryRun) {
    Write-Step ('DRY RUN ONLY at ' + (Get-Date).ToString('o') + '; no files or processes will change.')
    Write-Step ('Backup state: ' + $backupDirFull)
    Write-Step ('Five config backups verified by SHA-256: ' + (($checkedConfigs | ForEach-Object { $_.id }) -join ', '))
    Write-Step ('Junction rollback plan: ' + $junctionPlan)
    Write-Step ('New watchdog PIDs to stop (if any): ' + $(if ($newWatchdogs.Count -gt 0) { ($newWatchdogs | ForEach-Object { [int]$_.ProcessId }) -join ', ' } else { 'none' }) + '; new broker listener PIDs to stop (if any): ' + $(if ($newBrokerPids.Count -gt 0) { $newBrokerPids -join ', ' } else { 'none' }))
    $currentHealth = Get-BrokerHealth
    if ($null -ne $currentHealth) { Write-Step ('Current Broker health: ok=' + $currentHealth.Ok + ', pid=' + $currentHealth.Pid + ', messages=' + $currentHealth.MessageCount) } else { Write-Step 'Current Broker health: not reachable' }
    Write-Step ('Planned order: stop new watchdog/broker -> restore five configs -> restore original junction -> start old watchdog if needed -> require ok and messages >= ' + $minimumMessages + '.')
    Write-Step 'DRY RUN PASSED. No process was stopped and no config, data, or junction was changed.'
    exit 0
  }

  foreach ($watchdog in @($newWatchdogs | Sort-Object ProcessId)) {
    $watchdogPid = [int]$watchdog.ProcessId
    if (Get-Process -Id $watchdogPid -ErrorAction SilentlyContinue) { Stop-Process -Id $watchdogPid -Force -ErrorAction Stop }
  }
  if ($newWatchdogs.Count -gt 0) { Wait-ProcessGone @($newWatchdogs | ForEach-Object { [int]$_.ProcessId }) 15 }
  $remainingProcesses = @(Get-CimInstance Win32_Process -ErrorAction Stop)
  $remainingWatchdogs = @(Find-RootProcesses $remainingProcesses $newRoot 'daemon_watchdog.ps1')
  if ($remainingWatchdogs.Count -gt 0) { throw 'New watchdog remains running after stop.' }
  Write-Step ('New watchdog stopped; matched count=' + $newWatchdogs.Count + '.')

  $listenerPidsNow = @(Get-ListenerPids)
  $newBrokerNow = @()
  foreach ($listenerPid in $listenerPidsNow) {
    $listenerProcess = @($remainingProcesses | Where-Object { [int]$_.ProcessId -eq $listenerPid })
    if (@(Find-RootProcesses $listenerProcess $newRoot 'broker\server.mjs').Count -eq 1) { $newBrokerNow += [int]$listenerPid }
  }
  foreach ($brokerPid in $newBrokerNow) { Stop-Process -Id $brokerPid -Force -ErrorAction Stop }
  if ($newBrokerNow.Count -gt 0) { Wait-ProcessGone $newBrokerNow 15 }
  Write-Step ('New broker stopped; matched count=' + $newBrokerNow.Count + '.')

  $rollbackStamp = [DateTime]::Now.ToString('yyyyMMdd-HHmmss')
  $preRestoreDir = Join-Path $backupDirFull ('rollback-pre-restore-' + $rollbackStamp)
  New-Item -ItemType Directory -Path $preRestoreDir -ErrorAction Stop | Out-Null
  foreach ($cfg in $checkedConfigs) {
    if (Test-Path -LiteralPath $cfg.path -PathType Leaf) {
      Copy-Item -LiteralPath $cfg.path -Destination (Join-Path $preRestoreDir ($cfg.id + '-' + [IO.Path]::GetFileName($cfg.path))) -Force -ErrorAction Stop
    }
    Copy-Item -LiteralPath $cfg.backup -Destination $cfg.path -Force -ErrorAction Stop
    if ((Get-FileHashValue $cfg.path) -ne $cfg.sha256) { throw ('Restored config hash mismatch: ' + $cfg.id) }
    Write-Step ('Restored external config: ' + $cfg.id)
  }

  if ($junctionPlan -eq 'stage-new-then-restore-old') {
    $stageLeaf = Get-UniqueSiblingLeaf $junctionParent '.dsh-agent-room.rollback-new-'
    Rename-Item -LiteralPath $junctionPath -NewName $stageLeaf -ErrorAction Stop
    Write-Step ('New junction staged at: ' + (Join-Path $junctionParent $stageLeaf))
  }
  if ($junctionPlan -eq 'stage-new-then-restore-old' -or $junctionPlan -eq 'restore-staged-old') {
    Rename-Item -LiteralPath $junctionBackupPath -NewName $junctionLeaf -ErrorAction Stop
  }
  if ($junctionPlan -ne 'already-old') {
    $restoredJunction = Get-JunctionInfo $junctionPath
    if (-not $restoredJunction.IsReparse -or [string]::IsNullOrWhiteSpace($restoredJunction.Target) -or (Get-NormalPath $restoredJunction.Target) -ne (Get-NormalPath $oldPlugin)) { throw 'Restored junction verification failed.' }
  }
  Write-Step ('Junction now points to original plugin (' + $junctionPlan + ').')

  $oldWatchers = @(Find-RootProcesses @(Get-CimInstance Win32_Process -ErrorAction Stop) $oldRoot 'daemon_watchdog.ps1')
  if ($oldWatchers.Count -eq 0) {
    $oldWatchdog = Join-Path $oldRoot 'scripts\daemon_watchdog.ps1'
    if (-not (Test-Path -LiteralPath $oldWatchdog -PathType Leaf)) { throw ('Original watchdog missing: ' + $oldWatchdog) }
    $powershellPath = Join-Path $PSHOME 'powershell.exe'
    $launcher = Start-Process -FilePath $powershellPath -ArgumentList @('-NoProfile','-WindowStyle','Hidden','-ExecutionPolicy','Bypass','-File',('"' + $oldWatchdog + '"')) -WorkingDirectory $oldRoot -WindowStyle Hidden -PassThru -ErrorAction Stop
    Write-Step ('Old watchdog launcher started, PID ' + $launcher.Id + '.')
  } else {
    Write-Step ('Old watchdog already running; PID(s): ' + (($oldWatchers | ForEach-Object { [int]$_.ProcessId }) -join ', '))
  }
  $rollbackHealth = Wait-BrokerHealth $minimumMessages $HealthTimeoutSec
  Write-Step ('ROLLBACK PASSED: ok=' + $rollbackHealth.Ok + ', pid=' + $rollbackHealth.Pid + ', messages=' + $rollbackHealth.MessageCount + ' (required >= ' + $minimumMessages + ').')
  Write-Step ('Pre-restore config copies retained under: ' + $preRestoreDir)
  exit 0
} catch {
  Write-Host ('[rollback] FAILED: ' + $_.Exception.Message)
  if ($null -ne $backupDirFull) { Write-Host ('[rollback] Inspect state and paths under: ' + $backupDirFull) }
  exit 1
}
