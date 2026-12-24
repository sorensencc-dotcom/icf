# ICF ontological audit (Hunt), 2026-12-23

Scope: `C:\dev\icf`, branch `fix/ontological-audit-top5`, working tree at `a5f3f5b`. This audit re-checks [the 2026-12-19 audit](ontological-audit-2026-12-19.md) after fix commit `bc9c3ed` and adds new findings.

Method: four read-only auditors (server core, reporting, dashboard, and toolforge/ops) traced findings from source. During the audit, no source changed, and no tests, live write endpoints, or database queries ran.

**✔** = the orchestrator re-read the cited source or ran a read-only check. Unmarked = auditor report only.

Short paths: `S` = `src/server.mjs`, `IDX` = `dashboard/index.html`, `store` = `reporting/src/snapshot-store.mjs`, `AC` = `reporting/src/action-continuity.mjs`, `RS` = `reporting/src/server.mjs`, `dash` = `reporting/weekly-reporting-dashboard.mjs`, `bridge` = `src/backend/pr-staging-bridge.ts`, `inventory` = `src/toolforge-inventory.mjs`, `skill-cmd` = `src/toolforge-skill-command.mjs`, `TF` = the separate checkout `C:\dev\toolforge`.

## Fix phase, 2026-12-24

The findings below describe the code before these changes. Line numbers refer to `a5f3f5b`. The first set of changes is in `9a8c841`. A write sent to the service's LAN address with `Host: localhost` returned 403 on 2026-12-24.

**Fixed**

- R2: reporting and backlog writes now also require a loopback socket address, so a LAN client that sends `Host: localhost` gets 403.
- R3: a recorded PR URL is authoritative, the `pr_number` fallback is gone, and branch and card-id matches require the card's repository when it is known.
- R4: `src/card-lifecycle.mjs` defines statuses and reservations for `/approve`, `/promote`, `/run-spike`, and `/triage-card`. Closed cards are refused, `/run-spike` reserves the card under the lock, unknown statuses and ids are rejected, and a promoted card always has a ledger row.
- R4: `body.dryRun` no longer writes the ledger in `/approve` or `/run-spike`.
- R4: the dashboard hides Promote on closed cards and no longer sends an unedited generated body, so the server gates apply.
- R5: ICF writes the toolforge lock token, releases only locks it owns, and never runs the callback unlocked.
- R7: a missing weekly retro returns 503 instead of the test fixture.
- R9: the three broken button targets point at existing scripts, and `run-task` passes the task folder.
- R4: an active spike blocks `/approve` and `/promote`, and `/run-spike` loads its engine before it reserves the card.
- R3: `statusRank` ranks completed/closed/archived and refused/quarantined statuses above `STAGED`, twin-merge retains the promoted ID when the secondary has `issue_url`, and `prReferencesCard` matches `Closes #N` / `Fixes #N` / `Resolves #N` in PR bodies.
- R4: `options.dryRun` no longer writes `mock-...` or `IN_PROGRESS` in `/promote` (tests that mock GitHub use `options.mockExternal`); `/approve` rolls back its approval lock and returns 502 if `stagePr` throws; `/stage-pr` gates missing, closed, completed, refused, and reserved cards under the ledger lock.
- R5: `/batch-triage` forwards `inboxDir: trmInboxDir()` to `processBatchTriage` (note `C:\dev\scripts\trm-batch-triage.mjs` itself still derives its inbox from `TRM_DEV_ROOT` unless updated separately).
- R6: `loadRepoRegistry` loads `DEFAULT_REPO_MAP` and `NON_CODE_TARGETS` from `sync-tools/repo-registry.json` with fallback, so `sigil-repo`/`kbsync`/`personalos`/`rewritemcp` resolve and `trm` is treated as non-code.
- R4: `/batch-triage` validates `lane`, `limit`, and writer-seat blocks when `target` is specified.
- R7: `dashboard/index.html` renders `Unknown`/`UNAVAILABLE` instead of `0.0h ago`, `92`, `588 KB`, or `5` when live fields are absent, and labels pruner dry runs as `DRY RUN`.
- R8: `createReportingHistory` isolates per-category `upsertSnapshot` failures so one redacted category does not skip the remaining categories for that week.
- R10: `createMobileSnapshotService` refreshes stale snapshots in `getSnapshot()` and derives `source_revision` from `report.date` when `weekKey` is absent; untracked `graft/.cache/session/*.json` from git.
- R8: `snapshot-store.mjs` adds `redactReport` and `isWeekRedacted`, cleans `snapshot_trend_summaries` even when a redaction tombstone already exists, and `/api/reporting/weekly-retro` (and its projections) returns `503` when the served report's week is redacted.

