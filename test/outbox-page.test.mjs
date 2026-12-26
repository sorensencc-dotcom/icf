import test from 'node:test';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs/promises';
import { once } from 'node:events';
import { createGatewayServer, getPullRequests } from '../src/server.mjs';

test('outbox matches PRs only for the first 40 receipts after sorting', async t => {
  const pr = { number: 5, headRefName: 'fix/card-41', url: 'https://github.com/a/b/pull/5' };
  t.mock.method(cp, 'execFile', (cmd, args, options, callback) => {
    assert.equal(cmd, 'gh');
    callback(null, JSON.stringify([pr]));
  });
  const prs = await getPullRequests();
  let reads = 0;
  for (const item of prs) {
    Object.defineProperty(item, 'headRefName', { get() { reads++; return pr.headRefName; } });
  }
  const server = createGatewayServer({ historyAdapter: {} });
  t.after(() => server.close());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const files = Array.from({ length: 42 }, (_, i) => i + '.json');
  t.mock.method(fs, 'readdir', async dir => dir.includes('trm-drive') ? files : []);
  t.mock.method(fs, 'readFile', async path => {
    const id = Number(path.match(/(\d+)\.json$/)[1]);
    return JSON.stringify({ action_id: 'card-' + id, timestamp: 1000 + id });
  });
  reads = 0;
  const res = await fetch('http://127.0.0.1:' + server.address().port + '/api/reporting/outbox');
  const body = await res.json();
  assert.equal(body.total, 42);
  assert.equal(body.receipts.length, 40);
  assert.equal(body.receipts[0].pr_url, pr.url);
  assert.equal(body.receipts.at(-1).action_id, 'card-2');
  assert.equal(reads, 1 + 39 * prs.length);
});
