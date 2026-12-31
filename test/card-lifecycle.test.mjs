import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGatewayServer, prReferencesCard, promoteRefusalReason } from '../src/server.mjs';
import { decideApproval } from '../src/approval.mjs';
import { acquireDiskLockSync, releaseDiskLockSync, withDiskLockSync } from '../src/disk-lock.mjs';

process.env.TRM_GDRIVE_ARCHIVE_DIR = join(tmpdir(), 'icf-lifecycle-no-archive');
process.env.TRM_GDRIVE_OUTBOX_DIR = join(tmpdir(), 'icf-lifecycle-no-outbox');
process.env.ICF_REPORTING_DATABASE_PATH ??= join(mkdtempSync(join(tmpdir(), 'icf-lifecycle-db-')), 'snapshots.sqlite');

async function withServer(rows, fn, { host = '127.0.0.1', options = {} } = {}) {
  const inboxDir = mkdtempSync(join(tmpdir(), 'icf-lifecycle-'));
  mkdirSync(join(inboxDir, 'outbox'));
  const ledger = join(inboxDir, 'ledger.jsonl');
  writeFileSync(ledger, rows.map((row) => JSON.stringify(row)).join('\n') + '\n', 'utf8');
  const previous = process.env.TRM_INBOX_DIR;
  process.env.TRM_INBOX_DIR = inboxDir;
  const server = createGatewayServer({ dryRun: true, ...options });
  await new Promise((resolve) => server.listen(0, host, resolve));
  const port = server.address().port;
  const post = (route, body) => fetch(`http://127.0.0.1:${port}/api/reporting/trm-backlog/${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  try {
    await fn({ port, post, readLedger: () => readFileSync(ledger, 'utf8') });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (previous === undefined) delete process.env.TRM_INBOX_DIR; else process.env.TRM_INBOX_DIR = previous;
    rmSync(inboxDir, { recursive: true, force: true });
  }
}

test('a LAN client cannot write by claiming a loopback Host', async (t) => {
  const lan = Object.values(networkInterfaces()).flat().find((entry) => entry.family === 'IPv4' && !entry.internal);
  if (!lan) return t.skip('no LAN interface');
  await withServer([{ id: 'card-lan', status: 'STAGED', priority: 'P3' }], async ({ port, readLedger }) => {
    const before = readLedger();
    const status = await new Promise((resolve, reject) => {
      const req = request({
        host: lan.address, port, method: 'POST', path: '/api/reporting/trm-backlog/triage-card',
        headers: { Host: `localhost:${port}`, 'Content-Type': 'application/json' }
      }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      req.on('error', reject);
      req.end(JSON.stringify({ cardId: 'card-lan', priority: 'P1' }));
    });
    assert.equal(status, 403);
    assert.equal(readLedger(), before);
  }, { host: '0.0.0.0' });
});

test('a caller dry run of approve or run-spike leaves the ledger byte-identical', async () => {
  await withServer([
    { id: 'card-dry-approve', status: 'STAGED', category: 'IMPLEMENT', target: 'sigil', intent: 'dry', body: '## Context\nDry-run approval test\n\n## Acceptance Criteria\n- Verify dry-run approval' },
    { id: 'card-dry-spike', status: 'STAGED', category: 'RESEARCH', target: 'kb-sync', intent: 'dry' }
  ], async ({ post, readLedger }) => {
    const before = readLedger();
    for (const [route, cardId] of [['approve', 'card-dry-approve'], ['run-spike', 'card-dry-spike']]) {
      const res = await post(route, { cardId, dryRun: true });
      assert.equal(res.status, 200, route);
      assert.equal((await res.json()).dryRun, true, route);
      assert.equal(readLedger(), before, route);
    }
  });
});

test('closed cards cannot be approved or promoted', () => {
  for (const status of ['CLOSED', 'CLOSED_NOT_PLANNED', 'SUPPRESSED_CLOSED_ISSUE', 'ARCHIVED']) {
    const row = { id: 'card-closed', status, category: 'IMPLEMENT', target: 'sigil' };
    assert.equal(decideApproval(row, []).status, 409, status);
    assert.equal(promoteRefusalReason({ cardId: row.id, lockRow: row, cardData: row }), `card status is ${status}`);
  }
  for (const status of ['COMPLETED', 'DONE', 'REJECTED', 'FAILED', 'QUARANTINED_INSUFFICIENT_DATA']) {
    assert.equal(decideApproval({ id: 'c', status, category: 'IMPLEMENT', target: 'sigil' }, []).status, 409, status);
  }
  assert.equal(decideApproval({ id: 'c', status: 'HEALED_AND_STAGED', category: 'IMPLEMENT', target: 'sigil' }, []).ok, true);
});

test('an expired promotion reservation does not block approval', () => {
  const card = (promoting_at) => ({ id: 'c', status: 'STAGED', category: 'IMPLEMENT', target: 'sigil', promoting_at });
  assert.equal(decideApproval(card(new Date().toISOString()), []).status, 409);
  assert.equal(decideApproval(card(new Date(Date.now() - 6 * 60_000).toISOString()), []).ok, true);
});

test('an active spike blocks approval and promotion until it expires', async () => {
  const card = (minutesAgo) => ({
    id: 'card-spiking', status: 'STAGED', category: 'IMPLEMENT', target: 'sigil', intent: 'spike race',
    spiking_at: new Date(Date.now() - minutesAgo * 60_000).toISOString()
  });
  await withServer([card(1)], async ({ post, readLedger }) => {
    const before = readLedger();
    const res = await post('promote', { cardId: 'card-spiking', repo: 'sorensencc-dotcom/sigil' });
    assert.equal(res.status, 409);
    assert.match(JSON.stringify(await res.json()), /spike already in progress/);
    assert.equal(readLedger(), before);
  });
  assert.equal(decideApproval(card(1), []).status, 409);
  assert.equal(decideApproval(card(31), []).ok, true);
});

test('triage-card refuses unknown cards and unknown statuses', async () => {
  await withServer([{ id: 'card-known', status: 'STAGED' }], async ({ post, readLedger }) => {
    const before = readLedger();
    assert.equal((await post('triage-card', { cardId: 'card-missing', status: 'STAGED' })).status, 404);
    assert.equal((await post('triage-card', { cardId: 'card-known', status: 'BANANA' })).status, 400);
    assert.equal(readLedger(), before);
  });
});

test('promote refuses a card id that exists nowhere', async () => {
  await withServer([], async ({ post }) => {
    const res = await post('promote', { cardId: 'card-does-not-exist-anywhere', repo: 'sorensencc-dotcom/toolforge' });
    assert.equal(res.status, 404);
  });
});

test('a pull request in another repository never matches by branch or card id', () => {
  const card = { id: 'act-1', pr_branch: 'trm/act-1', issue_url: 'https://github.com/o/a/issues/12' };
  const pr = (repo) => ({ title: 'x', headRefName: 'trm/act-1', url: `https://github.com/${repo}/pull/9` });
  assert.equal(prReferencesCard(card, pr('o/a')), true);
  assert.equal(prReferencesCard(card, pr('o/b')), false);
  assert.equal(prReferencesCard({ id: 'act-1', repo: 'o/a' }, pr('o/b')), false);
});