**Not verified**

- The dashboard changes were not exercised in a browser.

**Deferred**

- R1: one owner for `icf/src`, and one toolforge checkout. This needs a decision about both repositories.
- R7: invented Trail telemetry floors (`test/trail-telemetry.test.mjs` asserts them).
- R9: the Node 24 pilot requirement. R10: remaining duplicated feeds and pages.

**Tests:** The reporting suite passes (94/94). In the root suite, the three race tests that failed before now pass, as do eleven new tests in `test/card-lifecycle.test.mjs`. Thirteen failures remain, and all of them failed before the changes: eleven toolforge pilot tests, probably because the pilots require Node 24 and this machine runs v26.14.0 (inferred from the `RUNTIME_UNAVAILABLE` and 503 results); `getTrailTelemetry`; and `trm-backlog-dedup`, which imports a missing export from `C:\dev\scripts\trm-ingress-watcher.mjs`. Four tests (gateway dispatch, clipboard, batch-triage, and approve) failed in parallel runs and passed when run alone. No scheduled task or bot was run, and the only live write request was the rejected one above.

## Status of the 2026-12-19 "Fix first" items

All five are partly fixed. None is closed at the root.

| # | Item | Fixed | Still open |
|---|---|---|---|
| 1 | Untracked server imports | ✔ Tracked on this branch | ✔ `origin/main` still imports `disk-lock.mjs` without containing it, so a fresh clone of main cannot load. ✔ No remote branch contains `bc9c3ed`. |
| 2 | Dry-run `/promote` writes the ledger | ✔ `body.dryRun` no longer writes (`S:1949,2142-2146`) | ✔ Server and environment dry runs still write a mock URL and `IN_PROGRESS` (`S:2071,2151-2170`). ✔ `/approve` and `/run-spike` write even with `body.dryRun` (`S:1860-1874`, `S:2255-2276`). |
| 3 | Loose PR matching | ✔ Title and slug guessing removed (`S:822-832`) | ✔ The `pr_number` fallback ignores the repository, overwrites the card's URL, and can force `COMPLETED` (`S:385-405`). ✔ Branch and card-id matches also ignore the repository (`S:823-826`). |
| 4 | Supplied body skips gates | ✔ Approval lock, REJECTED/FAILED status, and rejection receipt now hold (`S:850-861`) | ✔ "Operator-written" means longer than 20 characters (`S:1951-1955`). The dashboard prefills and always sends a generated body (`IDX:5521-5523,5538,5559`), so its promotions skip the fetch-failed and QUARANTINED gates. |
| 5 | Redaction leaves content | ✔ Summaries under the redacted key are emptied (`store:1160-1165`) | ✔ The gateway stores the same report under every category (`S:685-687`). Redacting one leaves the others. ✔ Snapshots redacted before the fix return early and are not cleaned (`store:1119`). |

## Remaining root issues, by blast radius

### R1. No single owner of ICF code or of the deployed toolforge

