import { renameSync } from 'node:fs';

// Windows refuses to replace a file that another handle still has open
// (EPERM/EACCES/EBUSY), e.g. while the backlog refresh is reading ledger.jsonl.
// The reader closes within milliseconds, so retry briefly before giving up.
const RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

export function replaceFileSync(tmpPath, destPath, { timeoutMs = 2000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let delay = 5;
  for (;;) {
    try {
      renameSync(tmpPath, destPath);
      return;
    } catch (err) {
      if (!RETRY_CODES.has(err.code) || Date.now() >= deadline) throw err;
      const until = Date.now() + delay;
      while (Date.now() < until) {}
      delay = Math.min(delay * 2, 50);
    }
  }
}
