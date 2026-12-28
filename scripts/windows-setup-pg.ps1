# BEGFLOW 2.0 — Windows 10/11 Local Docker PostgreSQL 16 Setup & Full Verification Script (Option A)
#
# Safety guarantees:
# - Local-only (binds to 127.0.0.1:5432). Zero cloud resources, zero billing, zero deployments.
# - Idempotent and safe to rerun: NEVER runs `docker compose down -v`, NEVER drops tables, NEVER wipes data.
# - NEVER overwrites `.env`, source files, or existing database rows.
# - NEVER logs or saves database passwords or full connection URLs to disk or begflow-local-verification.log.
# - Compatible with Windows PowerShell 5.1 (built into Windows 10/11) AND PowerShell 7+.
#
# Usage (from anywhere — script auto-locates the project root):
#   powershell -ExecutionPolicy Bypass -File .\scripts\windows-setup-pg.ps1
#   powershell -ExecutionPolicy Bypass -File .\scripts\windows-setup-pg.ps1 -SetupOnly

param(
  [switch]$SetupOnly
)

$ErrorActionPreference = "Stop"

# Resolve repository root relative to this script so it works from any current folder.
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = Split-Path -Parent $ScriptDir
Set-Location -Path $RepoRoot

$ComposeFile = Join-Path $RepoRoot "docker-compose.dev.yml"
$MigrationsDir = Join-Path $RepoRoot "db\migrations"
$LogFile = Join-Path $RepoRoot "begflow-local-verification.log"
$Results = New-Object System.Collections.Generic.List[object]
$script:AppPassForMask = $null

function Scrub-Secrets {
  param([string]$Text)
  if ([string]::IsNullOrEmpty($Text)) { return "" }
  $safe = $Text
  if ($script:AppPassForMask) {
    $safe = $safe.Replace($script:AppPassForMask, "***REDACTED***")
  }
  $safe = [regex]::Replace($safe, "postgres(?:ql)?://[^\s'""]+", "postgres://***REDACTED***")
  $safe = [regex]::Replace($safe, "(?i)PASSWORD\s+'[^']*'", "PASSWORD '***REDACTED***'")
  return $safe
}

function Write-LogLine {
  param([string]$Text, [string]$Color = "Gray")
  $safe = Scrub-Secrets $Text
  Write-Host $safe -ForegroundColor $Color
  Add-Content -Path $LogFile -Value $safe -Encoding UTF8
}

function Record-Step {
  param(
    [string]$Name,
    [ValidateSet("PASS", "FAIL", "PENDING")][string]$Status,
    [string]$Detail = ""
  )
  $Results.Add([PSCustomObject]@{ Step = $Name; Status = $Status; Detail = $Detail })
  $color = switch ($Status) {
    "PASS" { "Green" }
    "FAIL" { "Red" }
    default { "Yellow" }
  }
  Write-LogLine "[$Status] $Name $Detail" $color
}

function Invoke-NativeQuiet {
  param([scriptblock]$Command)
  $prevPref = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    $out = & $Command 2>&1 | ForEach-Object { "$_" }
    $code = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prevPref
  }
  return [PSCustomObject]@{ Output = $out; ExitCode = $code }
}

function Parse-NodeTestCounts {
  param([string[]]$Lines)
  $tests = $null; $passed = $null; $failed = $null; $skipped = $null
  foreach ($l in $Lines) {
    if ($l -match "^#\s+tests\s+(\d+)") { $tests = [int]$Matches[1] }
    if ($l -match "^#\s+pass\s+(\d+)") { $passed = [int]$Matches[1] }
    if ($l -match "^#\s+fail\s+(\d+)") { $failed = [int]$Matches[1] }
    if ($l -match "^#\s+skipped\s+(\d+)") { $skipped = [int]$Matches[1] }
  }
  return [PSCustomObject]@{ Tests = $tests; Passed = $passed; Failed = $failed; Skipped = $skipped }
}