test('a missing weekly retro is unavailable, never the test fixture', async () => {
  const reportPath = join(tmpdir(), 'icf-no-such-dir', 'latest-weekly-retro.json');
  await withServer([], async ({ port }) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/reporting/weekly-retro`);
    assert.equal(res.status, 503);
  }, { options: { reportPath } });
});

test('a disk lock carries an owner token and is only released by its owner', () => {
  const dir = mkdtempSync(join(tmpdir(), 'icf-lock-'));
  const lockPath = join(dir, 'x.lock');
  try {
    withDiskLockSync(lockPath, () => {
      const owner = JSON.parse(readFileSync(lockPath, 'utf8'));
      assert.equal(owner.pid, process.pid);
      assert.equal(typeof owner.token, 'string');
    });
    assert.equal(existsSync(lockPath), false);
    acquireDiskLockSync(lockPath);
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, time: Date.now(), token: 'someone-else' }), 'utf8');
    releaseDiskLockSync(lockPath);
    assert.equal(existsSync(lockPath), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('action buttons dispatch scripts that exist and tasks with their folder', async () => {
  const cp = (await import('node:child_process')).default;
  const original = cp.spawn;
  const calls = [];
  cp.spawn = (cmd, args) => { calls.push(args); return { pid: 1, on() {}, once() {}, unref() {} }; };
  try {
    await withServer([], async ({ port }) => {
      const run = async (action, target) => {
        const res = await fetch(`http://127.0.0.1:${port}/api/actions/run`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, target })
        });
        assert.equal(res.status, 200, `${action}/${target}`);
        return calls.at(-1);
      };
      const script = (args) => args.find((arg) => /\.(mjs|ps1)$/.test(arg));
      for (const [action, target] of [['run-bot', 'storage-pruner'], ['run-bot', 'trm-drive-sync'], ['autoheal-wiki', 'frontmatter']]) {
        const path = script(await run(action, target));
        assert.ok(existsSync(path), `${path} must exist`);
      }
      assert.match((await run('run-task', 'TRM-Bot')).at(-1), /-TaskPath '\\Ironbots\\' -TaskName 'TRM-Bot'/);
      assert.match((await run('run-task', 'KB-Sync-Ops')).at(-1), /-TaskPath '\\KB-SYNC\\'/);
    });
  } finally {
    cp.spawn = original;
  }
});

test('prReferencesCard matches Closes #N in PR body when repo matches', () => {
  const card = { id: 'act-body', issue_url: 'https://github.com/o/a/issues/42' };
  const pr = { title: 'feat: unrelated title', body: 'Implements thing.\n\nCloses #42\n', headRefName: 'feat/other', url: 'https://github.com/o/a/pull/7' };
  assert.equal(prReferencesCard(card, pr), true);
  assert.equal(prReferencesCard(card, { ...pr, url: 'https://github.com/o/b/pull/7' }), false);
});

