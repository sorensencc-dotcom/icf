import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const INCOMPLETE_LOCK_GRACE_MS = 1_000;

// Tokens of locks held by this process. The payload matches trm-ledger-lock.mjs in
// toolforge, which locks the same ledger and reclaims only locks that carry a token.
const heldTokens = new Map();

function createLockFile(lockPath) {
  const token = randomUUID();
  const fd = fs.openSync(lockPath, 'wx');
  try {
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, time: Date.now(), token }), 'utf8');
  } finally {
    fs.closeSync(fd);
  }
  heldTokens.set(lockPath, token);
}

function processIsAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

function shouldReclaimLock(lockPath) {
  try {
    const owner = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    return !processIsAlive(owner.pid);
  } catch {
    try {
      return Date.now() - fs.statSync(lockPath).mtimeMs >= INCOMPLETE_LOCK_GRACE_MS;
    } catch {
      return true;
    }
  }
}

/**
 * Robust zero-dependency atomic cross-process file lock.
 * Uses atomic 'wx' flag creation. Reclaims a lock only when the owner PID is
 * dead. Does not steal a live lock by mtime/age.
 */

export function acquireDiskLockSync(lockPath, timeoutMs = 5000, _staleAgeMs = 30000) {
  const startTime = Date.now();
  let delay = 10;

  const dir = path.dirname(lockPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  while (Date.now() - startTime < timeoutMs) {
    try {
      createLockFile(lockPath);
      return true;
    } catch (err) {
      if (err.code === 'EEXIST' || err.code === 'EPERM' || err.code === 'EBUSY') {
        if (shouldReclaimLock(lockPath)) {
          try {
            fs.unlinkSync(lockPath);
            continue;
          } catch (_) {}
        }

        const wait = Math.min(delay, 50);
        const sleepTarget = Date.now() + wait;
        while (Date.now() < sleepTarget) {}
        delay = Math.min(delay * 1.5, 50);
      } else {
        throw err;
      }
    }
  }

  throw new Error(`Timeout acquiring disk lock (${timeoutMs}ms): ${lockPath}`);
}

export function releaseDiskLockSync(lockPath) {
  const token = heldTokens.get(lockPath);
  if (!token) return;
  heldTokens.delete(lockPath);
  try {
    if (JSON.parse(fs.readFileSync(lockPath, 'utf8')).token === token) fs.unlinkSync(lockPath);
  } catch (_) {}
}

export function withDiskLockSync(lockPath, fn, timeoutMs = 5000, staleAgeMs = 30000) {
  acquireDiskLockSync(lockPath, timeoutMs, staleAgeMs);
  try {
    return fn();
  } finally {
    releaseDiskLockSync(lockPath);
  }
}

export async function withDiskLock(lockPath, fn, timeoutMs = 5000, _staleAgeMs = 30000) {
  const startTime = Date.now();
  let delay = 10;
  let acquired = false;

  const dir = path.dirname(lockPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  while (Date.now() - startTime < timeoutMs) {
    try {
      createLockFile(lockPath);
      acquired = true;
      break;
    } catch (err) {
      if (err.code === 'EEXIST' || err.code === 'EPERM' || err.code === 'EBUSY') {
        if (shouldReclaimLock(lockPath)) {
          try {
            fs.unlinkSync(lockPath);
            continue;
          } catch (_) {}
        }

        await new Promise((resolve) => setTimeout(resolve, Math.min(delay, 50)));
        delay = Math.min(delay * 1.5, 50);
      } else {
        throw err;
      }
    }
  }

  if (!acquired) throw new Error(`Timeout acquiring disk lock (${timeoutMs}ms): ${lockPath}`);

  try {
    return await fn();
  } finally {
    releaseDiskLockSync(lockPath);
  }
}
