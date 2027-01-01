# The gateway suite minus what needs the private toolforge tree beside icf.
# `npm run test:gateway` on a dev machine still runs everything.
$repoRoot = Split-Path -Parent $PSScriptRoot
if (-not $env:ICF_TOOLFORGE_ROOT) {
  $env:ICF_TOOLFORGE_ROOT = Join-Path $repoRoot 'test/fixtures/toolforge'
}

$tempDbDir = $null
if (-not $env:ICF_REPORTING_DATABASE_PATH) {
  $tempDbDir = Join-Path ([System.IO.Path]::GetTempPath()) ("icf-ci-db-" + [System.Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $tempDbDir -Force | Out-Null
  $env:ICF_REPORTING_DATABASE_PATH = Join-Path $tempDbDir 'snapshots.sqlite'
}

$skipFiles = @(
  'toolforge-invocation.test.mjs'
  'toolforge-skill-command.test.mjs'
)

$files = Get-ChildItem test/*.test.mjs | Where-Object Name -notin $skipFiles | ForEach-Object { "test/$($_.Name)" }
$exitCode = 0
try {
  node --test --test-concurrency=1 --test-timeout=600000 @files
  $exitCode = $LASTEXITCODE
} finally {
  if ($tempDbDir -and (Test-Path $tempDbDir)) {
    Remove-Item -Path $tempDbDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}
exit $exitCode