test('resolveTargetRepo uses repo-registry aliases and treats trm as non-code', async () => {
  const { resolveTargetRepo } = await import('../src/server.mjs');
  assert.equal(resolveTargetRepo('sigil-repo'), 'sorensencc-dotcom/sigil');
  assert.equal(resolveTargetRepo('kbsync'), 'sorensencc-dotcom/kb-sync');
  assert.equal(resolveTargetRepo('personalos'), 'sorensencc-dotcom/personal-os');
  assert.equal(resolveTargetRepo('rewritemcp'), 'sorensencc-dotcom/rewrite-mcp');
  assert.equal(resolveTargetRepo('trm'), null);
});

test('server dryRun mode on /promote leaves the ledger byte-identical', async () => {
  await withServer([
    { id: 'card-dry-promote', status: 'STAGED', category: 'IMPLEMENT', target: 'sigil', intent: 'dry promote' }
  ], async ({ post, readLedger }) => {
    const before = readLedger();
    const res = await post('promote', { cardId: 'card-dry-promote', repo: 'sorensencc-dotcom/sigil' });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.dryRun, true);
    assert.equal(body.issue_url, null);
    assert.equal(readLedger(), before);
  });
});

test('stage-pr refuses missing, closed, completed, refused, and reserved cards', async () => {
  await withServer([
    { id: 'card-closed', status: 'CLOSED_NOT_PLANNED', target: 'sigil' },
    { id: 'card-completed', status: 'COMPLETED', target: 'sigil' },
    { id: 'card-refused', status: 'REJECTED', target: 'sigil' },
    { id: 'card-spiking', status: 'STAGED', target: 'sigil', spiking_at: new Date().toISOString() },
    { id: 'card-promoting', status: 'STAGED', target: 'sigil', promoting_at: new Date().toISOString() }
  ], async ({ post }) => {
    assert.equal((await post('stage-pr', {})).status, 400);
    assert.equal((await post('stage-pr', { cardId: 'card-missing' })).status, 404);
    for (const cardId of ['card-closed', 'card-completed', 'card-refused', 'card-spiking', 'card-promoting']) {
      assert.equal((await post('stage-pr', { cardId })).status, 409, cardId);
    }
  });
});

test('twin-merge preserves REJECTED/ARCHIVED/DEFERRED over STAGED and retains promoted ID', async () => {
  await withServer([
    { id: 'act-01-twin-rej', status: 'STAGED', target: 'sigil', intent: 'twin' },
    { id: 'act-trm-twin-rej', status: 'REJECTED', target: 'sigil', intent: 'twin' },
    { id: 'act-01-twin-id', status: 'IN_PROGRESS', target: 'sigil', intent: 'twin id' },
    { id: 'act-trm-twin-id', status: 'IN_PROGRESS', target: 'sigil', intent: 'twin id', issue_url: 'https://github.com/sorensencc-dotcom/sigil/issues/99' }
  ], async ({ port }) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/reporting/trm-backlog?refresh=1`);
    assert.equal(res.status, 200);
    const body = await res.json();
    const rej = body.cards.find((c) => c.alias_ids?.includes('act-01-twin-rej'));
    assert.equal(rej.status, 'REJECTED');
    const promoted = body.cards.find((c) => c.alias_ids?.includes('act-01-twin-id'));
    assert.equal(promoted.id, 'act-trm-twin-id');
  });
});

test('batch-triage validates lane, limit, and writer-seat blocks', async () => {
  await withServer([], async ({ post }) => {
    assert.equal((await post('batch-triage', { lane: 'bogus' })).status, 400);
    assert.equal((await post('batch-triage', { limit: 0 })).status, 400);
    assert.equal((await post('batch-triage', { limit: -2 })).status, 400);

    const seat = await post('writer-seat', { repo: 'sigil', holder: 'Claude Code' });
    assert.equal(seat.status, 200);
    const blocked = await post('batch-triage', { lane: 'coding', target: 'sigil', stagePr: true });
    assert.equal(blocked.status, 409);
  });
});

test('withDiskLockSync times out without running fn or deleting a live owner lock', () => {
  const dir = mkdtempSync(join(tmpdir(), 'icf-lock-timeout-'));
  const lockPath = join(dir, 'shared.lock');
  let ran = false;
  try {
    acquireDiskLockSync(lockPath, 1000);
    const owner = readFileSync(lockPath, 'utf8');
    assert.throws(() => withDiskLockSync(lockPath, () => { ran = true; }, 60), /Timeout acquiring/);
    assert.equal(ran, false);
    assert.equal(readFileSync(lockPath, 'utf8'), owner);
  } finally {
    releaseDiskLockSync(lockPath);
    rmSync(dir, { recursive: true, force: true });
  }
});
