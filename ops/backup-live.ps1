[CmdletBinding()]
param(
  [string]$Endpoint = 'https://backend-production-5c8fc.up.railway.app',
  [string]$SecretPath = (Join-Path $env:USERPROFILE '.codex\secrets\lindner-fireworks-admin-key.dpapi'),
  [string]$BackupRoot = (Join-Path $env:USERPROFILE 'Lindner-Feuerwerk-Backups'),
  [int]$RetentionDays = 35
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$statusPath = Join-Path $BackupRoot 'last-status.json'
$workRoot = Join-Path $env:LOCALAPPDATA 'LindnerFeuerwerk\backup-work'
$startedAt = Get-Date
$temp = $null
$zipPath = $null
$exitCode = 0
$utf8NoBom = New-Object Text.UTF8Encoding($false)

function Protect-Directory([string]$Path) {
  New-Item -ItemType Directory -Path $Path -Force | Out-Null
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent().Name
  & icacls.exe $Path '/inheritance:r' '/grant:r' "${identity}:(OI)(CI)F" 'SYSTEM:(OI)(CI)F' | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "ACL-Schutz konnte nicht gesetzt werden: $Path" }
}

function Write-Utf8NoBom([string]$Path, [string]$Content) {
  [IO.File]::WriteAllText($Path, $Content, $utf8NoBom)
}

function Write-Status([hashtable]$Status) {
  Protect-Directory $BackupRoot
  Write-Utf8NoBom $statusPath ($Status | ConvertTo-Json -Depth 8)
}

function Notify-Failure([string]$Message) {
  $delivered = $false
  try {
    $msg = Get-Command msg.exe -ErrorAction Stop
    & $msg.Source $env:USERNAME "Lindner Feuerwerk: $Message" 2>$null
    $delivered = ($LASTEXITCODE -eq 0)
  } catch {}
  $desktopAlert = $null
  try {
    $desktop = [Environment]::GetFolderPath('Desktop')
    if ($desktop) {
      $desktopAlert = Join-Path $desktop 'Lindner-Feuerwerk-BACKUP-FEHLER.txt'
      Write-Utf8NoBom $desktopAlert @"
Lindner Feuerwerk – Backup-Warnung
Zeit: $((Get-Date).ToString('yyyy-MM-dd HH:mm:ss'))
$Message

Details: $statusPath
"@
    }
  } catch {}
  return @{ messageDelivered = $delivered; desktopAlert = $desktopAlert }
}

