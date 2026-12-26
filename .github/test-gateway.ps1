# The gateway suite minus what needs the private toolforge tree beside icf.
# `npm run test:gateway` on a dev machine still runs everything.
$skipFiles = @(
  'toolforge-invocation.test.mjs'
  'toolforge-skill-command.test.mjs'
  'trm-backlog-dedup.test.mjs'
)
# Regular expressions matched against test names.
$skipTests = @(
  'a caller dry run of approve or run-spike leaves the ledger'
  'action buttons dispatch scripts that exist'
  'ICF Gateway Server serves static dashboard and reporting routes'
  'gateway serves Meridian focus telemetry'
  'gateway serves Meridian day and week reports'
  'shared module serves JavaScript without exposing managed supervisor'
  'triage-card updates card priority and status'
  'promote attaches issue URL and updates status'
  'promote hydrates card body'
  'resolveTargetRepo and promote fallback'
  'run-spike executes research spike'
  'batch-triage routes cards'
  'stage-pr creates branch name'
  'approve locks a card, emits action.promoted'
  'dual-process POST /promote serializes'
  'dual-process POST /promote reserves'
  'POST /run-spike refuses concurrent'
)
$files = Get-ChildItem test/*.test.mjs | Where-Object Name -notin $skipFiles | ForEach-Object { "test/$($_.Name)" }
$skips = $skipTests | ForEach-Object { "--test-skip-pattern=$_" }
node --test --test-concurrency=1 --test-timeout=600000 @skips @files
exit $LASTEXITCODE
