# ICF ontological audit (Hunt), 2026-12-19

Scope: `C:\dev\icf`, working tree. No code changed. Four read-only auditors (server core, toolforge/backend, reporting, dashboard); findings traced from source, no code run.
**✔** = re-read against source by the orchestrator. Unmarked = auditor report, not re-verified.

Short paths: `S` = `src/server.mjs`, `IDX` = `dashboard/index.html`, `store` = `reporting/src/snapshot-store.mjs`, `toolforge/` paths are relative to `C:\dev`.

## Fix first

1. ✔ `src/disk-lock.mjs` (and `src/backend/`) untracked in icf, but `S:20` and `src/approval.mjs:4` import it. A fresh clone cannot load the server.
2. ✔ Dry-run `/promote` writes a mock `issue_url` and `status='IN_PROGRESS'` into the live ledger (`S` promote handler, ledger rewrite after `isDryRun`). Later real promotion is refused as already promoted.
3. ✔ PR match regex makes `closes|fixes|resolves` optional, so any `#N` or slug substring in a title links a PR; `MERGED` then forces `COMPLETED` (`S:383-425`).
4. ✔ A user-supplied body (`hasUserProvidedBody`) skips approval-lock, fetch-failed, REJECTED/FAILED and rejection-receipt gates (`S:854-865`, `S:2013-2017`).
5. Redaction leaves content behind: ✔ `trend-summary.mjs:139-171` embeds full snapshots in week records; ✔ `store:1094-1103` persists them; `redactSnapshot` (`store:1147-1159`) only marks summaries stale.

## Root issues, by blast radius

Each root ends with "Other sites": auditor-reported, not re-verified.

### R1. No single owner of ICF code (split source of truth)
- ✔ `server.mjs`, `approval.mjs`, `priority-index.mjs` tracked by both icf.git and the `C:\dev` toolforge checkout (`icf/src/...`). `disk-lock.mjs` and `backend/pr-staging-bridge.ts` tracked only in toolforge: the lock primitive lives in the other repo. Third copy in `C:\dev\toolforge\icf\src`, which cannot load (missing modules).
- Live chain: NSSM `KB-Sync-Dashboard-Server` → `kb-sync\server.mjs:1` → `icf/src/server.mjs`, host `0.0.0.0` (`kb-sync\server.mjs:4`). Auth on write routes was not audited.
- Two-way coupling: `S:147` `TOOLFORGE_ROOT`; `package.json:20-28` runs `../scripts`, `../tests`; `toolforge-skill-command.mjs:3` hardcodes `C:\dev`.
- Launchers disagree on host/port: `scripts/ensure-dashboard-server.ps1:4-41` (8080, can kill the NSSM server), `register-dashboard-server-task.ps1:7,31,42` (8081, not S4U/Highest).

Other sites:
- Node 24 required (`toolforge-inventory.mjs:81`) vs `>=22.5.0` (`package.json:11-13`).

### R2. No canonical card identity
- `S:102-111` `canonicalCardSlug` strips domain prefixes, merging distinct cards; same logic gates promotion (`S:829-849`). `alias_ids` never read by write routes.
- PR linkage guessed by title (`S:383-425`, again `S:1689-1759`); PR list only toolforge + sigil, limit 25 (`S:68,77`), cross-repo number collisions.
- Substring file match: `S:906`, `pr-staging-bridge.ts:293` (`ACT-1` loads `ACT-10`).
- Duplicate ledger rows: last wins (`S:250,1917,2027,2392`), first wins (`S:2283`), all mutated (`S:1846,2213`).
- Dates parsed from ids in four places (`S:364-376`, `priority-index.mjs:34-52`, `IDX:5173-5186,5310-5325`).

### R3. No single card store or lifecycle
- State spread over `ledger.jsonl`, four harness dirs, two outboxes, inbox/completed, a G: archive (`S:264-338,886`); precedence flips between routes (`S:313-315` vs `S:2032-2035`).
- Board shows cards write routes cannot mutate. `/triage-card` returns SUCCESS for unknown id (`S:1863-1865`). Harness-only card can be promoted repeatedly (`S:2075,2213-2233`).
- Status is an open string: separate sets at `S:185-188,322,351,355,428-435,836`, `priority-index.mjs:27-28`, `IDX:5090-5092,5231-5251,5303-5309,5376-5383`. `/run-spike` writes `DONE`, others test `COMPLETED`. Any `body.status` accepted (`S:1848`).
- `promoting_at` expires in promote but not approve (`approval.mjs:87`): crashed promote blocks approval.
- Gates differ across `/approve`, `/promote`, `/stage-pr`, and `pr-staging-bridge.ts` (own lock domain, `:76`; no production caller found; creates PR with no commit/push, `:360-371`; fabricated PR number `1`, `:205`).