try {
  if (-not (Test-Path -LiteralPath $SecretPath)) {
    throw "Geschuetzter Admin-Schluessel fehlt: $SecretPath"
  }
  $protectedKey = [IO.File]::ReadAllBytes($SecretPath)
  $keyBytes = [Security.Cryptography.ProtectedData]::Unprotect(
    $protectedKey, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser
  )
  $adminKey = [Text.Encoding]::UTF8.GetString($keyBytes)
  if ([string]::IsNullOrWhiteSpace($adminKey)) { throw 'Admin-Schluessel ist leer.' }

  Protect-Directory $BackupRoot
  New-Item -ItemType Directory -Path $workRoot -Force | Out-Null
  $stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssZ')
  $temp = Join-Path $workRoot ([guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $temp -Force | Out-Null

  $headers = @{ Authorization = "Bearer $adminKey" }
  $completeness = 'full'
  $missing = @()
  try {
    $snapshot = Invoke-RestMethod -Uri ($Endpoint.TrimEnd('/') + '/api/admin/backup') -Headers $headers -Method Get -TimeoutSec 45
    $requiredStores = @('products','orders','invoiceCounter','stats','digestState','runtimeConfig')
    if ([int]$snapshot.schemaVersion -ge 3) { $requiredStores += 'inquiries' }
    if ([int]$snapshot.schemaVersion -ge 4) { $requiredStores += 'salesLedger' }
    $hasRequiredStores = $true
    foreach ($name in $requiredStores) {
      if ($null -eq $snapshot.data.$name -or [string]::IsNullOrWhiteSpace([string]$snapshot.hashes.$name)) {
        $hasRequiredStores = $false
      }
    }
    if ($snapshot.schemaVersion -notin @(2,3,4) -or $snapshot.completeness -ne 'full' -or -not $hasRequiredStores) {
      throw 'Vollbackup-Endpunkt lieferte keinen als vollständig gekennzeichneten Datensatz.'
    }
  } catch {
    # Kompatibilitaet mit dem derzeit publizierten Backend vor Deployment des
    # Vollbackup-Endpunkts. Dieser Export bleibt absichtlich deutlich als
    # TEIL-EXPORT markiert und darf nie als Vollbackup gewertet werden.
    $completeness = 'partial'
    $missing = @('invoiceCounter', 'stats', 'digestState', 'runtimeConfig', 'transaction journal')
    $orders = Invoke-RestMethod -Uri ($Endpoint.TrimEnd('/') + '/api/admin/orders?format=json') -Headers $headers -Method Get -TimeoutSec 45
    $products = Invoke-RestMethod -Uri ($Endpoint.TrimEnd('/') + '/api/products') -Method Get -TimeoutSec 45
    $snapshot = [ordered]@{
      schemaVersion = 1
      completeness = 'partial'
      createdAt = (Get-Date).ToUniversalTime().ToString('o')
      missing = $missing
      data = [ordered]@{
        products = @($products)
        orders = @($orders.orders)
      }
    }
  }

  $snapshotPath = Join-Path $temp 'snapshot.json'
  Write-Utf8NoBom $snapshotPath ($snapshot | ConvertTo-Json -Depth 100)
  $snapshotHash = (Get-FileHash -LiteralPath $snapshotPath -Algorithm SHA256).Hash
  $manifest = [ordered]@{
    format = 'lindner-feuerwerk-backup-v1'
    createdAt = (Get-Date).ToUniversalTime().ToString('o')
    endpointHost = ([Uri]$Endpoint).Host
    completeness = $completeness
    missing = $missing
    snapshotSha256 = $snapshotHash
    encryption = 'Windows DPAPI CurrentUser'
    retentionDays = $RetentionDays
  }
  Write-Utf8NoBom (Join-Path $temp 'manifest.json') ($manifest | ConvertTo-Json -Depth 10)

  $zipPath = Join-Path $workRoot "$stamp.zip"
  Compress-Archive -Path (Join-Path $temp '*') -DestinationPath $zipPath -CompressionLevel Optimal -Force
  $plainBytes = [IO.File]::ReadAllBytes($zipPath)
  $encryptedBytes = [Security.Cryptography.ProtectedData]::Protect(
    $plainBytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser
  )
  $suffix = if ($completeness -eq 'full') { 'FULL' } else { 'PARTIAL' }
  $destination = Join-Path $BackupRoot "Lindner-Feuerwerk-$stamp-$suffix.lfbak"
  [IO.File]::WriteAllBytes($destination, $encryptedBytes)

  [Array]::Clear($plainBytes, 0, $plainBytes.Length)
  [Array]::Clear($keyBytes, 0, $keyBytes.Length)
  $adminKey = $null

  $cutoff = (Get-Date).AddDays(-1 * $RetentionDays)
  Get-ChildItem -LiteralPath $BackupRoot -Filter '*.lfbak' -File |
    Where-Object { $_.LastWriteTime -lt $cutoff } |
    Remove-Item -Force

  $notification = 'No notification needed'
  if ($completeness -ne 'full') {
    $notificationResult = Notify-Failure 'Es wurde nur ein Teil-Export erstellt. Der Vollbackup-Endpunkt ist noch nicht veröffentlicht.'
    $notification = @{
      messageDelivered = $notificationResult.messageDelivered
      desktopAlert = $notificationResult.desktopAlert
      taskResult = 2
    }
    $exitCode = 2
  }
  Write-Status @{
    ok = ($completeness -eq 'full')
    backupCreated = $true
    completeness = $completeness
    createdAt = (Get-Date).ToUniversalTime().ToString('o')
    file = $destination
    missing = $missing
    durationSeconds = [math]::Round(((Get-Date) - $startedAt).TotalSeconds, 2)
    notification = $notification
  }
  Write-Output "Backup erstellt: $suffix"
  Write-Output $destination
} catch {
  $notified = Notify-Failure 'Die tägliche Datensicherung ist fehlgeschlagen. Details stehen in last-status.json.'
  Write-Status @{
    ok = $false
    completeness = 'none'
    failedAt = (Get-Date).ToUniversalTime().ToString('o')
    error = $_.Exception.Message
    notification = $notified
  }
  throw
} finally {
  if ($zipPath -and (Test-Path -LiteralPath $zipPath)) { Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue }
  if ($temp -and (Test-Path -LiteralPath $temp)) { Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue }
}
if ($exitCode -ne 0) { exit $exitCode }
