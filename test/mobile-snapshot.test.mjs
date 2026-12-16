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
