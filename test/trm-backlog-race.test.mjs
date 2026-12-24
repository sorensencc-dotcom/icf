import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createGatewayServer } from '../src/server.mjs';
import { withDiskLock, withDiskLockSync } from '../src/disk-lock.mjs';

process.env.TRM_GDRIVE_ARCHIVE_DIR = join(tmpdir(), 'icf-race-no-gdrive-archive');
process.env.TRM_GDRIVE_OUTBOX_DIR = join(tmpdir(), 'icf-race-no-gdrive-outbox');
process.env.ICF_REPORTING_DATABASE_PATH ??= join(mkdtempSync(join(tmpdir(), 'icf-race-db-')), 'snapshots.sqlite');

function setupInbox(rows) {
  const dir = mkdtempSync(join(tmpdir(), 'icf-race-inbox-'));
  mkdirSync(join(dir, 'outbox'), { recursive: true });
  mkdirSync(join(dir, 'completed'), { recursive: true });
  writeFileSync(join(dir, 'ledger.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  return dir;
}

function readLedger(dir) {
  return readFileSync(join(dir, 'ledger.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

function runChild(script) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      cwd: 'C:\\dev\\icf',
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', rejectPromise);
    child.on('close', (code) => {
      if (code !== 0) {
        rejectPromise(new Error(`child exited ${code}: ${stderr || stdout}`));
      } else {
        resolvePromise({ stdout: stdout.trim(), stderr: stderr.trim() });
      }
    });
  });
}

test('dual-process POST /promote serializes on ledger.jsonl.lock and allows at most one promotion', async () => {
  const inboxDir = setupInbox([
    {
      id: 'card-race-promote',
      status: 'STAGED_FOR_TRIAGE',
      target: 'toolforge',
      intent: 'Fix race condition',
      summary: 'Concurrent promote test card with enough context to pass validation.'
    }
  ]);
  const prevInbox = process.env.TRM_INBOX_DIR;
  process.env.TRM_INBOX_DIR = inboxDir;
  const server = createGatewayServer({ mockExternal: true });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const serverUrl = pathToFileURL(resolve('C:\\dev\\icf\\src\\server.mjs')).href;

  try {
    const childPromise = runChild(`
      process.env.TRM_INBOX_DIR = ${JSON.stringify(inboxDir)};
      process.env.TRM_GDRIVE_ARCHIVE_DIR = ${JSON.stringify(process.env.TRM_GDRIVE_ARCHIVE_DIR)};
      process.env.TRM_GDRIVE_OUTBOX_DIR = ${JSON.stringify(process.env.TRM_GDRIVE_OUTBOX_DIR)};
      const { createGatewayServer } = await import(${JSON.stringify(serverUrl)});
      const s = createGatewayServer({ mockExternal: true });
      await new Promise((r) => s.listen(0, '127.0.0.1', r));
      const u = \`http://127.0.0.1:\${s.address().port}/api/reporting/trm-backlog/promote\`;
      const res = await fetch(u, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cardId: 'card-race-promote' })
      });
      console.log(JSON.stringify({ status: res.status, body: await res.json() }));
      await new Promise((r) => s.close(r));
    `);

    const parentRes = await fetch(`${baseUrl}/api/reporting/trm-backlog/promote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cardId: 'card-race-promote' })
    });
    const parentBody = await parentRes.json();
    const childOut = await childPromise;
    const childParsed = JSON.parse(childOut.stdout.split('\n').pop());

    const statuses = [parentRes.status, childParsed.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 409], `Expected [200, 409], got ${JSON.stringify({ parentBody, childParsed })}`);

    const rows = readLedger(inboxDir);
    assert.equal(rows[0].status, 'IN_PROGRESS');
    assert.ok(rows[0].issue_url);
    assert.equal(rows[0].promoting_at, undefined);
  } finally {
    await new Promise((r) => server.close(r));
    if (prevInbox === undefined) delete process.env.TRM_INBOX_DIR;
    else process.env.TRM_INBOX_DIR = prevInbox;
    rmSync(inboxDir, { recursive: true, force: true });
  }
});

test('POST /promote completed-receipt reconciliation holds ledger.jsonl.lock and does not clobber concurrent writes', async () => {
  const inboxDir = setupInbox([
    {
      id: 'card-race-reconcile',
      status: 'STAGED_FOR_TRIAGE',
      target: 'toolforge',
      approved: true,
      promotion_locked: true
    }
  ]);
  writeFileSync(
    join(inboxDir, 'outbox', 'receipt-card-race-reconcile-completed.json'),
    JSON.stringify({ action_id: 'card-race-reconcile', status: 'COMPLETED' }),
    'utf8'
  );
  const prevInbox = process.env.TRM_INBOX_DIR;
  process.env.TRM_INBOX_DIR = inboxDir;
  const server = createGatewayServer({ mockExternal: true });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const lockModuleUrl = pathToFileURL(resolve('C:\\dev\\icf\\src\\disk-lock.mjs')).href;
  const ledgerPath = join(inboxDir, 'ledger.jsonl');

  try {
    // Child acquires ledger.jsonl.lock, sleeps 150ms, and adds concurrent_note before releasing.
    const childPromise = runChild(`
      import { readFileSync, writeFileSync } from 'node:fs';
      const { withDiskLockSync } = await import(${JSON.stringify(lockModuleUrl)});
      const ledgerPath = ${JSON.stringify(ledgerPath)};
      withDiskLockSync(ledgerPath + '.lock', () => {
        const buf = new SharedArrayBuffer(4);
        Atomics.wait(new Int32Array(buf), 0, 0, 150);
        const rows = readFileSync(ledgerPath, 'utf8').trim().split('\\n').map(JSON.parse);
        rows[0].concurrent_note = 'preserved';
        writeFileSync(ledgerPath, rows.map(r => JSON.stringify(r)).join('\\n') + '\\n', 'utf8');
      });
    `);

    await new Promise((r) => setTimeout(r, 40));
    const res = await fetch(`${baseUrl}/api/reporting/trm-backlog/promote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cardId: 'card-race-reconcile' })
    });
    assert.equal(res.status, 409);
    await childPromise;

    const rows = readLedger(inboxDir);
    assert.equal(rows[0].status, 'COMPLETED');
    assert.equal(rows[0].concurrent_note, 'preserved');
  } finally {
    await new Promise((r) => server.close(r));
    if (prevInbox === undefined) delete process.env.TRM_INBOX_DIR;
    else process.env.TRM_INBOX_DIR = prevInbox;
    rmSync(inboxDir, { recursive: true, force: true });
  }
});

