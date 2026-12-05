[CmdletBinding()]
param(
  [switch]$SkipSchema,
  [switch]$NoCleanup
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$serverDir = "C:\Users\user\chama-ledger\server"
$baseUrl   = "http://localhost:4000/api/groups/grp_01"
Set-Location $serverDir

function Invoke-ApiJson {
  param(
    [Parameter(Mandatory = $true)][string]$Method,
    [Parameter(Mandatory = $true)][string]$Uri,
    [hashtable]$Body = $null
  )
  $params = @{
    Method      = $Method
    Uri         = $Uri
    ContentType = "application/json"
  }
  if ($null -ne $Body) {
    $params.Body = ($Body | ConvertTo-Json -Depth 6)
  }
  try {
    return Invoke-RestMethod @params
  }
  catch {
    Write-Host "[$Method $Uri] Request failed:" -ForegroundColor Red
    if ($_.Exception.Response) {
      $reader = New-Object System.IO.StreamReader($_.Exception.Response.GetResponseStream())
      $rawErr = $reader.ReadToEnd()
      if ($rawErr) {
        Write-Host $rawErr -ForegroundColor Yellow
      }
    }
    throw
  }
}

function Invoke-ExpectStatus {
  param(
    [Parameter(Mandatory = $true)][string]$Label,
    [Parameter(Mandatory = $true)][int[]]$ExpectedStatuses,
    [Parameter(Mandatory = $true)][string]$Method,
    [Parameter(Mandatory = $true)][string]$Uri,
    [hashtable]$Body = $null
  )
  $params = @{
    Method      = $Method
    Uri         = $Uri
    ContentType = "application/json"
  }
  if ($null -ne $Body) {
    $params.Body = ($Body | ConvertTo-Json -Depth 6)
  }
  try {
    $null = Invoke-RestMethod @params
    throw "[$Label] Expected status ($($ExpectedStatuses -join ', ')), but request succeeded (2xx)."
  }
  catch {
    if ($_.Exception.Message -like "*Expected status*") {
      throw
    }
    $actualStatus = $null
    if ($_.Exception.Response -and $_.Exception.Response.StatusCode) {
      $actualStatus = [int]$_.Exception.Response.StatusCode
    }
    if ($actualStatus -and ($ExpectedStatuses -contains $actualStatus)) {
      Write-Host "PASS [$Label] -> HTTP $actualStatus" -ForegroundColor Green
    }
    else {
      Write-Host "FAIL [$Label] -> Expected ($($ExpectedStatuses -join ', ')), got HTTP $actualStatus" -ForegroundColor Red
      if ($_.Exception.Response) {
        $reader = New-Object System.IO.StreamReader($_.Exception.Response.GetResponseStream())
        $errText = $reader.ReadToEnd()
        if ($errText) { Write-Host $errText -ForegroundColor Yellow }
      }
      throw "Status assertion failed for $Label"
    }
  }
}

if (-not $SkipSchema) {
Write-Host "=== 1. Applying schema.sql ===" -ForegroundColor Cyan
if (-not (Test-Path "$serverDir\schema.sql")) {
  throw "Missing $serverDir\schema.sql"
}
$env:CHAMA_VERIFY_SCHEMA = Get-Content -Raw "$serverDir\schema.sql"
node -e "import('dotenv/config'); import('./db.js').then(async ({ pool }) => { await pool.query(process.env.CHAMA_VERIFY_SCHEMA); const c = await pool.query('SELECT (SELECT COUNT(*) FROM groups) AS groups_cnt, (SELECT COUNT(*) FROM members) AS members_cnt, (SELECT COUNT(*) FROM ledger_entries) AS entries_cnt, (SELECT COUNT(*) FROM disputes) AS disputes_cnt, (SELECT COUNT(*) FROM audit_logs) AS audit_cnt'); console.log('SCHEMA OK:', c.rows[0]); await pool.end(); }).catch(err => { console.error('SCHEMA ERR:', err.code || '', err.message); process.exit(1); });"
Remove-Item Env:CHAMA_VERIFY_SCHEMA -ErrorAction SilentlyContinue
}
else {
  Write-Host "=== 1. Skipping schema.sql (-SkipSchema) ===" -ForegroundColor Yellow
}

Write-Host "=== 2. Restarting Express API Server on Port 4000 ===" -ForegroundColor Cyan
Get-Job | Stop-Job -ErrorAction SilentlyContinue
Get-Job | Remove-Job -ErrorAction SilentlyContinue

$job = Start-Job -ScriptBlock {
  param($dir)
  Set-Location $dir
  if (Test-Path ".env") {
    Get-Content ".env" | ForEach-Object {
      if ($_ -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$') {
        [Environment]::SetEnvironmentVariable($matches[1], $matches[2], "Process")
      }
    }
  }
  node index.js
} -ArgumentList $serverDir

$ready = $false
for ($i = 0; $i -lt 20; $i++) {
  Start-Sleep -Milliseconds 300
  $conn = Get-NetTCPConnection -LocalPort 4000 -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($conn) {
    $ready = $true
    break
  }
}
if (-not $ready) {
  Receive-Job -Job $job -Keep | Out-String | Write-Host -ForegroundColor Red
  throw "Server did not bind to port 4000 within 6 seconds."
}
Write-Host "API server listening on http://localhost:4000 (Job ID: $($job.Id))" -ForegroundColor Green

try {
try {
Write-Host "=== 3. Verifying GET Endpoints ===" -ForegroundColor Cyan
$summaryGet  = Invoke-ApiJson -Method "GET" -Uri "$baseUrl/summary"
$entriesGet  = Invoke-ApiJson -Method "GET" -Uri "$baseUrl/entries"
$disputesGet = Invoke-ApiJson -Method "GET" -Uri "$baseUrl/disputes"

Write-Host "GET /summary -> Group: $($summaryGet.group.name) | Confirmed minor: $($summaryGet.totals.confirmed_balance_minor)" -ForegroundColor Green
Write-Host "GET /entries -> Count: $(@($entriesGet.entries).Count)" -ForegroundColor Green
Write-Host "GET /disputes -> Count: $(@($disputesGet.disputes).Count)" -ForegroundColor Green

Write-Host "=== 3b. Verifying GET Query Filters ===" -ForegroundColor Cyan

$confirmedEntries = @((Invoke-ApiJson -Method "GET" -Uri "$baseUrl/entries?state=CONFIRMED").entries)
if ($confirmedEntries.Count -eq 0) {
  throw "Expected at least 1 CONFIRMED entry from GET /entries?state=CONFIRMED."
}
foreach ($row in $confirmedEntries) {
  if ($row.state -ne "CONFIRMED") {
    throw "Expected entry state=CONFIRMED, got $($row.state)."
  }
}
Write-Host "GET /entries?state=CONFIRMED -> Count: $($confirmedEntries.Count)" -ForegroundColor Green

$contribEntries = @((Invoke-ApiJson -Method "GET" -Uri "$baseUrl/entries?entryType=CONTRIBUTION").entries)
if ($contribEntries.Count -eq 0) {
  throw "Expected at least 1 CONTRIBUTION entry from GET /entries?entryType=CONTRIBUTION."
}
foreach ($row in $contribEntries) {
  if ($row.entry_type -ne "CONTRIBUTION") {
    throw "Expected entry_type=CONTRIBUTION, got $($row.entry_type)."
  }
}
Write-Host "GET /entries?entryType=CONTRIBUTION -> Count: $($contribEntries.Count)" -ForegroundColor Green

$bothFilteredEntries = @((Invoke-ApiJson -Method "GET" -Uri "$baseUrl/entries?state=CONFIRMED&entryType=CONTRIBUTION").entries)
foreach ($row in $bothFilteredEntries) {
  if ($row.state -ne "CONFIRMED" -or $row.entry_type -ne "CONTRIBUTION") {
    throw "Combined filter mismatch on entry $($row.id)."
  }
}
Write-Host "GET /entries?state=CONFIRMED&entryType=CONTRIBUTION -> Count: $($bothFilteredEntries.Count)" -ForegroundColor Green

$openDisputes = @((Invoke-ApiJson -Method "GET" -Uri "$baseUrl/disputes?status=OPEN").disputes)
if ($openDisputes.Count -eq 0) {
  throw "Expected at least 1 OPEN dispute from GET /disputes?status=OPEN."
}
foreach ($dRow in $openDisputes) {
  if ($dRow.status -ne "OPEN") {
    throw "Expected dispute status=OPEN, got $($dRow.status)."
  }
}
Write-Host "GET /disputes?status=OPEN -> Count: $($openDisputes.Count)" -ForegroundColor Green

$resolvedDisputes = @((Invoke-ApiJson -Method "GET" -Uri "$baseUrl/disputes?status=RESOLVED").disputes)
foreach ($dRow in $resolvedDisputes) {
  if ($dRow.status -ne "RESOLVED") {
    throw "Expected dispute status=RESOLVED, got $($dRow.status)."
  }
}
Write-Host "GET /disputes?status=RESOLVED -> Count: $($resolvedDisputes.Count)" -ForegroundColor Green

Invoke-ExpectStatus -Label "400 GET /entries invalid state filter" -ExpectedStatuses @(400) -Method "GET" -Uri "$baseUrl/entries?state=BOGUS_STATE"
Invoke-ExpectStatus -Label "400 GET /disputes invalid status filter" -ExpectedStatuses @(400) -Method "GET" -Uri "$baseUrl/disputes?status=BOGUS_STATUS"

Write-Host "=== 3c. Verifying GET Audit Logs Endpoint & Query Filters ===" -ForegroundColor Cyan
$allAudit = Invoke-ApiJson -Method "GET" -Uri "$baseUrl/audit-logs"
$auditList = @($allAudit.audit_logs)
Write-Host "GET /audit-logs -> Count: $($auditList.Count)" -ForegroundColor Green
$byAction = @((Invoke-ApiJson -Method "GET" -Uri "$baseUrl/audit-logs?action=SEED_MIGRATED&limit=5").audit_logs)
foreach ($row in $byAction) { if ($row.action -ne "SEED_MIGRATED") { throw "Expected action=SEED_MIGRATED, got $($row.action)" } }
if ($byAction.Count -gt 5) { throw "Expected limit=5, got $($byAction.Count)" }
Write-Host "GET /audit-logs?action=SEED_MIGRATED&limit=5 -> Count: $($byAction.Count)" -ForegroundColor Green
$byActor = @((Invoke-ApiJson -Method "GET" -Uri "$baseUrl/audit-logs?actorMemberId=mem_01&targetTable=groups").audit_logs)
foreach ($row in $byActor) { if ($row.actor_member_id -ne "mem_01") { throw "Expected actor_member_id=mem_01, got $($row.actor_member_id)" } }
Write-Host "GET /audit-logs?actorMemberId=mem_01&targetTable=groups -> Count: $($byActor.Count)" -ForegroundColor Green
Invoke-ExpectStatus -Label "400 GET /audit-logs invalid limit" -ExpectedStatuses @(400) -Method "GET" -Uri "$baseUrl/audit-logs?limit=0"

Write-Host "=== 4. Verifying Happy-Path POST Endpoints ===" -ForegroundColor Cyan
$stamp = Get-Date -Format "yyyyMMddHHmmss"
$extRef = "VERIFY_$stamp"

# POST /entries
$createdEntry = Invoke-ApiJson -Method "POST" -Uri "$baseUrl/entries" -Body @{
  cycleId            = "cyc_01"
  memberId           = "mem_03"
  recordedByMemberId = "mem_02"
  entryType          = "CONTRIBUTION"
  amountMinor        = 150000
  paymentMethod      = "MPESA"
  externalRef        = $extRef
  note               = "Verify script contribution"
}
$entryId = if ($createdEntry.entry.id) { $createdEntry.entry.id } else { $createdEntry.id }
if (-not $entryId) { throw "POST /entries did not return an entry id." }
Write-Host "POST /entries -> Created $entryId" -ForegroundColor Green

# POST /entries/:entryId/confirm
$confirmedEntry = Invoke-ApiJson -Method "POST" -Uri "$baseUrl/entries/$entryId/confirm" -Body @{
  confirmedByMemberId = "mem_02"
}
Write-Host "POST /entries/$entryId/confirm -> State: $($confirmedEntry.entry.state)" -ForegroundColor Green

# POST /entries/:entryId/reverse
$reversedEntry = Invoke-ApiJson -Method "POST" -Uri "$baseUrl/entries/$entryId/reverse" -Body @{
  recordedByMemberId  = "mem_02"
  confirmedByMemberId = "mem_02"
  note                = "Verify script reversal"
}
$revId = if ($reversedEntry.reversal_entry.id) { $reversedEntry.reversal_entry.id } else { $reversedEntry.entry.id }
Write-Host "POST /entries/$entryId/reverse -> Reversal ID: $revId | Amount minor: $($reversedEntry.reversal_entry.amount_minor)" -ForegroundColor Green

# POST /disputes
$createdDispute = Invoke-ApiJson -Method "POST" -Uri "$baseUrl/disputes" -Body @{
  ledgerEntryId    = "ent_02"
  raisedByMemberId = "mem_03"
  reason           = "Verify script dispute on ent_02"
}
$disputeId = if ($createdDispute.dispute.id) { $createdDispute.dispute.id } else { $createdDispute.id }
if (-not $disputeId) { throw "POST /disputes did not return a dispute id." }
Write-Host "POST /disputes -> Created $disputeId" -ForegroundColor Green

# POST /disputes/:disputeId/resolve
$resolvedDispute = Invoke-ApiJson -Method "POST" -Uri "$baseUrl/disputes/$disputeId/resolve" -Body @{
  resolvedByMemberId = "mem_02"
  resolutionNote     = "Verify script dispute resolved"
  nextEntryState     = "CONFIRMED"
}
Write-Host "POST /disputes/$disputeId/resolve -> Status: $($resolvedDispute.dispute.status)" -ForegroundColor Green

Write-Host "=== 4b. Verifying Audit Log Records ===" -ForegroundColor Cyan
$auditCheckSql = @"
SELECT
  id,
  action,
  entity_type,
  entity_id,
  target_table,
  target_id,
  actor_member_id,
  metadata,
  created_at
FROM audit_logs
WHERE group_id = 'grp_01'
  AND (
    target_id IN ('$entryId', '$revId', '$disputeId')
    OR entity_id IN ('$entryId', '$revId', '$disputeId')
    OR metadata->>'dispute_id' = '$disputeId'
    OR metadata->>'ledger_entry_id' = '$entryId'
    OR metadata->>'reversal_entry_id' = '$revId'
  )
ORDER BY created_at ASC, id ASC;
"@
$env:CHAMA_AUDIT_SQL = $auditCheckSql
$auditJson = node -e "import('dotenv/config'); import('./db.js').then(async ({ pool }) => { const r = await pool.query(process.env.CHAMA_AUDIT_SQL); console.log(JSON.stringify(r.rows)); await pool.end(); }).catch(err => { console.error('AUDIT ERR:', err.code || '', err.message); process.exit(1); });"
Remove-Item Env:CHAMA_AUDIT_SQL -ErrorAction SilentlyContinue

$auditRows = @($auditJson | ConvertFrom-Json)
$actionsFound = @($auditRows | ForEach-Object { $_.action })
Write-Host "Audit actions recorded ($($auditRows.Count) rows): $($actionsFound -join ', ')" -ForegroundColor Green

$requiredActions = @("ENTRY_CREATED", "ENTRY_CONFIRMED", "ENTRY_REVERSED", "DISPUTE_OPENED", "ENTRY_FLAGGED", "DISPUTE_RESOLVED")
foreach ($reqAction in $requiredActions) {
  if ($actionsFound -notcontains $reqAction) {
    throw "Missing expected audit_logs action '$reqAction'. Found: $($actionsFound -join ', ')"
  }
}
Write-Host "PASS [All 6 lifecycle audit actions verified: $($requiredActions -join ', ')]" -ForegroundColor Green

Write-Host "=== 5. Verifying Negative Cases (400, 404, 409) ===" -ForegroundColor Cyan

Invoke-ExpectStatus -Label "400 POST /entries missing required fields" -ExpectedStatuses @(400) -Method "POST" -Uri "$baseUrl/entries" -Body @{
  memberId = "mem_03"
}

Invoke-ExpectStatus -Label "400 POST /entries zero amountMinor" -ExpectedStatuses @(400) -Method "POST" -Uri "$baseUrl/entries" -Body @{
  memberId           = "mem_03"
  recordedByMemberId = "mem_02"
  entryType          = "CONTRIBUTION"
  amountMinor        = 0
}

Invoke-ExpectStatus -Label "400 POST /confirm missing confirmedByMemberId" -ExpectedStatuses @(400) -Method "POST" -Uri "$baseUrl/entries/$entryId/confirm" -Body @{}

Invoke-ExpectStatus -Label "400 POST /disputes missing reason" -ExpectedStatuses @(400) -Method "POST" -Uri "$baseUrl/disputes" -Body @{
  ledgerEntryId    = "ent_01"
  raisedByMemberId = "mem_03"
  reason           = "   "
}

Invoke-ExpectStatus -Label "404 POST /entries on non-existent group" -ExpectedStatuses @(404) -Method "POST" -Uri "http://localhost:4000/api/groups/grp_missing_999/entries" -Body @{
  memberId           = "mem_03"
  recordedByMemberId = "mem_02"
  entryType          = "CONTRIBUTION"
  amountMinor        = 100000
}

Invoke-ExpectStatus -Label "404 POST /confirm on non-existent entry" -ExpectedStatuses @(404) -Method "POST" -Uri "$baseUrl/entries/led_missing_999/confirm" -Body @{
  confirmedByMemberId = "mem_02"
}

Invoke-ExpectStatus -Label "404 POST /reverse on non-existent entry" -ExpectedStatuses @(404) -Method "POST" -Uri "$baseUrl/entries/led_missing_999/reverse" -Body @{
  recordedByMemberId = "mem_02"
}

Invoke-ExpectStatus -Label "404 POST /resolve on non-existent dispute" -ExpectedStatuses @(404) -Method "POST" -Uri "$baseUrl/disputes/dsp_missing_999/resolve" -Body @{
  resolvedByMemberId = "mem_02"
  resolutionNote     = "Not found check"
}

Invoke-ExpectStatus -Label "409 POST /confirm on already CONFIRMED entry" -ExpectedStatuses @(409) -Method "POST" -Uri "$baseUrl/entries/$entryId/confirm" -Body @{
  confirmedByMemberId = "mem_02"
}

Invoke-ExpectStatus -Label "409 POST /resolve on already RESOLVED dispute" -ExpectedStatuses @(409) -Method "POST" -Uri "$baseUrl/disputes/$disputeId/resolve" -Body @{
  resolvedByMemberId = "mem_02"
  resolutionNote     = "Duplicate resolve check"
}

$finalSummary = $null
if (-not $NoCleanup) {
Write-Host "=== 6. Cleaning Up Verification Test Rows ===" -ForegroundColor Cyan
$cleanupSql = @"
BEGIN;
DELETE FROM audit_logs
WHERE group_id = 'grp_01'
  AND (
    target_id IN ('$entryId', '$revId', '$disputeId')
    OR entity_id IN ('$entryId', '$revId', '$disputeId')
    OR metadata::text LIKE '%$extRef%'
    OR metadata::text LIKE '%Verify script%'
    OR details::text LIKE '%Verify script%'
  );

DELETE FROM disputes
WHERE group_id = 'grp_01'
  AND id = '$disputeId';

DELETE FROM ledger_entries
WHERE group_id = 'grp_01'
  AND id IN ('$entryId', '$revId');

UPDATE ledger_entries
SET state = 'CONFIRMED',
    status = 'confirmed'
WHERE group_id = 'grp_01'
  AND id = 'ent_02'
  AND state = 'FLAGGED';
COMMIT;
"@
$env:CHAMA_VERIFY_CLEAN = $cleanupSql
node -e "import('dotenv/config'); import('./db.js').then(async ({ pool }) => { await pool.query(process.env.CHAMA_VERIFY_CLEAN); console.log('CLEANUP OK'); await pool.end(); }).catch(err => { console.error('CLEAN ERR:', err.code || '', err.message); process.exit(1); });"
Remove-Item Env:CHAMA_VERIFY_CLEAN -ErrorAction SilentlyContinue

$finalSummary = Invoke-ApiJson -Method "GET" -Uri "$baseUrl/summary"
}
else {
  Write-Host "=== 6. Skipping Cleanup (-NoCleanup) ===" -ForegroundColor Yellow
}

Write-Host "=== ALL CHECKS COMPLETE ===" -ForegroundColor Green
if (-not $finalSummary) { $finalSummary = Invoke-ApiJson -Method "GET" -Uri "$baseUrl/summary" }
Write-Host "Final confirmed_balance_minor: $($finalSummary.totals.confirmed_balance_minor) | Open disputes: $($finalSummary.totals.open_disputes_count)" -ForegroundColor Cyan
}
finally {
Write-Host "=== 7. Stopping Background API Server Job ===" -ForegroundColor Cyan
Get-Job | Stop-Job -ErrorAction SilentlyContinue
Get-Job | Remove-Job -ErrorAction SilentlyContinue
Write-Host "Background jobs stopped and removed." -ForegroundColor Green
}
}
catch {
Write-Host "Verification failed: $($_.Exception.Message)" -ForegroundColor Red
exit 1
}





