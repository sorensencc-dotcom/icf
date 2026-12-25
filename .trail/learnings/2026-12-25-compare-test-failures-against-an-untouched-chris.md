---
title: Compare test failures against an untouched base before blaming a change
author: Chris
date: 2026-12-25
branch: fix/async-gh-pr-refresh
id: l-5c2ecdb7
scope: repo
status: active
src: agent
touches:
  - src/server.mjs
  - test/server.test.mjs
  - test/gateway.test.mjs
---

## Decided
Judge `npm test` in `test/gateway.test.mjs` and the other `test/` files by comparing failing test names against an untouched base under the same toolforge tree, because a fresh worktree fails some of them before any change.
## Tried and ruled out
Running the suite in a lone worktree: it has no toolforge tree beside it, so more tests fail. Pointing it at the live dev root was avoided because tests can write there.
## Watch out
Tests write to the toolforge tree they are pointed at, including a tracked database file, so use a throwaway checkout.
In the code: `TOOLFORGE_ROOT` in `src/server.mjs` reads `ICF_TOOLFORGE_ROOT`. Set it to a detached toolforge worktree, then `npm test`. On 2026-12-25 base and branch both failed the same 10 root tests.
