import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getTrailTelemetry, clearTrailTelemetryCache, createGatewayServer } from '../src/server.mjs';

test('getTrailTelemetry returns measured Trail metrics without synthetic floors', () => {
  const root = mkdtempSync(join(tmpdir(), 'icf-trail-empty-'));
  try {
    clearTrailTelemetryCache();
    const empty = getTrailTelemetry(root);
    assert.deepEqual(empty, {
      totalNodes: 0,
      weeklySavedTokens: 0,
      lifetimeSavedTokens: 0,
      activeLearnings: 0,
      costAvoidedClaudeUsd: 0,
      costAvoidedGeminiUsd: 0
    });

    mkdirSync(join(root, '.trail/cache/.graph'), { recursive: true });
    mkdirSync(join(root, '.trail/cache/.cache/session'), { recursive: true });
    mkdirSync(join(root, '.trail/learnings'), { recursive: true });
    writeFileSync(join(root, '.trail/cache/.graph/wiring.json'), JSON.stringify({ meta: { nodeCount: 120 } }));
    writeFileSync(join(root, '.trail/learnings/l1.md'), '# learning');
    writeFileSync(join(root, '.trail/cache/.cache/session/s1.json'), JSON.stringify({ savedTokens: 1000000 }));

    clearTrailTelemetryCache();
    const measured = getTrailTelemetry(root);
    assert.equal(measured.totalNodes, 120);
    assert.equal(measured.activeLearnings, 1);
    assert.equal(measured.lifetimeSavedTokens, 1000000);
    assert.equal(measured.weeklySavedTokens, 1000000);
    assert.equal(measured.costAvoidedClaudeUsd, 3);
    assert.equal(measured.costAvoidedGeminiUsd, 1.25);
  } finally {
    clearTrailTelemetryCache();
    rmSync(root, { recursive: true, force: true });
  }
});

test('createGatewayServer dispatches /api/telemetry/trail with 200', async () => {
  const server = createGatewayServer({
    disableWatcher: true,
    heartbeatIntervalMs: 60000,
    reportingDatabasePath: ':memory:'
  });

  const req = {
    url: '/api/telemetry/trail',
    method: 'GET',
    headers: { host: '127.0.0.1' },
    socket: { remoteAddress: '127.0.0.1' }
  };

  let statusCode = null;
  let headers = {};
  let body = '';

  const res = {
    writeHead(code, h) {
      statusCode = code;
      headers = h;
    },
    setHeader(k, v) {
      headers[k] = v;
    },
    end(data) {
      body = data;
    }
  };

  await server.emit('request', req, res);

  assert.equal(statusCode, 200);
  assert.equal(headers['Content-Type'], 'application/json; charset=UTF-8');
  assert.equal(headers['Cache-Control'], 'no-store');

  const json = JSON.parse(body);
  assert.equal(typeof json.lifetimeSavedTokens, 'number');
  assert.equal(typeof json.totalNodes, 'number');
  assert.ok(json.lifetimeSavedTokens >= 0);
  assert.ok(json.totalNodes >= 0);

  server.close();
});
