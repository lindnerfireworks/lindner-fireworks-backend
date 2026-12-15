[CmdletBinding()]
param(
  [Parameter(Mandatory=$true)][string]$BackupFile,
  [Parameter(Mandatory=$true)][string]$TargetDirectory,
  [switch]$AllowPartialDiagnostic,
  [switch]$AllowNonTestTarget,
  [string]$Confirmation
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$utf8NoBom = New-Object Text.UTF8Encoding($false)
$work = $null

function Write-Utf8NoBom([string]$Path, [string]$Content) {
  [IO.File]::WriteAllText($Path, $Content, $utf8NoBom)
}

function Protect-Directory([string]$Path) {
  New-Item -ItemType Directory -Path $Path -Force | Out-Null
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent().Name
  & icacls.exe $Path '/inheritance:r' '/grant:r' "${identity}:(OI)(CI)F" 'SYSTEM:(OI)(CI)F' | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "ACL-Schutz konnte nicht gesetzt werden: $Path" }
}

function Assert-FullSnapshot($Snapshot) {
  if ($null -eq $Snapshot.data) { throw 'Vollbackup enthält keinen Datenbereich.' }
  $requiredArrays = @('products', 'orders')
  if ([int]$Snapshot.schemaVersion -ge 3) { $requiredArrays += 'inquiries' }
  foreach ($arrayName in $requiredArrays) {
    if ($null -eq $Snapshot.data.$arrayName -or $Snapshot.data.$arrayName -isnot [array]) {
      throw "Vollbackup enthält $arrayName nicht als JSON-Array."
    }
  }
  $requiredObjects = @('invoiceCounter', 'stats', 'digestState', 'runtimeConfig')
  if ([int]$Snapshot.schemaVersion -ge 4) { $requiredObjects += 'salesLedger' }
  foreach ($objectName in $requiredObjects) {
    if ($null -eq $Snapshot.data.$objectName -or $Snapshot.data.$objectName -is [array]) {
      throw "Vollbackup enthält $objectName nicht als JSON-Objekt."
    }
  }
}

$resolvedBackup = (Resolve-Path -LiteralPath $BackupFile).Path
$targetFull = [IO.Path]::GetFullPath($TargetDirectory)
if ($targetFull -notmatch '(?i)restore-test' -and -not $AllowNonTestTarget) {
  throw 'Sicherheitsstopp: Ziel muss restore-test im Pfad enthalten. Andere Ziele brauchen -AllowNonTestTarget.'
}
if ($AllowNonTestTarget -and $Confirmation -ne 'RESTORE-OUTSIDE-TEST') {
  throw 'Für ein Nicht-Test-Ziel ist -Confirmation RESTORE-OUTSIDE-TEST erforderlich.'
}
if (Test-Path -LiteralPath $targetFull) {
  if ((Get-ChildItem -LiteralPath $targetFull -Force | Select-Object -First 1)) {
    throw 'Sicherheitsstopp: Zielverzeichnis ist nicht leer.'
  }
} else {
  New-Item -ItemType Directory -Path $targetFull -Force | Out-Null
}
Protect-Directory $targetFull