- ✔ Two repositories track the same physical `server.mjs`. icf HEAD holds the fix (`c990937`). `C:\dev` HEAD and `origin/main` hold the old blob (`297f20e`). Tracking `disk-lock.mjs` and `bridge` in icf widened the overlap to five files.
  - In `C:\dev`, a `git restore`, `git stash`, or `git reset --hard` that covers the file silently reverts the fix.
  - In icf, `git switch main` removes `disk-lock.mjs`, and the next service restart fails.
- ✔ "Toolforge root" names two checkouts. The server imports `C:\dev\scripts\trm-*` (`S:1891,2300,2351`). The TRM-Drive-Sync, TRM-Ingress-Watcher, and TRM-Factory-Drain tasks run `TF\scripts` (auditor report). ✔ `trm-ingress-watcher`, `trm-batch-triage`, and `trm-stage-pr` differ between the two, so dashboard and scheduled runs can apply different rules to shared state.
- `disk-lock.mjs` has a third copy at `C:\dev\scripts\disk-lock.mjs`.
- `TF\icf\src` belongs to that checkout, not to a stray copy as reported earlier. It holds five files, so sibling imports fail.
- Coupling: `S:147`; `package.json:20-28`; `skill-cmd:3`.
- Launchers disagree on host, port, and logon type: `scripts/ensure-dashboard-server.ps1:4,13,18`; `scripts/register-dashboard-server-task.ps1:7,42`. The second task is not registered. The first can kill the service only when the server is unhealthy and its command line is visible (`:30-41`).

### R2. No trusted-caller identity

- ✔ Backlog and reporting writes trust the client-supplied `Host` and `Origin` headers and never check the socket address (`S:39-49,1392-1397`). No global check exists; socket checks are per route (`S:1088,1176,1190,1213,1441`), and `/api/actions/run` is one of the routes that has one.
- ✔ The service listens on `0.0.0.0:8080` (`kb-sync/server.mjs:4`, `netstat`).
- Consequence: a LAN client that sends `Host: localhost` passes the check and could reach `/promote`, which creates GitHub issues. This follows from source; no request was sent, and firewall rules were not checked.

### R3. No canonical card identity

- ✔ `canonicalCardSlug` strips the domain prefix, so cards from different domains merge (`S:102-111`). The merged slug also gates promotion (`S:843-849,802-815`). No route reads `alias_ids`.
- ✔ PR lookups cover two repositories, 25 PRs each (`S:68,77`).
- ✔ The matcher reads PR titles only, while the issue template tells authors to put `Closes #N` in the description (`S:831,2067`). Those links are missed.
- ✔ `benchmark_pr_matching.mjs:33-49` still carries a loose matcher. Its synthetic PRs have no branch name, so it cannot test the current rule.
- Substring file match after exact paths miss: `S:897-908`; `bridge:290-306`. `ACT-1` can load `ACT-10`.
- Duplicate rows resolve differently: last wins (`S:250,1852,1965,2336`), first wins (`S:2225-2227`), all mutated (`S:1781,1865,2157,2263`).
- Twin merge ranks REJECTED, ARCHIVED, DEFERRED, and PROMOTED as 0, so a STAGED twin hides them (✔ `S:409-430`). ✔ The "retain the promoted ID" line is dead code, because `issue_url` was already copied (`S:433,449`).
- Dates are parsed from ids in several places: `S:364-376`; `src/priority-index.mjs:43-49`; `IDX:5173-5186` (dormant) and `IDX:5310-5325`.

### R4. No card lifecycle

**Transitions and gates**