function Run-NpmCheck {
  param(
    [string]$Label,
    [string[]]$NpmArgs,
    [switch]$ParseTestCounts,
    [switch]$RequireNonZeroTests
  )
  Write-LogLine "`n--- Running: $Label (npm $($NpmArgs -join ' ')) ---" "Cyan"
  $res = Invoke-NativeQuiet { & npm @NpmArgs }
  foreach ($line in $res.Output) {
    Write-LogLine "  $line"
  }

  $detail = "(exit=$($res.ExitCode))"
  $status = if ($res.ExitCode -eq 0) { "PASS" } else { "FAIL" }

  if ($ParseTestCounts) {
    $counts = Parse-NodeTestCounts -Lines $res.Output
    if ($null -ne $counts.Tests) {
      $detail = "(tests=$($counts.Tests), pass=$($counts.Passed), fail=$($counts.Failed), skipped=$($counts.Skipped), exit=$($res.ExitCode))"
      if ($counts.Failed -gt 0 -or $res.ExitCode -ne 0) {
        $status = "FAIL"
      } elseif ($RequireNonZeroTests -and ($counts.Tests -eq 0 -or $counts.Passed -eq 0)) {
        $status = "PENDING"
        $detail = "(0 tests executed — check DATABASE_URL / skipped suite; exit=$($res.ExitCode))"
      } elseif ($counts.Skipped -gt 0 -and $counts.Passed -eq 0) {
        $status = "PENDING"
      }
    } elseif ($RequireNonZeroTests -and $res.ExitCode -eq 0) {
      $status = "PENDING"
      $detail = "(could not confirm executed test count; exit=$($res.ExitCode))"
    }
  }

  Record-Step -Name $Label -Status $status -Detail $detail
  return ($status -eq "PASS")
}

function New-UrlSafeSecret {
  param([int]$ByteLength = 24)
  $bytes = New-Object byte[] $ByteLength
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try {
    $rng.GetBytes($bytes)
  } finally {
    $rng.Dispose()
  }
  return [Convert]::ToBase64String($bytes).Replace('+', '-').Replace('/', '_').TrimEnd('=')
}

# Initialize fresh secret-free verification log (never touches .env, DB data, or app code)
$timestamp = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
Set-Content -Path $LogFile -Value "BEGFLOW 2.0 Phase 3 Local Windows Verification Report ($timestamp)`nRepository: $RepoRoot`nPowerShell: $($PSVersionTable.PSVersion)`n" -Encoding UTF8
Write-LogLine "=== BEGFLOW 2.0 — Windows Local Docker PostgreSQL 16 Verification ===" "Cyan"
Write-LogLine "Report file (secret-free): $LogFile" "DarkGray"
Write-LogLine "Safety: No cloud resources, no deployments, no volume wipes, no credential logging." "DarkGray"

