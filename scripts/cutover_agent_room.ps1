[CmdletBinding()]
param(
  [switch]$DryRun,
  [string]$UserHome = $env:USERPROFILE,
  [string]$NodeExe = '',
  [int]$HealthTimeoutSec = 60,
  [string]$Port = '18866',
  [string]$OldRoot = (Join-Path $env:USERPROFILE 'AgentBroker'),
  [string]$OldPlugin = (Join-Path $env:USERPROFILE '.dsh\plugins\dsh-agent-room'),
  [string]$OwnerIdentity = "$env:USERDOMAIN\$env:USERNAME",
  [string]$BackupBase = (Join-Path (Split-Path -Parent $PSScriptRoot) 'backups'),
  [string]$WatchdogName = 'AgentBroker-Watchdog.vbs'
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

$projectDir = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..')).TrimEnd('\')
$newRoot = $projectDir
$newPlugin = Join-Path $projectDir 'plugins\dsh-agent-room'
$port = [int]$Port
$ownerIdentity = $OwnerIdentity
$profileDir = Join-Path $UserHome '.dsh\profiles\desktop'
$junctionPath = Join-Path $profileDir 'node_modules\@local\dsh-agent-room'
$backupBase = $BackupBase
$cutoverHelper = Join-Path $PSScriptRoot 'verify_agent_room_data.mjs'

function Write-Step([string]$Message) { Write-Host "[cutover] $Message" }
function Get-OccurrenceCount([string]$Text, [string]$Needle) {
  if ([string]::IsNullOrEmpty($Needle)) { throw 'Empty search token.' }
  return [regex]::Matches($Text, [regex]::Escape($Needle)).Count
}
function Get-NormalPath([string]$Value) {
  return [IO.Path]::GetFullPath($Value).TrimEnd('\').ToLowerInvariant()
}
function Get-FileHashValue([string]$Path) {
  return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
}
function Invoke-Icacls([string[]]$AclArgs) {
  $aclOutput = & icacls.exe @AclArgs 2>&1
  if ($LASTEXITCODE -ne 0) { throw ('icacls failed: ' + ($aclOutput -join ' ')) }
}
function Set-RestrictedDirectoryAcl([string]$Directory) {
  Invoke-Icacls @($Directory, '/inheritance:r', '/grant:r', ($ownerIdentity + ':(OI)(CI)F'), '/grant:r', 'NT AUTHORITY\SYSTEM:(OI)(CI)F', '/grant:r', 'BUILTIN\Administrators:(OI)(CI)F')
}
function Set-RestrictedFileAcl([string]$Path) {
  Invoke-Icacls @($Path, '/inheritance:r', '/grant:r', ($ownerIdentity + ':(R,W)'))
}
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
    $state = Invoke-RestMethod -Uri ('http://127.0.0.1:' + $port + '/api/state?roomId=main-group') -Method Get -TimeoutSec 5 -ErrorAction Stop
    if ($null -eq $state -or -not $state.ok) { return $null }
    $messageCount = @($state.messages).Count
    return [pscustomobject]@{ Ok = [bool]$state.ok; Pid = [int]$state.pid; MessageCount = $messageCount }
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
function Read-Utf8PreservePreamble([string]$Path) {
  $bytes = [IO.File]::ReadAllBytes($Path)
  $hasPreamble = ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF)
  $offset = 0
  if ($hasPreamble) { $offset = 3 }
  $textValue = $script:Utf8NoBom.GetString($bytes, $offset, $bytes.Length - $offset)
  return [pscustomobject]@{ Text = $textValue; Encoding = (New-Object System.Text.UTF8Encoding($hasPreamble)) }
}
function Write-Utf8Text([string]$Path, [string]$Text, [System.Text.Encoding]$Encoding) {
  [IO.File]::WriteAllText($Path, $Text, $Encoding)
}

$oldEscaped = $oldRoot.Replace('\','\\')
$newEscaped = $newRoot.Replace('\','\\')
$oldForward = $oldPlugin.Replace('\','/')
$newForward = $newPlugin.Replace('\','/')
$configs = @(
  [pscustomobject]@{ Id='startup_watchdog'; Path=(Join-Path $env:APPDATA ('Microsoft\Windows\Start Menu\Programs\Startup\' + $WatchdogName)); Old=$oldRoot; New=$newRoot },
  [pscustomobject]@{ Id='gemini_mcp'; Path=(Join-Path $UserHome '.gemini\config\mcp_config.json'); Old=$oldEscaped; New=$newEscaped },
  [pscustomobject]@{ Id='codex_mcp'; Path=(Join-Path $UserHome '.codex\config.toml'); Old=$oldEscaped; New=$newEscaped },
  [pscustomobject]@{ Id='dsh_cordis_patch'; Path=(Join-Path $profileDir 'cordis.patch.yml'); Old=$oldRoot; New=$newRoot },
  [pscustomobject]@{ Id='dsh_desktop_package'; Path=(Join-Path $profileDir 'package.json'); Old=$oldForward; New=$newForward }
)

try {
  $stamp = [DateTime]::Now.ToString('yyyyMMdd-HHmmss')
  $backupDir = Join-Path $backupBase ('agent-room-cutover-backup-' + $stamp)
  $suffix = 1
  while (Test-Path -LiteralPath $backupDir) {
    $backupDir = Join-Path $backupBase ('agent-room-cutover-backup-' + $stamp + '-' + $suffix)
    $suffix++
  }
  if (-not (Test-Path -LiteralPath $newRoot -PathType Container)) { throw ('New project missing: ' + $newRoot) }
  if (-not (Test-Path -LiteralPath $newPlugin -PathType Container)) { throw ('New plugin missing: ' + $newPlugin) }
  if (-not (Test-Path -LiteralPath $oldRoot -PathType Container)) { throw ('Old project missing: ' + $oldRoot) }
  foreach ($requiredName in @('broker\server.mjs','broker\client.mjs','scripts\daemon_watchdog.ps1','data','secrets','secrets\broker.key','secrets\cloud-secrets.json','secrets\agy-runtime.json')) {
    if (-not (Test-Path -LiteralPath (Join-Path $newRoot $requiredName))) { throw ('New project file/dir missing: ' + $requiredName) }
  }
  if (-not (Test-Path -LiteralPath $cutoverHelper -PathType Leaf)) { throw ('Data verification helper missing: ' + $cutoverHelper) }

  if ([string]::IsNullOrWhiteSpace($NodeExe)) {
    foreach ($nodeCandidate in @('C:\Program Files\nodejs\node.exe', (Join-Path $UserHome '.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'))) {
      if (Test-Path -LiteralPath $nodeCandidate -PathType Leaf) { $NodeExe = $nodeCandidate; break }
    }
  }
  if ([string]::IsNullOrWhiteSpace($NodeExe) -or -not (Test-Path -LiteralPath $NodeExe -PathType Leaf)) { throw 'Node executable not found.' }

  $validatedConfigs = @()
  foreach ($cfg in $configs) {
    if (-not (Test-Path -LiteralPath $cfg.Path -PathType Leaf)) { throw ('External config missing: ' + $cfg.Path) }
    $originalBytes = [IO.File]::ReadAllBytes($cfg.Path)
    $readResult = Read-Utf8PreservePreamble $cfg.Path
    $oldCount = Get-OccurrenceCount $readResult.Text $cfg.Old
    if ($oldCount -ne 1) { throw ('Expected exactly one old path in ' + $cfg.Id + ', found ' + $oldCount) }
    if ((Get-OccurrenceCount $readResult.Text $cfg.New) -ne 0) { throw ('New path already present in ' + $cfg.Id + '; refusing repeated cutover.') }
    $validatedConfigs += [pscustomobject]@{ Id=$cfg.Id; Path=$cfg.Path; Old=$cfg.Old; New=$cfg.New; OriginalHash=(Get-FileHashValue $cfg.Path); OriginalLength=$originalBytes.Length }
  }

  $junctionInfo = Get-JunctionInfo $junctionPath
  if (-not $junctionInfo.IsReparse -or [string]::IsNullOrWhiteSpace($junctionInfo.Target)) { throw ('Expected existing junction at ' + $junctionPath) }
  if ((Get-NormalPath $junctionInfo.Target) -ne (Get-NormalPath $oldPlugin)) { throw ('Unexpected junction target: ' + $junctionInfo.Target) }
  $junctionBackupPath = Join-Path (Split-Path -Parent $junctionPath) ('.dsh-agent-room.cutover-backup-' + $stamp)
  if (Test-Path -LiteralPath $junctionBackupPath) { throw ('Junction staging path already exists: ' + $junctionBackupPath) }

  $beforeHealth = Get-BrokerHealth
  if ($null -eq $beforeHealth -or -not $beforeHealth.Ok) { throw 'Old Broker health check failed before cutover.' }
  $allProcesses = @(Get-CimInstance Win32_Process -ErrorAction Stop)
  $oldWatchdogs = @(Find-RootProcesses $allProcesses $oldRoot 'daemon_watchdog.ps1')
  if ($oldWatchdogs.Count -eq 0) { throw 'No running old watchdog process matched daemon_watchdog.ps1 under the old project root.' }
  $oldBrokerPids = @(Get-ListenerPids)
  if ($oldBrokerPids.Count -eq 0) { throw ('No listener found on port ' + $port) }
  foreach ($brokerPid in $oldBrokerPids) {
    $matchingBroker = @(Find-RootProcesses @($allProcesses | Where-Object { [int]$_.ProcessId -eq $brokerPid }) $oldRoot 'broker\server.mjs')
    if ($matchingBroker.Count -ne 1) { throw ('Listener PID ' + $brokerPid + ' is not the expected old broker server.mjs process.') }
  }

  if ($DryRun) {
    Write-Step ('DRY RUN ONLY at ' + (Get-Date).ToString('o') + '; no files or processes will change.')
    Write-Step ('New root: ' + $newRoot)
    Write-Step ('Backup directory would be: ' + $backupDir)
    Write-Step ('Validated external config occurrences (each exactly one old path): ' + (($validatedConfigs | ForEach-Object { $_.Id }) -join ', '))
    Write-Step ('Junction validated: ' + $junctionPath + ' -> ' + $junctionInfo.Target)
    Write-Step ('Old watchdog PIDs: ' + (($oldWatchdogs | ForEach-Object { [int]$_.ProcessId }) -join ', ') + '; old broker listener PIDs: ' + ($oldBrokerPids -join ', '))
    Write-Step ('Old Broker pre-stop health: ok=' + $beforeHealth.Ok + ', pid=' + $beforeHealth.Pid + ', messages=' + $beforeHealth.MessageCount)
    Write-Step ('Node helper: ' + $cutoverHelper + ' using ' + $NodeExe)
    Write-Step 'Planned order: backup five configs -> stop old watchdog(s) and broker -> replace data with fresh copy -> refresh secrets and reapply ACL -> update five configs -> stage junction and create new link -> launch new watchdog -> verify health and message count.'
    Write-Step 'DRY RUN PASSED. No backup was created; live services/configuration/junction were not changed.'
    exit 0
  }

  New-Item -ItemType Directory -Path $backupDir -ErrorAction Stop | Out-Null
  Set-RestrictedDirectoryAcl $backupDir
  $configBackupDir = Join-Path $backupDir 'configs'
  New-Item -ItemType Directory -Path $configBackupDir -ErrorAction Stop | Out-Null
  $backedConfigs = @()
  foreach ($cfg in $validatedConfigs) {
    $backupFile = Join-Path $configBackupDir ($cfg.Id + '-' + [IO.Path]::GetFileName($cfg.Path))
    Copy-Item -LiteralPath $cfg.Path -Destination $backupFile -Force -ErrorAction Stop
    if ((Get-FileHashValue $backupFile) -ne $cfg.OriginalHash) { throw ('Backup hash mismatch: ' + $cfg.Id) }
    $backedConfigs += [pscustomobject]@{ id=$cfg.Id; path=$cfg.Path; backup=$backupFile; sha256=$cfg.OriginalHash }
  }
  $state = [ordered]@{
    version = 1
    status = 'prepared'
    stamp = $stamp
    createdAt = (Get-Date).ToString('o')
    projectRoot = $newRoot
    oldRoot = $oldRoot
    backupDir = $backupDir
    configBackupDir = $configBackupDir
    userHome = $UserHome
    nodeExe = $NodeExe
    ownerIdentity = $ownerIdentity
    preStop = [ordered]@{ pid=$beforeHealth.Pid; messageCount=$beforeHealth.MessageCount; watchdogPids=@($oldWatchdogs | ForEach-Object { [int]$_.ProcessId }); brokerPids=$oldBrokerPids }
    configs = $backedConfigs
    junction = [ordered]@{ path=$junctionPath; oldTarget=$oldPlugin; newTarget=$newPlugin; backupPath=$junctionBackupPath }
  }
  $statePath = Join-Path $backupDir 'state.json'
  [IO.File]::WriteAllText($statePath, ($state | ConvertTo-Json -Depth 8), $script:Utf8NoBom)
  Write-Step ('Backed up five configs and saved state: ' + $backupDir)

  foreach ($watchdog in @($oldWatchdogs | Sort-Object ProcessId)) {
    $watchdogPid = [int]$watchdog.ProcessId
    if (Get-Process -Id $watchdogPid -ErrorAction SilentlyContinue) { Stop-Process -Id $watchdogPid -Force -ErrorAction Stop }
  }
  Wait-ProcessGone @($oldWatchdogs | ForEach-Object { [int]$_.ProcessId }) 15
  $stillWatching = @(Find-RootProcesses @(Get-CimInstance Win32_Process -ErrorAction Stop) $oldRoot 'daemon_watchdog.ps1')
  if ($stillWatching.Count -gt 0) { throw 'Old watchdog process still detected after stop.' }
  Write-Step 'Old watchdog(s) exited.'

  $liveBrokerPids = @(Get-ListenerPids)
  if ($liveBrokerPids.Count -eq 0) {
    Wait-ProcessGone $oldBrokerPids 15
    Write-Step ('Old broker exited together with watchdog; port ' + $port + ' released.')
  } else {
    $currentProcesses = @(Get-CimInstance Win32_Process -ErrorAction Stop)
    foreach ($brokerPid in $liveBrokerPids) {
      $matchingBroker = @(Find-RootProcesses @($currentProcesses | Where-Object { [int]$_.ProcessId -eq $brokerPid }) $oldRoot 'broker\server.mjs')
      if ($matchingBroker.Count -ne 1) { throw ('Refusing to stop unexpected listener PID ' + $brokerPid) }
    }
    foreach ($brokerPid in $liveBrokerPids) { Stop-Process -Id $brokerPid -Force -ErrorAction Stop }
    Wait-ProcessGone @($liveBrokerPids + $oldBrokerPids | Sort-Object -Unique) 15
    $portDeadline = (Get-Date).AddSeconds(15)
    while (@(Get-ListenerPids).Count -gt 0 -and (Get-Date) -lt $portDeadline) { Start-Sleep -Milliseconds 250 }
    if (@(Get-ListenerPids).Count -gt 0) { throw ('Port ' + $port + ' still has a listener after stop.') }
    Write-Step ('Old broker exited; port ' + $port + ' released.')
  }

  $oldData = Join-Path $oldRoot 'data'
  $newData = Join-Path $newRoot 'data'
  if (-not (Test-Path -LiteralPath $oldData -PathType Container)) { throw 'Old data directory missing.' }
  $retiredData = Join-Path $backupDir ('data-before-refresh-' + $stamp)
  if (Test-Path -LiteralPath $newData) {
    Move-Item -LiteralPath $newData -Destination $retiredData -ErrorAction Stop
  }
  Copy-Item -LiteralPath $oldData -Destination $newData -Recurse -Force -ErrorAction Stop
  if (-not (Test-Path -LiteralPath (Join-Path $newData 'broker.db') -PathType Leaf)) { throw 'Copied data is missing broker.db.' }
  $verifyOutput = & $NodeExe $cutoverHelper (Join-Path $oldData 'broker.db') (Join-Path $newData 'broker.db') 2>&1
  $verifyExit = $LASTEXITCODE
  if ($verifyExit -ne 0) { throw ('SQLite verification failed: ' + ($verifyOutput -join ' ')) }
  Write-Step ('SQLite verification passed: ' + ($verifyOutput -join ' '))

  $oldSecrets = Join-Path $oldRoot 'secrets'
  $newSecrets = Join-Path $newRoot 'secrets'
  if (-not (Test-Path -LiteralPath $oldSecrets -PathType Container)) { throw 'Old secrets directory missing.' }
  $retiredSecrets = Join-Path $backupDir ('secrets-before-refresh-' + $stamp)
  if (Test-Path -LiteralPath $newSecrets) { Move-Item -LiteralPath $newSecrets -Destination $retiredSecrets -ErrorAction Stop }
  New-Item -ItemType Directory -Path $newSecrets -ErrorAction Stop | Out-Null
  Set-RestrictedDirectoryAcl $newSecrets
  foreach ($secretChild in @(Get-ChildItem -LiteralPath $oldSecrets -Force)) {
    Copy-Item -LiteralPath $secretChild.FullName -Destination $newSecrets -Recurse -Force -ErrorAction Stop
  }
  foreach ($secretName in @('broker.key','cloud-secrets.json','agy-runtime.json')) {
    $secretFile = Join-Path $newSecrets $secretName
    if (-not (Test-Path -LiteralPath $secretFile -PathType Leaf)) { throw ('Refreshed secrets missing required file: ' + $secretName) }
    Set-RestrictedFileAcl $secretFile
  }
  Write-Step 'Fresh secrets copied and ACLs reapplied; contents not displayed.'

  foreach ($cfg in $validatedConfigs) {
    $readValue = Read-Utf8PreservePreamble $cfg.Path
    if ((Get-OccurrenceCount $readValue.Text $cfg.Old) -ne 1) { throw ('Config changed during cutover: ' + $cfg.Id) }
    $newText = $readValue.Text.Replace($cfg.Old, $cfg.New)
    if ((Get-OccurrenceCount $newText $cfg.New) -lt 1) { throw ('Replacement did not produce new path: ' + $cfg.Id) }
    Write-Utf8Text $cfg.Path $newText $readValue.Encoding
    $readBack = Read-Utf8PreservePreamble $cfg.Path
    if ($readBack.Text -ne $newText) { throw ('Config read-back mismatch: ' + $cfg.Id) }
    Write-Step ('Updated external config: ' + $cfg.Id)
  }

  $currentJunction = Get-JunctionInfo $junctionPath
  if (-not $currentJunction.IsReparse -or [string]::IsNullOrWhiteSpace($currentJunction.Target) -or (Get-NormalPath $currentJunction.Target) -ne (Get-NormalPath $oldPlugin)) { throw 'Junction changed unexpectedly before switch.' }
  Rename-Item -LiteralPath $junctionPath -NewName ([IO.Path]::GetFileName($junctionBackupPath)) -ErrorAction Stop
  $stagedJunction = Get-JunctionInfo $junctionBackupPath
  if (-not $stagedJunction.IsReparse -or (Get-NormalPath $stagedJunction.Target) -ne (Get-NormalPath $oldPlugin)) { throw 'Staged junction verification failed.' }
  New-Item -ItemType Junction -Path $junctionPath -Target $newPlugin -ErrorAction Stop | Out-Null
  $switchedJunction = Get-JunctionInfo $junctionPath
  if (-not $switchedJunction.IsReparse -or (Get-NormalPath $switchedJunction.Target) -ne (Get-NormalPath $newPlugin)) { throw 'New junction verification failed.' }
  Write-Step ('Junction switched; original staged at: ' + $junctionBackupPath)

  $newWatchdog = Join-Path $newRoot 'scripts\daemon_watchdog.ps1'
  $powershellPath = Join-Path $PSHOME 'powershell.exe'
  $launcher = Start-Process -FilePath $powershellPath -ArgumentList @('-NoProfile','-WindowStyle','Hidden','-ExecutionPolicy','Bypass','-File',('"' + $newWatchdog + '"')) -WorkingDirectory $newRoot -WindowStyle Hidden -PassThru -ErrorAction Stop
  Write-Step ('New watchdog launcher started, PID ' + $launcher.Id + '. Waiting for broker health...')
  $afterHealth = Wait-BrokerHealth $beforeHealth.MessageCount $HealthTimeoutSec
  $state['status'] = 'cutover-complete'
  $state['completedAt'] = (Get-Date).ToString('o')
  $state['afterStart'] = [ordered]@{ pid=$afterHealth.Pid; messageCount=$afterHealth.MessageCount }
  [IO.File]::WriteAllText($statePath, ($state | ConvertTo-Json -Depth 8), $script:Utf8NoBom)
  Write-Step ('CUTOVER PASSED: ok=' + $afterHealth.Ok + ', pid=' + $afterHealth.Pid + ', messages=' + $afterHealth.MessageCount + ' (baseline ' + $beforeHealth.MessageCount + ').')
  Write-Step ('Rollback if needed: powershell.exe -NoProfile -ExecutionPolicy Bypass -File "' + (Join-Path $PSScriptRoot 'rollback_agent_room.ps1') + '" -BackupDir "' + $backupDir + '"')
  exit 0
} catch {
  Write-Host ('[cutover] FAILED: ' + $_.Exception.Message)
  if ($null -ne $backupDir -and (Test-Path -LiteralPath (Join-Path $backupDir 'state.json'))) {
    Write-Host ('[cutover] Backup state: ' + $backupDir)
    Write-Host ('[cutover] Inspect the failure, then run rollback with -BackupDir "' + $backupDir + '" if old services did not start automatically.')
  }
  exit 1
}