- ✔ Closed cards stay actionable. Neither `decideApproval` (`src/approval.mjs:82-94`) nor `promoteRefusalReason` (`S:817,857-864`) refuses `CLOSED_NOT_PLANNED`. The auditor counted 26 such ledger rows with no `issue_url`.
- ✔ `/approve` saves the lock before staging. A staging failure returns SUCCESS with `stage_error`, and the card can no longer be approved or promoted (`S:1857-1922`).
- ✔ `/approve` treats any `promoting_at` as active, while `/promote` expires it after five minutes (`src/approval.mjs:87`; `S:1976`). A crashed promotion blocks approval.
- ✔ `/run-spike` has no refusal gate. It does not check status, completion, approval, or an in-flight spike, and it reads the ledger without the lock (`S:2204-2253`).
- ✔ The `/stage-pr` route checks only the writer seat, outside the lock (`S:2331-2350`). The `stagePr` script then adds conditional integrity and issue-resolution checks (`C:\dev\scripts\trm-stage-pr.mjs:306-331`), not the promotion gates.
- ✔ `/triage-card` accepts any status string and returns SUCCESS for an unknown id (`S:1783,1798-1802`).
- ✔ A card with no ledger row gets no reservation and no record, so it can be promoted repeatedly (`S:2013,2150-2196`).
- ✔ `/approve` emits `action.promoted` without creating an issue (`S:1912`).

**Meaning**

- ✔ `research_ref` carries two meanings. Without an IMPLEMENT directive it makes `/approve` refuse the card, while `/promote` treats it as an exemption from completed checks (`src/priority-index.mjs:30`; `S:862-866`). `/run-spike` sets it even in a dry run.
- Approval is ranked as a status (`S:413`) but stored as booleans (`src/approval.mjs:96-102`).
- State is spread over the ledger, harness directories, outboxes, and archives, with opposite precedence: `S:311-321` and `S:1970-1973`.
- Receipts are defined twice: `S:176-238` and `S:1631-1680`.
- Client and server status sets disagree:

| Value | Client | Server | Effect |
|---|---|---|---|
| ✔ `CLOSED_NOT_PLANNED`, `ARCHIVED` | Terminal in filters, not in `isDone` (`IDX:5231,5240,5309`) | Terminal | Promote button can render on a closed card |
| `FAILED` | Unknown, so OPEN | Terminal and refused | Promote offered, then refused |
| `HEALED_AND_STAGED` | Unknown | Staged | Missing from the staged filter |
| ✔ `STAGED_FOR_RESEARCH` | Research filter only | RESEARCH | Badge counts it as "Needs Triage" (`IDX:5090`, auditor report) |
| `DONE` with `research_ref` | OPEN, but `isDone` hides Promote | Promotable | "RFC Ready" card has no Promote button |
| ✔ Target `RESEARCH` | Uppercase test (`IDX:5247`) | Lowercase (`S:523`) | Cards with a lowercase target miss the filter unless status or `research_ref` matches |
| Priority: null, `HIGH`, `P0` | Dropdown shows P1 (`IDX:5351-5355`) | P2, P2, and P0 | Displayed priority is wrong |

The commit message for `bc9c3ed` states that three race tests still fail. ✔ Each asserts behavior that source does not implement:

- Non-ledger reservation (`test/trm-backlog-race.test.mjs:266`): the missing reservation and record described above.
- `/run-spike` refusal (`:329`): the missing refusal gate described above.
- Lock timeout (`:237`): `withDiskLock` running unlocked, described in R5.

### R5. No shared lock contract for the ledger

- ✔ ICF and toolforge lock the same `ledger.jsonl.lock` with different owner formats. ICF writes no token (`src/disk-lock.mjs:47`). Toolforge treats a tokenless owner as unknown and never reclaims it (`C:\dev\scripts\lib\trm-ledger-lock.mjs:8-18,58-64`). After an ICF crash, toolforge writers time out until ICF reclaims the lock.
- ✔ ICF releases without checking ownership (`src/disk-lock.mjs:73-79`).
- ✔ `withDiskLock` runs its callback unlocked after a timeout (`src/disk-lock.mjs:99-124`). This is latent: the server uses the Sync version, which throws.
- `bridge` uses an unrelated lock directory, and `clear()` deletes locks owned by other processes (`bridge:71-76,136-143,168-183`). Latent.
- ✔ `/batch-triage` passes no inbox path, so the route does not forward the configured inbox (`S:2301-2307`). The auditor reports that the script then uses the live ledger.