try {
  # 0. Prerequisites & file sanity
  if (-not (Test-Path $ComposeFile)) {
    throw "docker-compose.dev.yml not found in $RepoRoot. Make sure you are inside the BEGFLOW 2.0 project folder."
  }
  if (-not (Test-Path (Join-Path $RepoRoot "package.json"))) {
    throw "package.json not found in $RepoRoot."
  }
  if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
    throw "Docker CLI not found. Install Docker Desktop for Windows (WSL 2 backend) and restart PowerShell."
  }
  $dockerCheck = Invoke-NativeQuiet { docker info }
  if ($dockerCheck.ExitCode -ne 0) {
    throw "Docker engine is not running. Open Docker Desktop, wait until it shows 'Engine running', and retry."
  }
  if (-not (Get-Command node -ErrorAction SilentlyContinue) -or -not (Get-Command npm -ErrorAction SilentlyContinue)) {
    throw "Node.js / npm not found. Install Node.js 22+ LTS and restart PowerShell."
  }
  $nodeVer = (& node -v).Trim()
  $npmVer = (& npm -v).Trim()
  $dockerVer = (Invoke-NativeQuiet { docker --version }).Output -join " "
  Write-LogLine "Prerequisites OK: $dockerVer | Node.js $nodeVer | npm $npmVer" "Green"
  Record-Step -Name "Prerequisites (Docker, Node.js, npm)" -Status "PASS"

  # Ensure node_modules exists without overwriting existing packages
  if (-not (Test-Path (Join-Path $RepoRoot "node_modules"))) {
    Write-LogLine "`nInstalling npm dependencies (first-time setup)..." "Cyan"
    $npmInstall = Invoke-NativeQuiet { & npm install }
    if ($npmInstall.ExitCode -ne 0) {
      foreach ($l in $npmInstall.Output) { Write-LogLine "  $l" }
      throw "npm install failed (exit=$($npmInstall.ExitCode))."
    }
    Record-Step -Name "npm install (first-time)" -Status "PASS"
  }

  # 1. Start local PostgreSQL 16 container (idempotent — preserves existing named volume begflow_pg_data)
  Write-LogLine "`n1/6 Starting local PostgreSQL 16 container (preserving existing data volume)..." "Cyan"
  $upRes = Invoke-NativeQuiet { docker compose -f $ComposeFile up -d }
  if ($upRes.ExitCode -ne 0) {
    foreach ($l in $upRes.Output) { Write-LogLine "  $l" }
    throw "Failed to start PostgreSQL container. If port 5432 is busy, see docs\windows-docker-postgresql-setup.md (Troubleshooting)."
  }

  # 2. Wait for readiness & confirm PostgreSQL 16 version
  Write-LogLine "2/6 Waiting for PostgreSQL readiness..." "Cyan"
  $ready = $false
  for ($i = 0; $i -lt 30; $i++) {
    $ping = Invoke-NativeQuiet { docker compose -f $ComposeFile exec -T postgres pg_isready -U begflow_admin -d postgres }
    if ($ping.ExitCode -eq 0) {
      $ready = $true
      break
    }
    Start-Sleep -Seconds 2
  }
  if (-not $ready) {
    throw "PostgreSQL did not become ready within 60 seconds. Check: docker compose -f docker-compose.dev.yml logs postgres"
  }

  $verRes = Invoke-NativeQuiet { docker compose -f $ComposeFile exec -T postgres psql -U begflow_admin -d postgres -t -A -c "SHOW server_version;" }
  $pgVersion = ($verRes.Output -join "").Trim()
  $isPg16 = $pgVersion -match "^16(\.|$)"
  Record-Step -Name "PostgreSQL 16 container ready" -Status $(if ($isPg16) { "PASS" } else { "FAIL" }) -Detail "(version=$pgVersion)"
  if (-not $isPg16) {
    throw "Expected PostgreSQL 16, but detected version '$pgVersion'."
  }

  # Ensure begflow_dev database exists safely (never drops or overwrites existing DB)
  $dbExistsRes = Invoke-NativeQuiet {
    docker compose -f $ComposeFile exec -T postgres psql -U begflow_admin -d postgres -t -A -c "SELECT 1 FROM pg_database WHERE datname = 'begflow_dev';"
  }
  if (($dbExistsRes.Output -join "").Trim() -ne "1") {
    Write-LogLine "  Creating database begflow_dev..."
    $createDb = Invoke-NativeQuiet {
      docker compose -f $ComposeFile exec -T postgres psql -U begflow_admin -d postgres -v ON_ERROR_STOP=1 -c "CREATE DATABASE begflow_dev;"
    }
    if ($createDb.ExitCode -ne 0) {
      foreach ($l in $createDb.Output) { Write-LogLine "  $l" }
      throw "Failed to create database begflow_dev."
    }
    Record-Step -Name "Database begflow_dev created" -Status "PASS"
  } else {
    Record-Step -Name "Database begflow_dev already exists (preserved)" -Status "PASS"
  }

  # 3. Verify all 9 migration files 0001..0009 exist & apply in strict order (CRLF-safe, idempotent)
  Write-LogLine "`n3/6 Verifying & applying migrations 0001..0009 in strict order..." "Cyan"
  $expectedPrefixes = 1..9 | ForEach-Object { "{0:D4}_" -f $_ }
  $migrations = Get-ChildItem -Path (Join-Path $MigrationsDir "*.sql") | Sort-Object Name
  foreach ($prefix in $expectedPrefixes) {
    $matched = $migrations | Where-Object { $_.Name.StartsWith($prefix) }
    if (-not $matched) {
      Record-Step -Name "Migration presence ($prefix*.sql)" -Status "FAIL" -Detail "(missing)"
      throw "Required migration file starting with '$prefix' is missing in $MigrationsDir."
    }
  }

  foreach ($file in $migrations) {
    Write-LogLine "  -> Applying $($file.Name)"
    $sql = (Get-Content -Raw -Encoding UTF8 $file.FullName) -replace "`r`n", "`n"
    $migRes = Invoke-NativeQuiet {
      $sql | docker compose -f $ComposeFile exec -T postgres psql -U begflow_admin -d begflow_dev -v ON_ERROR_STOP=1
    }
    if ($migRes.ExitCode -ne 0) {
      foreach ($l in $migRes.Output) { Write-LogLine "  $l" }
      Record-Step -Name "Migration $($file.Name)" -Status "FAIL" -Detail "(exit=$($migRes.ExitCode))"
      throw "Migration failed: $($file.Name)"
    }
  }
  Record-Step -Name "Migrations 0001..0009 applied safely (idempotent)" -Status "PASS" -Detail "($($migrations.Count) files)"

  # 4. Set local random password for unprivileged runtime role begflow_app (piped via stdin, never on CLI or disk)
  Write-LogLine "`n4/6 Configuring local runtime role begflow_app (in-memory random secret, never saved)..." "Cyan"
  $appPass = New-UrlSafeSecret -ByteLength 24
  $script:AppPassForMask = $appPass
  $alterSql = "ALTER ROLE begflow_app WITH PASSWORD '$appPass';"
  $alterRes = Invoke-NativeQuiet {
    $alterSql | docker compose -f $ComposeFile exec -T postgres psql -U begflow_admin -d begflow_dev -v ON_ERROR_STOP=1
  }
  $alterSql = $null
  if ($alterRes.ExitCode -ne 0) {
    foreach ($l in $alterRes.Output) { Write-LogLine "  $l" }
    Record-Step -Name "begflow_app runtime password setup" -Status "FAIL"
    throw "Failed to set password for begflow_app."
  }
  $env:DATABASE_URL = "postgres://begflow_app:$appPass@127.0.0.1:5432/begflow_dev"
  Record-Step -Name "begflow_app local password set" -Status "PASS" -Detail "(in-memory only, never logged)"

  # 5. Verify PostgreSQL role flags, BOTH ENABLE & FORCE RLS, and all 8 seeded RBAC roles
  Write-LogLine "`n5/6 Verifying PostgreSQL privileges, ENABLE+FORCE RLS flags, and 8 seeded RBAC roles..." "Cyan"
  $roleRes = Invoke-NativeQuiet {
    docker compose -f $ComposeFile exec -T postgres psql -U begflow_admin -d begflow_dev -t -A -c "SELECT rolname, rolsuper, rolbypassrls, rolinherit FROM pg_roles WHERE rolname = 'begflow_app';"
  }
  $roleLine = ($roleRes.Output -join "").Trim()
  $roleOk = ($roleLine -eq "begflow_app|f|f|f")
  Write-LogLine "  begflow_app flags: $roleLine"
  Record-Step -Name "begflow_app is unprivileged (no super/bypassrls/inherit)" -Status $(if ($roleOk) { "PASS" } else { "FAIL" })

  $rlsRes = Invoke-NativeQuiet {
    docker compose -f $ComposeFile exec -T postgres psql -U begflow_admin -d begflow_dev -t -A -c "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity = true AND c.relforcerowsecurity = true;"
  }
  $rlsCountNum = 0
  [int]::TryParse(($rlsRes.Output -join "").Trim(), [ref]$rlsCountNum) | Out-Null
  Write-LogLine "  Public tables with ENABLE + FORCE RLS: $rlsCountNum"
  $rlsOk = ($rlsCountNum -ge 18)
  Record-Step -Name "Public tables with ENABLE + FORCE RLS" -Status $(if ($rlsOk) { "PASS" } else { "FAIL" }) -Detail "($rlsCountNum tables)"

  $seededRes = Invoke-NativeQuiet {
    docker compose -f $ComposeFile exec -T postgres psql -U begflow_admin -d begflow_dev -t -A -c "SELECT string_agg(key, ',' ORDER BY key) FROM roles;"
  }
  $seededLine = ($seededRes.Output -join "").Trim()
  $expectedRolesCsv = "ADMIN,CASHIER,KITCHEN_STAFF,MANAGER,ORDER_MANAGER,OWNER,SUPER_ADMIN,WAITER"
  $rolesOk = ($seededLine -eq $expectedRolesCsv)
  Write-LogLine "  Seeded RBAC roles: $seededLine"
  Record-Step -Name "All 8 RBAC roles seeded (0008 + 0009)" -Status $(if ($rolesOk) { "PASS" } else { "FAIL" })

  $allOk = $isPg16 -and $roleOk -and $rlsOk -and $rolesOk

  # 6. Run full test suites (or explicitly mark PENDING when -SetupOnly)
  if ($SetupOnly) {
    Write-LogLine "`n6/6 SetupOnly mode selected — test suites were NOT executed." "Yellow"
    Record-Step -Name "Unit tests" -Status "PENDING" -Detail "(-SetupOnly)"
    Record-Step -Name "Integration API tests" -Status "PENDING" -Detail "(-SetupOnly)"
    Record-Step -Name "Real PostgreSQL RLS tests" -Status "PENDING" -Detail "(-SetupOnly)"
    Record-Step -Name "TypeScript typecheck" -Status "PENDING" -Detail "(-SetupOnly)"
    Record-Step -Name "Production build check" -Status "PENDING" -Detail "(-SetupOnly)"
  } else {
    Write-LogLine "`n6/6 Running automated verification suites (no test skipped or faked)..." "Cyan"
    $allOk = (Run-NpmCheck -Label "Unit tests" -NpmArgs @("run", "test:unit") -ParseTestCounts -RequireNonZeroTests) -and $allOk
    $allOk = (Run-NpmCheck -Label "Integration API tests" -NpmArgs @("run", "test:integration") -ParseTestCounts -RequireNonZeroTests) -and $allOk
    $allOk = (Run-NpmCheck -Label "Real PostgreSQL RLS tests" -NpmArgs @("run", "test:rls") -ParseTestCounts -RequireNonZeroTests) -and $allOk
    $allOk = (Run-NpmCheck -Label "TypeScript typecheck" -NpmArgs @("run", "lint")) -and $allOk
    $allOk = (Run-NpmCheck -Label "Production build check" -NpmArgs @("run", "build")) -and $allOk
  }

  # Final Summary Report
  $passCount = @($Results | Where-Object { $_.Status -eq "PASS" }).Count
  $failCount = @($Results | Where-Object { $_.Status -eq "FAIL" }).Count
  $pendingCount = @($Results | Where-Object { $_.Status -eq "PENDING" }).Count

  Write-LogLine "`n=== FINAL VERIFICATION SUMMARY ===" "Cyan"
  foreach ($r in $Results) {
    $c = switch ($r.Status) { "PASS" { "Green" } "FAIL" { "Red" } default { "Yellow" } }
    Write-LogLine ("  [{0}] {1} {2}" -f $r.Status, $r.Step, $r.Detail) $c
  }
  Write-LogLine ("Totals: PASS=$passCount | FAIL=$failCount | PENDING=$pendingCount") $(if ($failCount -gt 0) { "Red" } elseif ($pendingCount -gt 0) { "Yellow" } else { "Green" })
  Write-LogLine "`nSecret-free verification report saved to: $LogFile" "Yellow"
  Write-LogLine "Notice: Do NOT paste any .env files or passwords. Only share begflow-local-verification.log." "DarkGray"

  if (-not $allOk -or $failCount -gt 0) {
    Write-LogLine "`nRESULT: FAILED — One or more checks did not pass. Phase 3 is NOT approved yet." "Red"
    exit 1
  }

  if ($pendingCount -gt 0) {
    Write-LogLine "`nRESULT: INCOMPLETE (PENDING) — Re-run without -SetupOnly to execute all verification tests." "Yellow"
  } else {
    Write-LogLine "`nRESULT: ALL LOCAL CHECKS PASSED — Share begflow-local-verification.log for final Phase 3 approval." "Green"
  }

  Write-Host ""
  Write-Host "PostgreSQL 16 is running locally (password kept in memory only, NOT saved to disk)." -ForegroundColor Green
  Write-Host "Optional: To run BEGFLOW 2.0 locally against this database in THIS PowerShell window:" -ForegroundColor Yellow
  Write-Host "  `$env:COOKIE_SECURE = `"false`""
  Write-Host "  `$env:APP_URL = `"http://localhost:3000`""
  Write-Host "  `$env:QR_SIGNING_SECRET = (node -e `"console.log(require('crypto').randomBytes(32).toString('base64url'))`")"
  Write-Host "  npm run dev"
  Write-Host "(Note: `$env:DATABASE_URL stays set only in this PowerShell window until closed.)" -ForegroundColor DarkGray
} catch {
  $safeErr = Scrub-Secrets $_.Exception.Message
  Write-LogLine "`n[FAIL] FATAL ERROR: $safeErr" "Red"
  Write-LogLine "Secret-free error log saved to: $LogFile" "Yellow"
  exit 1
}
