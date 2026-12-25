---
title: "A test failure in a spare checkout often means the neighbouring folders are missing, not that the change broke it"
author: Chris
date: 2026-12-25
branch: chore/test-only-exports
id: l-725f5646
scope: repo
status: active
src: agent
touches:
  - test/toolforge-skill-command.test.mjs
  - test/gateway.test.mjs
---

## Decided
Judge a change by running the same tests on the untouched main branch from the same kind of checkout, and give the tests a stand-in root instead of the live one.

## Tried and ruled out
Trusting equal pass and fail counts before and after: a test that stops at an early assertion never reaches the later ones, so an edited check can go unrun.

## Watch out
A whole test file can report as one failure when it cannot load, which hides every case inside it.

In the code: `test/toolforge-skill-command.test.mjs` needs `ICF_TEST_TOOLFORGE_ROOT=C:/dev`. `test/gateway.test.mjs` static checks stop at the TRM history assertion unless `ICF_TOOLFORGE_ROOT` points at a temp folder holding `_status-feed/trm_history/<date>.json`; select that case with `--test-name-pattern="serves static dashboard"`.