test('dual-process POST /approve prevents double approval and respects concurrent writer-seat lock', async () => {
  const inboxDir = setupInbox([
    {
      id: 'card-race-approve',
      status: 'STAGED_FOR_TRIAGE',
      category: 'IMPLEMENT',
      target: 'sigil',
      intent: 'Fix approval race'
    }
  ]);
  const prevInbox = process.env.TRM_INBOX_DIR;
  process.env.TRM_INBOX_DIR = inboxDir;
  const server = createGatewayServer({ mockExternal: true });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const serverUrl = pathToFileURL(resolve('C:\\dev\\icf\\src\\server.mjs')).href;
  const approvalUrl = pathToFileURL(resolve('C:\\dev\\icf\\src\\approval.mjs')).href;

  try {
    // 1. Concurrent writer-seat claim + approve: seat is claimed before approve's decision runs
    const seatChild = runChild(`
      const { writeWriterSeat } = await import(${JSON.stringify(approvalUrl)});
      writeWriterSeat(${JSON.stringify(inboxDir)}, 'sigil', 'Muse');
    `);
    await seatChild;

    // 2. Two concurrent /approve calls across two processes
    const approveChild = runChild(`
      process.env.TRM_INBOX_DIR = ${JSON.stringify(inboxDir)};
      process.env.TRM_GDRIVE_ARCHIVE_DIR = ${JSON.stringify(process.env.TRM_GDRIVE_ARCHIVE_DIR)};
      process.env.TRM_GDRIVE_OUTBOX_DIR = ${JSON.stringify(process.env.TRM_GDRIVE_OUTBOX_DIR)};
      const { createGatewayServer } = await import(${JSON.stringify(serverUrl)});
      const s = createGatewayServer({ mockExternal: true });
      await new Promise((r) => s.listen(0, '127.0.0.1', r));
      const u = \`http://127.0.0.1:\${s.address().port}/api/reporting/trm-backlog/approve\`;
      const res = await fetch(u, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cardId: 'card-race-approve' })
      });
      console.log(JSON.stringify({ status: res.status, body: await res.json() }));
      await new Promise((r) => s.close(r));
    `);

    const parentRes = await fetch(`${baseUrl}/api/reporting/trm-backlog/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cardId: 'card-race-approve' })
    });
    const parentBody = await parentRes.json();
    const childOut = await approveChild;
    const childParsed = JSON.parse(childOut.stdout.split('\n').pop());

    const statuses = [parentRes.status, childParsed.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 409], `Expected [200, 409], got ${JSON.stringify({ parentBody, childParsed })}`);

    const winner = parentRes.status === 200 ? parentBody : childParsed.body;
    assert.equal(winner.blocked_by, 'Muse');
    assert.equal(winner.staged, false);
  } finally {
    await new Promise((r) => server.close(r));
    if (prevInbox === undefined) delete process.env.TRM_INBOX_DIR;
    else process.env.TRM_INBOX_DIR = prevInbox;
    rmSync(inboxDir, { recursive: true, force: true });
  }
});

test('withDiskLock throws on timeout without running fn or deleting live owner lock', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'icf-race-lock-'));
  const lockPath = join(dir, 'shared.lock');
  const lockModuleUrl = pathToFileURL(resolve('C:\\dev\\icf\\src\\disk-lock.mjs')).href;
  let ranWhenTimedOut = false;

  try {
    const childPromise = runChild(`
      const { withDiskLockSync } = await import(${JSON.stringify(lockModuleUrl)});
      withDiskLockSync(${JSON.stringify(lockPath)}, () => {
        const buf = new SharedArrayBuffer(4);
        Atomics.wait(new Int32Array(buf), 0, 0, 250);
      });
    `);

    // Child startup time varies, so wait for the lock itself.
    for (let i = 0; i < 500 && !existsSync(lockPath); i++) await new Promise((r) => setTimeout(r, 10));
    await assert.rejects(
      () => withDiskLock(lockPath, async () => { ranWhenTimedOut = true; }, 60),
      /Timeout acquiring disk lock/
    );
    assert.equal(ranWhenTimedOut, false);
    const owner = JSON.parse(readFileSync(lockPath, 'utf8'));
    assert.ok(owner.pid > 0);
    await childPromise;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dual-process POST /promote reserves non-ledger card and allows at most one promotion', async () => {
  const inboxDir = setupInbox([]);
  writeFileSync(
    join(inboxDir, 'completed', 'card-race-nonledger.json'),
    JSON.stringify({
      id: 'card-race-nonledger',
      status: 'STAGED_FOR_TRIAGE',
      target: 'toolforge',
      intent: 'Fix non-ledger promote race',
      summary: 'Concurrent promote test card stored outside ledger.jsonl.'
    }),
    'utf8'
  );
  const prevInbox = process.env.TRM_INBOX_DIR;
  process.env.TRM_INBOX_DIR = inboxDir;
  const server = createGatewayServer({ mockExternal: true });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const serverUrl = pathToFileURL(resolve('C:\\dev\\icf\\src\\server.mjs')).href;

  try {
    const childPromise = runChild(`
      process.env.TRM_INBOX_DIR = ${JSON.stringify(inboxDir)};
      process.env.TRM_GDRIVE_ARCHIVE_DIR = ${JSON.stringify(process.env.TRM_GDRIVE_ARCHIVE_DIR)};
      process.env.TRM_GDRIVE_OUTBOX_DIR = ${JSON.stringify(process.env.TRM_GDRIVE_OUTBOX_DIR)};
      const { createGatewayServer } = await import(${JSON.stringify(serverUrl)});
      const s = createGatewayServer({ mockExternal: true });
      await new Promise((r) => s.listen(0, '127.0.0.1', r));
      const u = \`http://127.0.0.1:\${s.address().port}/api/reporting/trm-backlog/promote\`;
      const res = await fetch(u, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cardId: 'card-race-nonledger' })
      });
      console.log(JSON.stringify({ status: res.status, body: await res.json() }));
      await new Promise((r) => s.close(r));
    `);

    const parentRes = await fetch(`${baseUrl}/api/reporting/trm-backlog/promote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cardId: 'card-race-nonledger' })
    });
    const parentBody = await parentRes.json();
    const childOut = await childPromise;
    const childParsed = JSON.parse(childOut.stdout.split('\n').pop());

    const statuses = [parentRes.status, childParsed.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 409], `Expected [200, 409], got ${JSON.stringify({ parentBody, childParsed })}`);

    const rows = readLedger(inboxDir);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, 'card-race-nonledger');
    assert.equal(rows[0].status, 'IN_PROGRESS');
    assert.equal(rows[0].promoting_at, undefined);
  } finally {
    await new Promise((r) => server.close(r));
    if (prevInbox === undefined) delete process.env.TRM_INBOX_DIR;
    else process.env.TRM_INBOX_DIR = prevInbox;
    rmSync(inboxDir, { recursive: true, force: true });
  }
});

test('POST /run-spike refuses concurrent in-flight spike and completed cards with 409 under ledger lock', async () => {
  const inboxDir = setupInbox([
    {
      id: 'card-spike-inflight',
      status: 'STAGED_FOR_TRIAGE',
      spiking_at: new Date().toISOString(),
      spiking_pid: 99999
    },
    {
      id: 'card-spike-done',
      status: 'DONE',
      completed_at: new Date().toISOString()
    }
  ]);
  const prevInbox = process.env.TRM_INBOX_DIR;
  process.env.TRM_INBOX_DIR = inboxDir;
  const server = createGatewayServer({ mockExternal: true });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const inflightRes = await fetch(`${baseUrl}/api/reporting/trm-backlog/run-spike`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cardId: 'card-spike-inflight', dryRun: true })
    });
    assert.equal(inflightRes.status, 409);

    const doneRes = await fetch(`${baseUrl}/api/reporting/trm-backlog/run-spike`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cardId: 'card-spike-done', dryRun: true })
    });
    assert.equal(doneRes.status, 409);
  } finally {
    await new Promise((r) => server.close(r));
    if (prevInbox === undefined) delete process.env.TRM_INBOX_DIR;
    else process.env.TRM_INBOX_DIR = prevInbox;
    rmSync(inboxDir, { recursive: true, force: true });
  }
});
