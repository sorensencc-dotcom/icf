---
title: Run the slow backlog and gateway test suites one at a time
author: Chris
date: 2026-12-24
branch: fix/ontological-audit-top5
cost: { minutes: 84, tokens: 342654 }
id: l-a414ef39
scope: repo
status: active
src: agent
touches:
  - docs/ontological-audit-2026-12-23.md
  - src/approval.mjs
  - src/server.mjs
  - test/card-lifecycle.test.mjs
  - dashboard/index.html
  - src/card-lifecycle.mjs
  - src/disk-lock.mjs
  - test/trm-backlog-api.test.mjs
  - test/trm-backlog-race.test.mjs
  - test/toolforge-invocation.test.mjs
---

## Decided
Run the slow suites one after another when judging a change. Rerun a failure alone before treating it as a regression.

## Tried and ruled out
Running suites in parallel, and splitting the backlog API suite into two parallel halves. Four tests failed that way and passed alone. The batch triage test takes about three minutes on its own, so a 200 second limit cuts it off under load. The approve test failed in the same half and passed alone; the timed-out test probably disturbed it.

## Watch out
The toolforge pilot tests fail on this machine with or without load, probably because the pilots need Node 24. One of them waits forever unless a per-test timeout is set.

In the code: `node --test --test-timeout=60000 test/toolforge-invocation.test.mjs`; `test/trm-backlog-api.test.mjs`, `test/gateway.test.mjs`, `test/toolforge-skill-command.test.mjs`.
