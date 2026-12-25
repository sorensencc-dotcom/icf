import test from 'node:test';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildTrmBacklogCards, createGatewayServer, getPullRequests } from '../src/server.mjs';

const originalExecFile = cp.execFile;
const originalExecFileSync = cp.execFileSync;
const originalDateNow = Date.now;

// Each `gh pr list` call is held here until the test answers it.
let ghCalls = [];
let mockTime = originalDateNow();

const repoOf = (args) => args[args.indexOf('--repo') + 1];
const prFor = (repo, number, state = 'OPEN') => ({ number, title: `PR ${number}`, state, url: `https://github.com/${repo}/pull/${number}` });
const answer = (calls, number, state) => {
  for (const call of calls) call.callback(null, JSON.stringify([prFor(call.repo, number, state)]), '');
};
const expireCache = () => { mockTime += 120_000; };
const numbers = (prs) => prs.map((pr) => pr.number).sort();

test.before(() => {
  Date.now = () => mockTime;
  cp.execFile = (file, args, options, callback) => {
    if (file !== 'gh') return originalExecFile(file, args, options, callback);
    ghCalls.push({ repo: repoOf(args), callback });
  };
  cp.execFileSync = (file, ...rest) => {
    assert.notEqual(file, 'gh', 'gh must not run synchronously');
    return originalExecFileSync(file, ...rest);
  };
});

test.after(() => {
  cp.execFile = originalExecFile;
  cp.execFileSync = originalExecFileSync;
  Date.now = originalDateNow;
});

test('a backlog built before the first fetch finishes still shows the merged PR', async () => {
  const inbox = mkdtempSync(join(tmpdir(), 'icf-pr-'));
  try {
    const url = 'https://github.com/sorensencc-dotcom/toolforge/pull/7';
    writeFileSync(join(inbox, 'ledger.jsonl'), `${JSON.stringify({ id: 'act-cold-start', status: 'STAGED', pr_url: url })}\n`);

    const building = buildTrmBacklogCards(inbox);
    answer(ghCalls, 7, 'MERGED');
    const card = (await building).find((item) => item.id === 'act-cold-start');

    assert.equal(card.pr_state, 'MERGED');
    assert.equal(card.status, 'COMPLETED');
  } finally {
    rmSync(inbox, { recursive: true, force: true });
  }
});

test('a slow gh delays neither server creation nor another request', async () => {
  expireCache();
  ghCalls = [];
  const server = createGatewayServer({ historyAdapter: {}, disableWatcher: true });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const other = await fetch(`${base}/api/actions/status`, { signal: AbortSignal.timeout(5000) });
    assert.equal(other.status, 200);
    assert.equal(ghCalls.length, 2, 'both repos are fetched in parallel');
  } finally {
    answer(ghCalls, 8);
    await new Promise((done) => server.close(done));
  }
});

test('a stale cache answers at once and refreshes once in the background', async () => {
  await getPullRequests();
  expireCache();
  ghCalls = [];

  assert.deepEqual(numbers(await getPullRequests()), [8, 8]);
  await getPullRequests();
  assert.equal(ghCalls.length, 2, 'one refresh in flight, not one per caller');

  answer(ghCalls, 9);
  await new Promise(setImmediate);
  assert.deepEqual(numbers(await getPullRequests()), [9, 9]);
});

test('a repo whose fetch fails keeps its previous PRs', async () => {
  expireCache();
  ghCalls = [];
  await getPullRequests();

  const [failing, healthy] = ghCalls;
  failing.callback(new Error('gh timed out'), '', '');
  answer([healthy], 10);
  await new Promise(setImmediate);

  const byRepo = Object.fromEntries((await getPullRequests()).map((pr) => [pr.url.split('/pull/')[0], pr.number]));
  assert.equal(byRepo[`https://github.com/${failing.repo}`], 9);
  assert.equal(byRepo[`https://github.com/${healthy.repo}`], 10);
});

test('a cache older than the stale limit waits for fresh PRs', async () => {
  mockTime += 10 * 60_000;
  ghCalls = [];
  let settled = false;
  const pending = getPullRequests().then((prs) => { settled = true; return prs; });
  await new Promise(setImmediate);
  assert.equal(settled, false, 'answered with PRs from before the idle gap');

  answer(ghCalls, 11);
  assert.deepEqual(numbers(await pending), [11, 11]);
});