Other sites:
- Receipts defined twice (`S:176-238` vs `S:1635-1684`).
- `/approve` emits `action.promoted` (`S:1977`); `/stage-pr` has no writer-seat check under lock (`S:2396`).

### R4. Repo / target / domain conflated
- `DEFAULT_REPO_MAP` `S:516-537`, `NON_CODE_TARGETS` `S:539-547` (overlap), PR list `S:68`, `SEAT_REPOS` `approval.mjs:7`, prefix regex `S:107`; copies at `IDX:5427-5468,5642-5657,5771-5789`.
- Client guesses repo by keyword, defaults toolforge (`IDX:5449-5468`); seat lock compares `seat.repo` to `card.target` (`IDX:5334`).
- `directiveOf` substring-matches free text (`priority-index.mjs:23-31`), so prose mentioning "research" blocks approval; reimplemented at `IDX:5152-5206`.

### R5. Telemetry synthesized and shown as live
- ✔ `S:612-661`: 7173 nodes, 83 learnings, 4152151 tokens default, weekly floor 275048.
- Missing feeds report HEALTHY (`S:1034,1493-1505,1580-1594`).
- `IDX:856-1050,2664-2680,3080-3112,3914-3920` hardcoded cards/tables/runs; `factory_health` and `pipeline_alerts` ignored (feed currently unhealthy).
- Fallbacks invent health: `IDX:4504-4681`, `IDX:3856-3868`, `pr_state || 'MERGED'` (`IDX:4760,5369`).
- Report data default is a test fixture (`reporting/src/server.mjs:16,124`); routes built without stores return 503.

### R6. Weekly report vs category projection not separated (reporting)
- Full report stored per category (`reporting/src/server.mjs:33-42`); actions copied under other category keys (`action-continuity.mjs:220-281`), so redaction misses copies.
- `source_id` means producer in one table, action id in another (`004_action_continuity.sql:19`, `store:526,823-862`).
- Pre-v5 rows have NULL origin (`005:34-36`): carry-forward can abort the transaction (`store:984-990`, `action-continuity.mjs:150-152`).
- ✔ Non-`1.0`/`current` version re-invalidates summaries on every read (`history-adapter.mjs:44-54,93-94`): stuck `TrendRecalculating`.
- Enums, windows, metric rules, ISO-week math each defined several times (`action-continuity.mjs:3-10` vs SQL; `weekly-retro-contract.mjs:85-141,274-275` vs `category-contract.mjs:67-306`).
- Multi-key probing with synthetic `legacy` identity (`snapshot-envelope.mjs:39-111`).

Other sites:
- Redaction state split four ways: redaction row, NULL envelope, `is_redacted`, `status='abandoned'` (`store:1126-1147`).
- `projectStringRecord` decides sensitivity by key-name regex denylist (`store:348-356`).
- Second staleness flag set, never reset (`store:789-793,413`).
- Routing facts fail to round-trip (`routing-telemetry.mjs:2,21,27-28`).
- GET writes a snapshot ungated (`reporting/src/server.mjs:111-114`).

### R7. Bot and skill registries split
- Bots: `package.json:20-27`, `C:\dev\package.json`, `S:1262-1302`, `IDX:4089-4210`.
- ✔ Run buttons point at missing scripts: `scripts/storage-pruner-bot.mjs` and `scripts/schedule-task-wrapper-TRM-Drive-Sync.ps1` (`S:1272-1273`).
- Skill id is `id || name`; runnability guessed by regex (`toolforge-inventory.mjs:21-55`); TypeScript runnable in one resolver, not in `toolforge-skill-command.mjs:46-64`.
- Pilot contract copied across `toolforge-inventory.mjs:73-111` and `dashboard/toolforge-invocation.mjs:40-121,302-381`.

Other sites:
- Retro artifact has two producers (`scripts/publish-weekly-retro-artifact.mjs:23-50` vs `../scripts/compile-weekly-retro.mjs:365-392`).

### R8. Duplicated feeds, dashboards, docs
- `dashboard/daily_status.json` = `_status-feed` copy, 858 KB mixed concerns; client probes 7 URLs (`IDX:3272-3280`).
- `trm_history` in two homes with opposite precedence (`S:1518-1521` vs `S:2493-2496`).
- `preview-enhanced.html` is a forked dashboard; `operations-manual.html:381-454` names tabs and functions that do not exist.
- GAP ids repeat 11-13 times; only `target` is unique.
- `mobile-snapshot.mjs:30,44-45` likely `source_revision='unknown'`, never refreshes.
- `disk-lock.mjs:73-127` releases without ownership check; `withDiskLock` can run unlocked after timeout.

Other sites:
- `reporting/weekly-reporting-dashboard.mjs:121-124` `?? 0` invents zeros; current/previous labels swapped (`:156-163`).
- `.json.gz` history dates can be listed by server, client never calls the list endpoint.