### R6. Target, repository, and directory conflated

- ✔ `S:497-528` duplicates `C:\dev\sync-tools\repo-registry.json`, and they disagree. `trm` is non-code in the registry but maps to toolforge in the server. The aliases `sigil-repo`, `kbsync`, `personalos`, and `rewritemcp` are missing from the server map.
- ✔ Seven targets are both mapped to a repository and listed as non-code (`S:508-514,520-528`). The dashboard always sends `repo`, which bypasses the non-code gate (`S:2005`).
- More copies: `S:68,107`; `src/approval.mjs:7`; `IDX:5427-5447,5642-5647,5771-5789`. Keyword guess: `IDX:5449-5468`.
- Writer seats are keyed on the raw target label (`src/approval.mjs:67-73`; ✔ `S:2340`). Target `rewrite` misses the `rewrite-mcp` seat.
- ✔ `directiveOf` substring-matches free text (`src/priority-index.mjs:23-32`). The client copy (`IDX:5157-5164`) is dormant.
- `bridge:311-322,349-371` passes a bare target to `gh --repo`, routes a whole batch by its first card, and falls back to the current directory. It creates a PR with no commit or push, and fabricates PR number `1` (`:203-205`). No production caller was found.

### R7. Unknown, synthetic, and live data share one representation

**Server**

- ✔ A test fixture is the production default. If the live retro is missing or unparseable, the gateway falls back to `reporting/test/fixtures/valid-report.json` with status SUCCESS (`S:2376-2378`; `RS:16,45`).
- ✔ Trail telemetry defaults to 7173 nodes, 83 learnings, and 4,152,151 tokens. The weekly floor of 275,048 overrides lower real values (`S:595-596,638-639`).
- Missing feeds report HEALTHY: `S:1489-1501,1576-1590`.

**Dashboard**

- ✔ The Ops table derives health per bot id and defaults to HEALTHY (`IDX:4562-4618`), while the Fleet view shows the reported status (`IDX:4644-4681`). In the current feed, `ci-watchdog` is `FAILURES_DETECTED`, but the auditor found a `failureCount` of 0, so Ops shows "ACTIVE (CI GREEN)".
- ✔ Invented fallbacks: `588 KB`, `5` cards, and score `92` (`IDX:4611-4617`). Others: `IDX:3856-3868`.
- `pr_state || 'MERGED'` (`IDX:4760,5369`).
- Never overwritten by live data: "10/10 Bots Online", "4 Items, 1 P1", bot and MCP cards, port "LIVE" badges, and execution samples (`IDX:856-974,1022-1054,2664-2680,3080-3112,3914-3920`). Cost savings, the todo list, and Fleet KPIs are overwritten after load.
- `factory_health` and `pipeline_alerts` are unread (`IDX:3293-3320`). The feed now reports healthy, with two unshown WARN alerts.
- A null `run_age_hours` renders as "0.0h ago" (`IDX:3355`).
- A pruner dry run shows as space reclaimed (`IDX:4612-4614,4837`).
- Gap totals describe the full set, but the table on the same tab counts a truncated list (`IDX:3371-3374,3475-3484`).
- "Export Report JSON" exports TRM data under a validation filename, and validation KPIs are hardcoded (`IDX:3759-3785,1129-1196`).
- Finding type and resolution are inferred from title text when precomputed findings are empty (`IDX:3557-3598,3618-3620`).

### R8. Weekly report and category projection not separated

**Redaction.** The auditor found no production caller of `redactSnapshot`, so these gaps are latent until redaction is used. Content survives in:

