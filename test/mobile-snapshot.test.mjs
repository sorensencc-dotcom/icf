import test from 'node:test';
import assert from 'node:assert/strict';
import { createMobileSnapshotService } from '../src/mobile-snapshot.mjs';

test('createMobileSnapshotService deduplicates concurrent refresh and getSnapshot calls', async () => {
  let readCalls = 0;
  let resolveRead;
  const service = createMobileSnapshotService({
    reportPath: 'unused.json',
    signingKey: 'test-key',
    authToken: 'test-token',
    readReport: () => {
      readCalls++;
      return new Promise((resolve) => {
        resolveRead = resolve;
      });
    }
  });

  const p1 = service.getSnapshot();
  const p2 = service.getSnapshot();
  const p3 = service.refresh();
  assert.equal(readCalls, 1);

  resolveRead({ weekKey: '2026-W50', total: 42 });
  const [s1, s2, s3] = await Promise.all([p1, p2, p3]);
  assert.equal(s1.manifest.source_revision, '2026-W50');
  assert.equal(s2.manifest.source_revision, '2026-W50');
  assert.equal(s3.manifest.source_revision, '2026-W50');
  assert.equal(service.verify(s1), true);

  // Subsequent refresh after completion starts a new read.
  const p4 = service.refresh();
  assert.equal(readCalls, 2);
  resolveRead({ weekKey: '2026-W51', total: 43 });
  const s4 = await p4;
  assert.equal(s4.manifest.source_revision, '2026-W51');
});

test('createMobileSnapshotService refreshes stale snapshots and derives source_revision from report.date', async () => {
  let currentTime = Date.parse('2026-12-24T00:00:00.000Z');
  let readCalls = 0;
  const service = createMobileSnapshotService({
    reportPath: 'unused.json',
    signingKey: 'test-key',
    authToken: 'test-token',
    staleAfterMs: 1000,
    now: () => currentTime,
    readReport: async () => {
      readCalls++;
      return { date: readCalls === 1 ? '2026-09-21' : '2026-09-28', total: readCalls };
    }
  });

  const first = await service.getSnapshot();
  assert.equal(first.manifest.source_revision, '2026-W39');
  assert.equal(first.freshness, 'fresh');

  currentTime += 5000;
  const second = await service.getSnapshot();
  assert.equal(readCalls, 2);
  assert.equal(second.manifest.source_revision, '2026-W40');
  assert.equal(second.freshness, 'fresh');
});
