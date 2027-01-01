import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readToolforgeInventory, TOOLFORGE_PILOTS, toolforgeHttpFailure } from '../toolforge-inventory.mjs';
import { TOOLFORGE_MANIFEST, TOOLFORGE_ROOT, isLoopback } from './config.mjs';

export function buildToolforgeSkillRunner(target, manifestPath = TOOLFORGE_MANIFEST, toolforgeRoot = TOOLFORGE_ROOT) {
  try {
    const skill = readToolforgeInventory(manifestPath, toolforgeRoot).skills.find(skill => skill.id === target || skill.name === target);
    return skill?.runnable ? skill.runner : null;
  } catch {
    return null;
  }
}

let trailTelemetryCache = { timestamp: 0, data: null };
export const TRAIL_CACHE_TTL_MS = 30_000;

export function clearTrailTelemetryCache() {
  trailTelemetryCache = { timestamp: 0, data: null };
}

export function getTrailTelemetry(toolforgeRoot = TOOLFORGE_ROOT) {
  const now = Date.now();
  if (trailTelemetryCache.data && (now - trailTelemetryCache.timestamp < TRAIL_CACHE_TTL_MS)) {
    return trailTelemetryCache.data;
  }

  const trailDir = resolve(toolforgeRoot, '.trail');
  const cacheDir = resolve(trailDir, 'cache/.cache');
  const sessionDir = resolve(cacheDir, 'session');
  const learningsDir = resolve(trailDir, 'learnings');
  const wiringFile = resolve(trailDir, 'cache/.graph/wiring.json');
  const statsFile = resolve(cacheDir, 'stats.json');

  let totalNodes = 0;
  let activeLearnings = 0;
  let lifetimeSavedTokens = 0;
  let weeklySavedTokens = 0;
  const sevenDaysAgo = now - 7 * 24 * 60 * 60 * 1000;

  if (existsSync(wiringFile)) {
    try {
      const wiring = JSON.parse(readFileSync(wiringFile, 'utf8'));
      if (wiring.meta?.nodeCount) totalNodes = wiring.meta.nodeCount;
    } catch {}
  } else if (existsSync(statsFile)) {
    try {
      const stats = JSON.parse(readFileSync(statsFile, 'utf8'));
      totalNodes = stats.totalCount || stats.nodeCount || 0;
    } catch {}
  }

  if (existsSync(learningsDir)) {
    try {
      activeLearnings = readdirSync(learningsDir).filter(f => !f.startsWith('.')).length;
    } catch {}
  }

  if (existsSync(sessionDir)) {
    try {
      const files = readdirSync(sessionDir);
      for (const f of files) {
        if (!f.endsWith('.json')) continue;
        const p = join(sessionDir, f);
        try {
          const st = statSync(p);
          const data = JSON.parse(readFileSync(p, 'utf8'));
          const saved = Number(data.savedTokens) || 0;
          lifetimeSavedTokens += saved;
          if (st.mtimeMs >= sevenDaysAgo) {
            weeklySavedTokens += saved;
          }
        } catch {}
      }
    } catch {}
  }

  const costAvoidedClaudeUsd = Math.floor((lifetimeSavedTokens / 1_000_000) * 3.00 * 100) / 100;
  const costAvoidedGeminiUsd = Math.floor((lifetimeSavedTokens / 1_000_000) * 1.25 * 100) / 100;

  const result = {
    totalNodes,
    weeklySavedTokens,
    lifetimeSavedTokens,
    activeLearnings,
    costAvoidedClaudeUsd,
    costAvoidedGeminiUsd
  };

  trailTelemetryCache = { timestamp: now, data: result };
  return result;
}

function readToolforgeBody(req) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = [];
    let bytes = 0;
    const cleanup = () => {
      req.removeListener('data', data);
      req.removeListener('end', end);
      req.removeListener('error', error);
      req.removeListener('aborted', aborted);
    };
    const fail = code => { cleanup(); rejectPromise(Object.assign(new Error('body'), { code })); };
    const data = chunk => {
      bytes += chunk.length;
      if (bytes > 65536) { fail('PAYLOAD_TOO_LARGE'); req.resume(); return; }
      chunks.push(chunk);
    };
    const end = () => { cleanup(); resolvePromise(Buffer.concat(chunks)); };
    const error = () => fail('HTTP_STREAM_FAILED');
    const aborted = () => fail('CANCELLED');
    req.on('data', data);
    req.on('end', end);
    req.on('error', error);
    req.on('aborted', aborted);
  });
}