1. ✔ Sibling category snapshots and their trend summaries (`S:685-687`; `reporting/src/trend-summary.mjs:139-147`).
2. Action rows. ✔ When an action carries its own `categoryId`, all category upserts of one report hit the same row. Origin is part of the version comparison, so each upsert overwrites it and the last category wins (`AC:203-226`; `store:442-491,562-614`). Redacting an earlier category then matches no row. The auditor reports that current artifacts carry `categoryId`.
3. ✔ Action history, which keeps old versions while the row takes the new origin (`store:568-571`).
4. Later weeks, when the compiler carries an action forward itself.
5. Files on disk: `retro-*.json` and `latest-weekly-retro.json`. The main GET serves the latter with no redaction check (✔ `S:2370-2375`), and the mobile service caches it.

✔ Ingestion treats redaction as an error. One redacted category throws inside the category loop, and the catch skips that week's remaining categories (`S:678-690`; `store:572-579`).

**Model**

- `source_id` means producer in one table and action id in another (`reporting/schema/004_action_continuity.sql:5`; `store:525-526,823-826`).
- NULL origins can abort carry-forward when links hold an `evidenceRecord` (`reporting/schema/005_action_redaction.sql:36`; `store:984-990`; `AC:150-152,224-226`).
- An action that names one category as origin throws on the others (`AC:227-229`).
- Redaction state is split across four markers (`store:1125-1171`). The emptied summary adds a fifth.
- A second staleness flag is never reset (`store:789-793,413`).
- Versions other than `1.0` or `current` re-invalidate on every read (`reporting/src/history-adapter.mjs:44-54,93-110`). Current writers do not reach this.
- `TrendRecalculating` is reported although no job starts (`reporting/src/history-adapter.mjs:91,102-110`).
- `insufficient_history` has two definitions (`reporting/src/trend-summary.mjs:152-156`; `reporting/src/history-adapter.mjs:111-131`).
- ✔ The gateway writes snapshots at startup without checking `ICF_WEEKLY_RETRO_WRITER_ENABLED` (`S:666-701`). The documented rollback therefore does not stop this writer (`reporting/src/publication.mjs:11-14`).

**Schema drift**

- Statuses, windows, metric rules, and ISO-week logic have several definitions. `reporting/src/weekly-retro-contract.mjs:290` accepts week `W99`.
- Category keys vary: `id`, `category_id`, and `categoryId` (`reporting/src/snapshot-envelope.mjs:39-115`; `AC:279`).
- The dashboard reads `title || action`, but the latest artifact has `wording`, so every row renders as "Action" (`dash:138`).
- Routing output adds a field its own validator rejects (`reporting/src/routing-telemetry.mjs:2,21,28`).
- `/evidence` and `/categories` return different shapes depending on which server answers (`S:2383-2398`; `RS:56-75`).
- History weeks are objects, but the dashboard joins them as strings (`dash:164`). Its current/previous header labels are swapped (`dash:156,163`).
- Sensitivity is decided by a key-name denylist (`store:348-356`). Dormant.
- A page size of 100 truncates carry-forward (`store:971`). Dormant.
- Actions and routing always return 503 through the default gateway (`RS:60,69,81`).
- A GET can write a snapshot (`RS:111-114`), but not in the default configuration.

### R9. Bots, tasks, skills, and runs have no canonical registry

