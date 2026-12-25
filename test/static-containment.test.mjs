import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// The served roots are read at import time, so point them at a temp tree first.
const root = mkdtempSync(join(tmpdir(), 'icf-static-root-'));
const outside = mkdtempSync(join(tmpdir(), 'icf-static-outside-'));
process.env.ICF_TOOLFORGE_ROOT = root;
process.env.ICF_REPORTING_DATABASE_PATH = join(outside, 'snapshots.sqlite');

const feed = join(root, '_status-feed');
for (const dir of [join(feed, 'claude-memory'), join(feed, 'backups'), join(feed, 'trm_history')]) mkdirSync(dir, { recursive: true });
writeFileSync(join(outside, 'secret.txt'), 'SECRET');
writeFileSync(join(feed, 'claude-memory', 'note.md'), 'PRIVATE');
writeFileSync(join(feed, 'backups', 'ledger.jsonl.bak'), 'PRIVATE');
writeFileSync(join(feed, 'ci_alerts.json'), '{}');
writeFileSync(join(feed, 'trm_history', '2026-01-02.json'), '{}');

const { createGatewayServer } = await import('../src/server.mjs');

const get = (port, path) => new Promise((resolve, reject) => {
  const req = request({ host: '127.0.0.1', port, path }, (res) => {
    let body = '';
    res.on('data', (chunk) => { body += chunk; });
    res.on('end', () => resolve({ status: res.statusCode, body }));
  });
  req.on('error', reject);
  req.end();
});

test('static handler stays inside its served directories', async (t) => {
  const server = createGatewayServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    for (const dir of [root, outside]) {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* sqlite may still be open */ }
    }
  });

  const secret = join(outside, 'secret.txt').replace(/\\/g, '/');
  for (const prefix of ['/', '/dashboard/', '/modules/wiki/', '/_status-feed/', '/wiki/']) {
    await t.test(`absolute path after ${prefix}`, async () => {
      const res = await get(port, `${prefix}${secret}`);
      assert.equal(res.status, 404);
      assert.ok(!res.body.includes('SECRET'));
    });
  }

  for (const path of ['/_status-feed/claude-memory/note.md', '/_status-feed/backups/ledger.jsonl.bak']) {
    await t.test(`private feed file ${path}`, async () => {
      assert.equal((await get(port, path)).status, 404);
    });
  }

  for (const path of ['/_status-feed/ci_alerts.json', '/_status-feed/trm_history/2026-01-02.json', '/index.html', '/dashboard/toolforge-invocation.mjs']) {
    await t.test(`still serves ${path}`, async () => {
      assert.equal((await get(port, path)).status, 200);
    });
  }
});