export async function handleToolforgeRoutes(req, res, pathname, { toolforgeRoot, toolforgeManifestPath, toolforgeInvocation, toolforgeDashboardOrigin }) {
  if (pathname === '/api/toolforge/invoke') {
    const controller = new AbortController();
    const disconnected = () => { if (!res.writableEnded) controller.abort(); };
    const incomplete = () => { if (!req.complete) controller.abort(); };
    res.on('close', disconnected);
    req.on('close', incomplete);
    const send = value => {
      if (res.destroyed || controller.signal.aborted) return;
      const code = value.error?.code;
      const status = value.state === 'completed' ? 200 : code === 'FORBIDDEN' ? 403 : code === 'METHOD_NOT_ALLOWED' ? 405 :
        code === 'PAYLOAD_TOO_LARGE' ? 413 : code === 'BUSY' ? 429 : value.state === 'unavailable' ? 503 :
        value.state === 'timed_out' ? 504 : value.state === 'rejected' ? 400 : 500;
      res.writeHead(status, { 'Content-Type': 'application/json; charset=UTF-8', 'Cache-Control': 'no-store',
        ...(status === 405 ? { Allow: 'POST' } : {}) });
      res.end(JSON.stringify(value));
    };
    try {
      if (!isLoopback(req.socket.remoteAddress) || req.headers.origin !== toolforgeDashboardOrigin) {
        send(toolforgeHttpFailure(null, 'FORBIDDEN')); return true;
      }
      if (req.method !== 'POST') { send(toolforgeHttpFailure(null, 'METHOD_NOT_ALLOWED')); return true; }
      if (!/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?\s*$/i.test(req.headers['content-type'] || '') ||
          (req.headers['content-encoding'] && req.headers['content-encoding'] !== 'identity')) {
        send(toolforgeHttpFailure(null, 'UNSUPPORTED_CONTENT_TYPE')); return true;
      }
      let body;
      try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await readToolforgeBody(req))); }
      catch (cause) {
        send(toolforgeHttpFailure(null, cause.code === 'PAYLOAD_TOO_LARGE' ? cause.code : cause.code === 'HTTP_STREAM_FAILED' ? 'WORKER_FAILED' : 'INVALID_JSON', cause.code === 'HTTP_STREAM_FAILED' ? 'failed' : 'rejected'));
        return true;
      }
      if (!body || Array.isArray(body) || typeof body !== 'object' || Object.keys(body).length !== 2 ||
          !Object.hasOwn(body, 'skillId') || !Object.hasOwn(body, 'input')) {
        send(toolforgeHttpFailure(null, 'INVALID_INPUT')); return true;
      }
      if (!TOOLFORGE_PILOTS.includes(body.skillId)) { send(toolforgeHttpFailure(null, 'INVALID_TARGET')); return true; }
      if (!body.input || typeof body.input !== 'object' || Array.isArray(body.input)) {
        send(toolforgeHttpFailure(body.skillId, 'INVALID_INPUT')); return true;
      }
      send(await toolforgeInvocation.invokeSkill(body.skillId, body.input, { signal: controller.signal }));
    } catch {
      send(toolforgeHttpFailure(null, 'WORKER_FAILED', 'failed'));
    } finally {
      res.removeListener('close', disconnected);
      req.removeListener('close', incomplete);
      req.resume();
    }
    return true;
  }

  if (pathname === '/api/toolforge/skills') {
    res.setHeader('Content-Type', 'application/json; charset=UTF-8');
    res.setHeader('Cache-Control', 'no-store');
    try {
      const metadata = Object.fromEntries(await Promise.all(TOOLFORGE_PILOTS.map(async id => [id, await toolforgeInvocation.inspectInvocation(id)])));
      const inventory = readToolforgeInventory(toolforgeManifestPath, toolforgeRoot, metadata);
      res.writeHead(200);
      res.end(JSON.stringify(inventory));
    } catch {
      res.writeHead(503);
      res.end(JSON.stringify({ skills: [], error: 'Toolforge inventory unavailable' }));
    }
    return true;
  }

  if (pathname === '/api/telemetry/trail') {
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=UTF-8',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*'
    });
    res.end(JSON.stringify(getTrailTelemetry(toolforgeRoot)));
    return true;
  }

  return false;
}
