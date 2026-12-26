import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import test from 'node:test';
import {
  CURRENT_METRIC_FIELDS,
  CURRENT_REQUIRED_REPORT_TOP_LEVEL_FIELDS,
  OPTIONAL_PROVENANCE_FIELDS,
  validateWeeklyRetroReport
} from '../src/weekly-retro-contract.mjs';

const FIXTURES = dirname(fileURLToPath(import.meta.url));
const loadJson = async name => JSON.parse(await readFile(join(FIXTURES, 'fixtures', name), 'utf8'));

test('freezes current report field shape and deterministic source values', async () => {
  const report = await loadJson('valid-report.json');
  assert.deepEqual(Object.keys(report), CURRENT_REQUIRED_REPORT_TOP_LEVEL_FIELDS);
  assert.deepEqual(OPTIONAL_PROVENANCE_FIELDS, ['since', 'until', 'base_branch', 'session_focus']);
  assert.deepEqual(Object.keys(report.metrics), CURRENT_METRIC_FIELDS);
  assert.equal(validateWeeklyRetroReport(report).ok, true);
  assert.equal(report.date, '2026-09-13');
  assert.equal(report.window, '7d');
  assert.equal('base_branch' in report, false);
  assert.equal('session_focus' in report, false);
  assert.equal(report.metrics.commits, 37);
  assert.deepEqual(report.version_range, ['2.64.0', '2.66.2']);
});

test('accepts partial report fixture only through explicit partial mode', async () => {
  const report = await loadJson('partial-report.json');
  const strict = validateWeeklyRetroReport(report);
  const partial = validateWeeklyRetroReport(report, { allowPartial: true });
  assert.equal(strict.ok, false);
  assert.ok(strict.missing.includes('authors'));
  assert.equal(partial.ok, true);
  assert.equal(partial.partial, true);
});

test('rejects missing, unknown, and incorrectly typed metrics', async () => {
  const report = await loadJson('valid-report.json');
  delete report.metrics.commits;
  report.metrics.unexpected_metric = 1;
  report.metrics.test_ratio = '20%';
  report.extra_field = true;
  const result = validateWeeklyRetroReport(report);
  assert.equal(result.ok, false);
  assert.ok(result.errors.includes('metrics.commits: is required'));
  assert.ok(result.errors.includes('metrics.unexpected_metric: is not part of the frozen metric contract'));
  assert.ok(result.errors.includes('metrics.test_ratio: must be a number from 0 to 1'));
  assert.ok(result.errors.includes('extra_field: is not part of the frozen current report contract'));
});

test('accepts a null focus_score and rejects an out-of-range one', async () => {
  const report = await loadJson('valid-report.json');
  report.metrics.focus_score = null;
  assert.equal(validateWeeklyRetroReport(report).ok, true);
  report.metrics.focus_score = 1.5;
  const result = validateWeeklyRetroReport(report);
  assert.equal(result.ok, false);
  assert.ok(result.errors.includes('metrics.focus_score: must be a number from 0 to 1 or null'));
});

test('preserves and validates optional canonical provenance fields when present', async () => {
  const report = await loadJson('valid-report.json');
  report.since = '2026-09-06T00:00:00.000Z';
  report.until = '2026-09-13T23:59:59.999Z';
  report.base_branch = 'main';
  report.session_focus = { summary: 'Summary', incidents: [], process_learnings: [] };
  assert.equal(validateWeeklyRetroReport(report).ok, true);

  report.since = 'not-a-timestamp';
  report.base_branch = 42;
  report.session_focus.incidents = ['valid', 9];
  const result = validateWeeklyRetroReport(report);
  assert.equal(result.ok, false);
  assert.ok(result.errors.includes('since: must be an ISO timestamp'));
  assert.ok(result.errors.includes('base_branch: must be a non-empty string'));
  assert.ok(result.errors.includes('session_focus.incidents: must be an array of strings'));
});