try {
  $encrypted = [IO.File]::ReadAllBytes($resolvedBackup)
  $plain = [Security.Cryptography.ProtectedData]::Unprotect(
    $encrypted, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser
  )
  $work = Join-Path $env:TEMP ('lf-restore-' + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $work -Force | Out-Null
  $zipPath = Join-Path $work 'backup.zip'
  [IO.File]::WriteAllBytes($zipPath, $plain)
  [Array]::Clear($plain, 0, $plain.Length)
  Expand-Archive -LiteralPath $zipPath -DestinationPath $work -Force

  $snapshotPath = Join-Path $work 'snapshot.json'
  $manifestPath = Join-Path $work 'manifest.json'
  if (-not (Test-Path -LiteralPath $snapshotPath) -or -not (Test-Path -LiteralPath $manifestPath)) {
    throw 'Backup enthält Snapshot oder Manifest nicht.'
  }
  $manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
  $actualHash = (Get-FileHash -LiteralPath $snapshotPath -Algorithm SHA256).Hash
  if ($actualHash -ne $manifest.snapshotSha256) { throw 'Hashprüfung fehlgeschlagen.' }
  $snapshot = Get-Content -LiteralPath $snapshotPath -Raw | ConvertFrom-Json
  if ($snapshot.schemaVersion -notin @(1, 2, 3, 4)) { throw 'Unbekannte Backup-Schemaversion.' }
  if ($snapshot.completeness -ne $manifest.completeness) { throw 'Widersprüchliche Vollständigkeitsangabe.' }
  if ($snapshot.completeness -notin @('full', 'partial')) { throw 'Unbekannte Vollständigkeitsangabe.' }
  if ($snapshot.completeness -eq 'partial' -and -not $AllowPartialDiagnostic) {
    throw 'Teilsicherung abgelehnt. Für eine ausdrückliche Diagnoserücksicherung ist -AllowPartialDiagnostic erforderlich.'
  }
  if ($snapshot.completeness -eq 'full') { Assert-FullSnapshot $snapshot }
  if ($null -eq $snapshot.data.products -or $null -eq $snapshot.data.orders) {
    throw 'Backup enthält weder einen vollständigen noch einen diagnostisch nutzbaren Kernbestand.'
  }

  $isFull = $snapshot.completeness -eq 'full'
  $mapping = [ordered]@{
    products = 'products.json'
    orders = 'orders.json'
    inquiries = 'inquiries.json'
    invoiceCounter = 'invoiceCounter.json'
    stats = 'stats.json'
    digestState = 'digest-state.json'
    runtimeConfig = 'runtime-config.json'
    salesLedger = 'salesLedger.json'
  }
  if ($isFull -and $null -eq $snapshot.data.inquiries) {
    Write-Utf8NoBom (Join-Path $targetFull 'inquiries.json') '[]'
  }

  $unsafeArtifacts = @(Get-ChildItem -LiteralPath $targetFull -Recurse -File | Where-Object {
    $_.Name -eq 'reservation-transaction.json' -or $_.Extension -in @('.tmp', '.lock')
  })
  if ($unsafeArtifacts.Count -gt 0) {
    throw 'Wiederherstellungsziel enthält Journal-, Temp- oder Sperrdateien und darf nicht gestartet werden.'
  }
  foreach ($entry in $mapping.GetEnumerator()) {
    if ($null -ne $snapshot.data.($entry.Key)) {
      $json = ConvertTo-Json -InputObject $snapshot.data.($entry.Key) -Depth 100
      Write-Utf8NoBom (Join-Path $targetFull $entry.Value) $json
    }
  }

  if (-not $isFull) {
    Write-Utf8NoBom (Join-Path $targetFull 'RESTORE-INCOMPLETE.txt') (@(
      'UNVOLLSTAENDIGE WIEDERHERSTELLUNG / PARTIAL DIAGNOSTIC RESTORE'
      ('Fehlende Bereiche: ' + ($manifest.missing -join ', '))
      'Nicht als vollständige Produktionswiederherstellung verwenden.'
    ) -join [Environment]::NewLine)
  }
  if ($isFull) {
    Write-Utf8NoBom (Join-Path $targetFull 'RESTORE-BEFORE-START.txt') (@(
      'PFLICHTSCHRITTE VOR DEM BACKEND-START'
      '0. salesLedger.json mit den zuletzt ausgestellten Belegen abgleichen. Alte Sicherungen vor Schema4 enthalten das Rechnungsbuch nicht und duerfen nach Digitalstart nicht ohne Abgleich als Produktion gestartet werden.'
      '1. runtime-config.json prüfen und nur die ausdrücklich konfigurierten Werte kontrolliert in Railway übernehmen.'
      '2. ADMIN_KEY und RESEND_API_KEY aus dem getrennten Secret-Store neu setzen; sie sind absichtlich nicht im Backup.'
      '3. Sicherstellen, dass reservation-transaction.json sowie *.tmp und *.lock fehlen.'
      '4. Datenschutzbereinigung bei gestopptem Backend zuerst als Dry-Run auf diesem Datenordner ausführen.'
      '5. Fällige Löschungen erst nach Prüfung mit der exakten Bestätigung anwenden; anschließend den Dry-Run wiederholen.'
      '6. Erst danach Backend starten und Health-, Produkt-, Reservierungs- und Mailpfad kontrollieren.'
      ''
      'Dry-Run: node ops/privacy-cleanup.cjs --data-dir="<dieses Ziel>"'
      'Apply:   node ops/privacy-cleanup.cjs --data-dir="<dieses Ziel>" --apply --offline-backend-stopped --confirm=APPLY-PRIVACY-CLEANUP'
    ) -join [Environment]::NewLine)
  }

  $verification = [ordered]@{
    ok = $isFull
    diagnosticRestore = -not $isFull
    completeness = $snapshot.completeness
    restoredAt = (Get-Date).ToUniversalTime().ToString('o')
    sourceFile = [IO.Path]::GetFileName($resolvedBackup)
    hashVerified = $true
    safeArtifactsAbsent = ($unsafeArtifacts.Count -eq 0)
    readyForBackendStart = $false
    requiredBeforeStart = if ($isFull) { @('review-runtime-config','restore-credential-secrets','privacy-cleanup-dry-run','apply-reviewed-deletions') } else { @('obtain-full-backup') }
    files = @(Get-ChildItem -LiteralPath $targetFull -File | Select-Object -ExpandProperty Name)
  }
  Write-Utf8NoBom (Join-Path $targetFull 'restore-verification.json') ($verification | ConvertTo-Json -Depth 8)
  $verification | ConvertTo-Json -Depth 8
  if (-not $isFull) { exit 2 }
} finally {
  if ($work -and (Test-Path -LiteralPath $work)) {
    Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
  }
}
