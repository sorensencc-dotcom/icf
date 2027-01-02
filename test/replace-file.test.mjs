import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { replaceFileSync } from '../src/replace-file.mjs';

test('replaceFileSync replaces the destination and fails fast on errors it does not retry', () => {
  const dir = mkdtempSync(join(tmpdir(), 'icf-replace-'));
  try {
    const dest = join(dir, 'ledger.jsonl');
    const tmp = join(dir, 'ledger.jsonl.tmp');
    writeFileSync(dest, 'old\n');
    writeFileSync(tmp, 'new\n');
    replaceFileSync(tmp, dest);
    assert.equal(readFileSync(dest, 'utf8'), 'new\n');

    const started = Date.now();
    assert.throws(() => replaceFileSync(join(dir, 'missing.tmp'), dest), { code: 'ENOENT' });
    assert.ok(Date.now() - started < 500);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
