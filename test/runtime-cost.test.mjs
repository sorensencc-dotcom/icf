import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import cp from 'node:child_process';
import { createSnapshotStore } from '../reporting/src/snapshot-store.mjs';

const root = fs.mkdtempSync(join(tmpdir(), 'icf-runtime-'));
process.env.ICF_TOOLFORGE_ROOT = root;
process.env.TRM_INBOX_DIR = root;
process.env.TRM_GDRIVE_ARCHIVE_DIR = root;
const { createGatewayServer } = await import('../src/server.mjs');
test.before(() => test.mock.method(cp, 'execFile', (cmd, args, opts, done) => done(null, '[]')));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

test('restart reuses current summaries and rebuilds overlapping windows after an edit', t => {
  const fixture = JSON.parse(fs.readFileSync(new URL('../reporting/test/fixtures/valid-report.json', import.meta.url)));
  const store = createSnapshotStore({ databasePath: join(root, 'history.sqlite') });
  t.after(() => store.close());
  const saves = t.mock.method(store, 'saveTrendSummary');
  function report(date, commits) {
    fs.writeFileSync(join(root, 'retro-' + date + '.json'), JSON.stringify({
      ...fixture, date, metrics: { ...fixture.metrics, commits }
    }));
  }
  function restart() {
    saves.mock.resetCalls();
    createGatewayServer({ reportDirectory: root, snapshotStore: store, disableWatcher: true }).close();
    return saves.mock.callCount();
  }
  report('2026-09-14', 4);
  report('2026-09-21', 7);
  assert.equal(restart(), 24);
  assert.equal(restart(), 0);
  report('2026-09-21', 8);
  assert.equal(restart(), 12);
  report('2026-09-14', 5);
  assert.equal(restart(), 24);
});

test('feed watcher skips idle reads and delivers telemetry to subscribers', { timeout: 5000 }, async t => {
  const dir = join(root, '_status-feed');
  fs.mkdirSync(dir);
  const path = join(dir, 'sample.json');
  fs.writeFileSync(path, '{"value":42}');
  let change;
  const watch = t.mock.method(fs, 'watch', (_, callback) => {
    change = callback;
    return { close() {} };
  });
  const reads = t.mock.method(fs, 'readFileSync');
  syncBuiltinESMExports();
  t.after(() => {
    watch.mock.restore();
    reads.mock.restore();
    syncBuiltinESMExports();
  });
  const server = createGatewayServer({ historyAdapter: {} });
  t.after(() => server.close());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const count = () => reads.mock.calls.filter(c => c.arguments[0] === path).length;
  change('change', 'sample.json');
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(count(), 0);
  const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/events');
  const reader = response.body.getReader();
  t.after(() => reader.cancel());
  await reader.read();
  change('change', 'sample.json');
  let body = '';
  while (!body.includes('\n\n')) body += new TextDecoder().decode((await reader.read()).value);
  assert.match(body, /event: telemetry/);
  assert.match(body, /"value":42/);
  assert.equal(count(), 1);
});