- ✔ Three buttons point at missing scripts: `storage-pruner-bot.mjs`, `schedule-task-wrapper-TRM-Drive-Sync.ps1` (`S:1268-1269`), and `fix-wiki-frontmatter.mjs` (`S:1289-1291`). The first two exist elsewhere as `C:\dev\scripts\storage-pruner.mjs` and `C:\dev\kb-sync\scripts\schedule-task-wrapper-TRM-Drive-Sync.ps1`.
- ✔ Task identity drops the folder. `run-task` calls `Start-ScheduledTask -TaskName` with no path (`S:1271-1284`), but the tasks sit in subfolders such as `\Ironbots\` and `\KB-SYNC\`. `Get-ScheduledTaskInfo` by bare name failed for all three sampled tasks. The buttons probably fail the same way; no task was started.
- ✔ The API returns `DISPATCHED` as soon as a process spawns (`S:1379-1380`). The client neither requests the recorded job history nor listens for completion events (`IDX:3132,4912-4965`), so these failures look like successes.
- ✔ Pilot invocation requires Node major version 24 (`inventory:81`), while `package.json:12` allows `>=22.5.0`. The auditor reports that the service runs v26.14.0, so pilots return `RUNTIME_UNAVAILABLE`.
- Pilot trust hashes the whole shared manifest (✔ `inventory:93-95`). The auditor found both live files differ from the reviewed digests, so fixing Node alone would expose `SOURCE_DRIFT`. Tests that use the pinned copies cannot detect this.
- Bot lists differ: `package.json:20-27`; `S:1259-1282`; `IDX:4089-4210`. The client's active count is its registry length over itself (`IDX:4504,4513`).
- The pilot contract is restated in the client: `inventory:73,106-114`; `dashboard/toolforge-invocation.mjs:40-121,302-381`.
- Runnability is guessed by regex (`inventory:46`).
- The retro artifact has two producers: `scripts/publish-weekly-retro-artifact.mjs:23-50`; `C:\dev\scripts\compile-weekly-retro.mjs:365-404`.

### R10. Duplicated feeds, dashboards, and documents

- `trm_history` has two homes with opposite precedence: `S:1514-1517` and `S:2425-2440`.
- History views mix today's KPIs with an older date, and a live event reloads today's data while the old date stays selected (`IDX:3303,3383,3732,4938-4939`).
- The client probes seven feed URLs, and eight for history (`IDX:3272-3291,3714-3723`).
- The server lists `.json.gz` history dates that the client never requests (`S:1518-1553`; `IDX:3377-3379`).
- ✔ The mobile snapshot does not refresh itself after its first success (`src/mobile-snapshot.mjs:45`). The auditor reports `source_revision` is always `unknown`, because the report contract rejects `weekKey`.
- `preview-enhanced.html` is a forked dashboard. `operations-manual.html:370-454` names tabs, functions, and routes that do not exist.
- `GAP-01` to `GAP-06` now repeat 29 to 30 times in the feed. Only `target` identifies a gap.
- `graft/.cache/session/*.json` is tracked although `.gitignore` excludes `graft/`. It stores a past session prompt.

## Corrections to the 2026-12-19 audit

- `dash:121-124` does not invent zeros on the normal load path, because strict validation runs first.
- ✔ Action copies under other category keys happen only when an action lacks `categoryId` (`AC:203-206`). The usual leak is the overwritten origin described in R8.
- `factory_health` is no longer unhealthy.
- The client seat comparison is a label only. The server enforces seats.
- The old `S:1034` HEALTHY site is a constant heartbeat, not a missing-feed fallback.

## Suggested fix order

1. Push `fix/ontological-audit-top5` and merge it, then make one repository own `icf/src`. Until then, routine git commands can undo the fix.
2. Check the socket address on every write route.
3. Define one card lifecycle module with statuses, transitions, and gates. Use it in `/approve`, `/promote`, `/stage-pr`, `/run-spike`, `/triage-card`, and the client.
4. Resolve dry-run mode once per request and refuse all writes in that mode.
5. Require a repository match for every PR link, including the `pr_number` fallback.
6. Adopt the toolforge token lock format in ICF.
7. Load targets from `repo-registry.json`, and store the task path with the task name.
8. Replace the fixture fallback and invented defaults with an explicit "unavailable" state.
9. Store each weekly report once, and redact by report rather than by category.

## Not checked

- Live database contents, firewall rules, and the running service's environment.
- Test results during the audit. The Fix phase section has the later results.
- Whether repositories outside icf and toolforge call `bridge`.
- All static HTML in `dashboard/index.html` and `dashboard/preview-enhanced.html`.
