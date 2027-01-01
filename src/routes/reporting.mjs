import { existsSync, readFileSync, readdirSync, promises as fsPromises } from 'node:fs';
import { join, resolve } from 'node:path';
import zlib from 'node:zlib';
import { LocalFileAdapterTransport } from '../adapters/LocalFileAdapterTransport.mjs';
import { createSnapshotStore } from '../../reporting/src/snapshot-store.mjs';
import { createHistoryAdapter } from '../../reporting/src/history-adapter.mjs';
import { CATEGORY_REGISTRY, validateWeeklyRetroReport } from '../../reporting/src/weekly-retro-contract.mjs';
import { weekRange, SUPPORTED_TREND_WINDOWS } from '../../reporting/src/trend-summary.mjs';
import {
  DASHBOARD_DIR,
  DAY_PARAM,
  REPORTING_HISTORY_SOURCE_ID,
  REPORTING_HISTORY_SOURCE_SYSTEM,
  RETRO_PATH,
  TOOLFORGE_ROOT,
  isLoopback,
  trmHistoryDirs
} from './config.mjs';
import { getPullRequests } from './github.mjs';
import { prReferencesCard } from './trm-backlog.mjs';

const TELEMETRY_DIR = resolve(TOOLFORGE_ROOT, 'modules/telemetry');
const COMMIT_CACHE_TTL_MS = 5 * 60_000;

function importTelemetry(file) {
  return import(`file://${resolve(TELEMETRY_DIR, file).replace(/\\/g, '/')}`);
}

function formatLocalDay(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function shiftLocalDay(day, delta) {
  const [y, m, d] = day.split('-').map(Number);
  return formatLocalDay(new Date(y, m - 1, d + delta));
}

export function isoWeekKey(date) {
  const value = new Date(`${date}T00:00:00.000Z`);
  if (Number.isNaN(value.getTime())) return null;
  const thursday = new Date(value);
  thursday.setUTCDate(value.getUTCDate() + 4 - (value.getUTCDay() || 7));
  const yearStart = new Date(Date.UTC(thursday.getUTCFullYear(), 0, 1));
  return `${thursday.getUTCFullYear()}-W${String(Math.ceil((((thursday - yearStart) / 86400000) + 1) / 7)).padStart(2, '0')}`;
}

export function createReportingHistory(options = {}) {
  const reportDirectory = options.reportDirectory || resolve(options.reportPath || RETRO_PATH, '..');
  const databasePath = options.reportingDatabasePath || process.env.ICF_REPORTING_DATABASE_PATH || resolve(reportDirectory, 'snapshots.sqlite');
  const store = options.snapshotStore || createSnapshotStore({ databasePath });
  const sourceSystem = options.reportingSourceSystem || REPORTING_HISTORY_SOURCE_SYSTEM;
  const sourceId = options.reportingSourceId || REPORTING_HISTORY_SOURCE_ID;
  const historyAdapter = options.historyAdapter || createHistoryAdapter({ store, sourceSystem, sourceId });
  const candidates = (existsSync(reportDirectory) ? readdirSync(reportDirectory, { withFileTypes: true }) : [])
    .filter(entry => entry.isFile() && /^retro-.*\.json$/i.test(entry.name))
    .map(entry => resolve(reportDirectory, entry.name))
    .sort();
  const weeks = new Set();
  for (const artifactPath of candidates) {
    try {
      const report = JSON.parse(readFileSync(artifactPath, 'utf8'));
      const validation = validateWeeklyRetroReport(report);
      const weekKey = validation.ok ? isoWeekKey(report.date) : null;
      if (!weekKey) continue;
      weeks.add(weekKey);
      for (const category of CATEGORY_REGISTRY.categories) {
        try {
          store.upsertSnapshot({ sourceSystem, sourceId, weekKey, categoryId: category.id }, { schemaVersion: '1.0', report });
        } catch {
          // One redacted or failing category must not skip the remaining categories for that week.
        }
      }
    } catch {
      // Invalid history stays unavailable; current latest endpoint owns its error semantics.
    }
  }
  for (const toWeek of weeks) {
    for (const category of CATEGORY_REGISTRY.categories) {
      for (const window of SUPPORTED_TREND_WINDOWS) {
        const weeksInWindow = weekRange(toWeek, window);
        const range = { fromWeek: weeksInWindow[0], toWeek, categoryId: category.id };
        // Snapshot inserts, changes and redactions invalidate overlapping windows.
        try {
          const cached = store.getTrendSummary?.({ sourceSystem, sourceId, window, ...range });
          if (cached?.summary && cached.isStale === false) continue;
        } catch (error) {
          // Rebuild unreadable summary JSON from the original snapshots.
          if (!(error instanceof SyntaxError)) throw error;
        }
        historyAdapter.rebuildSummaries(range);
      }
    }
  }
  return { store, historyAdapter, sourceSystem, sourceId };
}

export const createRetroTransport = (filePath) => new LocalFileAdapterTransport({
  filePath,
  parse: (raw) => JSON.parse(raw)
});

export function createReportingRouter({ options, reportingHistory, reportingServer, retroTransport }) {
  const commitCache = new Map();
  let gitAuthor = options.gitAuthor || null;

  async function countCommits(since, until) {
    const key = `${since}|${until}`;
    const cached = commitCache.get(key);
    if (cached && Date.now() - cached.at < COMMIT_CACHE_TTL_MS) return cached.value;

    const { discoverRepos, collectCommitsByDay } = await importTelemetry('git-activity.mjs');
    const repos = options.commitRepos || discoverRepos(resolve(TOOLFORGE_ROOT));
    if (!gitAuthor) {
      const { execFileSync } = await import('node:child_process');
      gitAuthor = execFileSync('git', ['-C', resolve(TOOLFORGE_ROOT), 'config', 'user.name'], { encoding: 'utf8' }).trim();
    }
    const value = await collectCommitsByDay(repos, { since, until, author: gitAuthor });
    commitCache.set(key, { at: Date.now(), value });
    return value;
  }

  return async function handleReportingRoutes(req, res, pathname, reqUrl) {
    if (pathname === '/api/reporting/ironbots' || pathname === '/api/reporting/ironbots/daily') {
      res.setHeader('Content-Type', 'application/json; charset=UTF-8');
      res.setHeader('Access-Control-Allow-Origin', '*');
      try {
        const reporterScript = resolve(TOOLFORGE_ROOT, 'scripts/ironbots-daily-reporter.mjs');
        if (existsSync(reporterScript)) {
          const { aggregateFleetActivity } = await import(`file://${reporterScript.replace(/\\/g, '/')}`);
          const data = await aggregateFleetActivity({ isDryRun: true });
          res.writeHead(200);
          res.end(JSON.stringify({ status: 'SUCCESS', data }));
          return;
        }
        const reportPath = resolve(TOOLFORGE_ROOT, '_status-feed/ironbots_daily_report.json');
        if (existsSync(reportPath)) {
          const data = JSON.parse(readFileSync(reportPath, 'utf8'));
          res.writeHead(200);
          res.end(JSON.stringify({ status: 'SUCCESS', data }));
          return;
        }
        res.writeHead(404);
        res.end(JSON.stringify({ status: 'NOT_FOUND', message: 'Ironbots telemetry unavailable' }));
      } catch (err) {
        res.writeHead(500);
        res.end(JSON.stringify({ status: 'ERROR', error: err.message }));
      }
      return;
    }

    if (pathname === '/api/reporting/meridian' || pathname.startsWith('/api/reporting/meridian/')) {
      res.setHeader('Content-Type', 'application/json; charset=UTF-8');
      res.setHeader('Cache-Control', 'no-store');
      if (!isLoopback(req.socket.remoteAddress)) {
        res.writeHead(403);
        res.end(JSON.stringify({ status: 'FORBIDDEN', error: 'Meridian reports are local-only' }));
        return;
      }
      try {
        const meridian = await importTelemetry('meridian-telemetry.mjs');
        const dbPath = options.meridianDbPath || meridian.DEFAULT_MERIDIAN_DB;
        let data;
        if (pathname === '/api/reporting/meridian') {
          data = meridian.collectMeridianTelemetry(dbPath);
        } else if (pathname === '/api/reporting/meridian/day' || pathname === '/api/reporting/meridian/week') {
          const isDay = pathname.endsWith('/day');
          const day = reqUrl.searchParams.get(isDay ? 'date' : 'end') || formatLocalDay(new Date());
          if (!DAY_PARAM.test(day)) {
            res.writeHead(400);
            res.end(JSON.stringify({ status: 'BAD_REQUEST', error: 'Expected YYYY-MM-DD' }));
            return;
          }
          const commits = await countCommits(isDay ? day : shiftLocalDay(day, -6), day);
          data = isDay
            ? { meridian: meridian.collectMeridianDay(dbPath, day), commits: commits.days[day] || { count: 0, repos: {} } }
            : { meridian: meridian.collectMeridianWeek(dbPath, day), commits };
        } else {
          res.writeHead(404);
          res.end(JSON.stringify({ status: 'NOT_FOUND' }));
          return;
        }
        res.writeHead(200);
        res.end(JSON.stringify({ status: 'SUCCESS', data }));
      } catch (err) {
        res.writeHead(500);
        res.end(JSON.stringify({ status: 'ERROR', error: err.message }));
      }
      return;
    }

    if (pathname === '/api/reporting/trm/ingress' || pathname === '/api/reporting/trm-ingress') {
      res.setHeader('Content-Type', 'application/json; charset=UTF-8');
      res.setHeader('Access-Control-Allow-Origin', '*');
      try {
        const feedPath = resolve(TOOLFORGE_ROOT, '_status-feed/trm_ingress_status.json');
        if (existsSync(feedPath)) {
          const data = JSON.parse(readFileSync(feedPath, 'utf8'));
          res.writeHead(200);
          res.end(JSON.stringify({ status: 'SUCCESS', data }));
          return;
        }
        res.writeHead(200);
        res.end(JSON.stringify({
          status: 'SUCCESS',
          data: {
            status: 'HEALTHY',
            triageQueue: 0,
            completed: 0,
            quarantined: 0,
            harnessPending: 0,
            totalTracked: 0,
            recentCards: []
          }
        }));
      } catch (err) {
        res.writeHead(500);
        res.end(JSON.stringify({ status: 'ERROR', error: err.message }));
      }
      return;
    }

    if (pathname === '/api/reporting/trm/history' || pathname === '/api/reporting/trm-history') {
      res.setHeader('Content-Type', 'application/json; charset=UTF-8');
      res.setHeader('Access-Control-Allow-Origin', '*');
      try {
        const date = reqUrl.searchParams.get('date');
        const dirs = trmHistoryDirs();
        if (!date) {
          const dateSet = new Set();
          for (const d of dirs) {
            if (existsSync(d)) {
              for (const f of readdirSync(d)) {
                const m = f.match(/^(\d{4}-\d{2}-\d{2})\.json(\.gz)?$/);
                if (m) dateSet.add(m[1]);
              }
            }
          }
          const dates = Array.from(dateSet).sort().reverse();
          res.writeHead(200);
          res.end(JSON.stringify({ status: 'SUCCESS', dates }));
          return;
        }
        if (!DAY_PARAM.test(date)) {
          res.writeHead(400);
          res.end(JSON.stringify({ status: 'BAD_REQUEST', error: 'Expected YYYY-MM-DD' }));
          return;
        }
        for (const d of dirs) {
          const jsonPath = join(d, `${date}.json`);
          if (existsSync(jsonPath)) {
            const data = JSON.parse(readFileSync(jsonPath, 'utf8'));
            res.writeHead(200);
            res.end(JSON.stringify(data));
            return;
          }
          const gzPath = join(d, `${date}.json.gz`);
          if (existsSync(gzPath)) {
            const buf = readFileSync(gzPath);
            const unzipped = zlib.gunzipSync(buf).toString('utf8');
            const data = JSON.parse(unzipped);
            res.writeHead(200);
            res.end(JSON.stringify(data));
            return;
          }
        }
        res.writeHead(404);
        res.end(JSON.stringify({ status: 'NOT_FOUND', error: `Snapshot not found: ${date}` }));
      } catch (err) {
        res.writeHead(500);
        res.end(JSON.stringify({ status: 'ERROR', error: err.message }));
      }
      return;
    }

    if (pathname === '/api/reporting/storage-pruner' || pathname === '/api/reporting/storage') {
      res.setHeader('Content-Type', 'application/json; charset=UTF-8');
      res.setHeader('Access-Control-Allow-Origin', '*');
      try {
        const prunerFeed = resolve(TOOLFORGE_ROOT, '_status-feed/storage_pruner_status.json');
        if (existsSync(prunerFeed)) {
          const data = JSON.parse(readFileSync(prunerFeed, 'utf8'));
          res.writeHead(200);
          res.end(JSON.stringify({ status: 'SUCCESS', data }));
          return;
        }
        res.writeHead(200);
        res.end(JSON.stringify({
          status: 'SUCCESS',
          data: {
            status: 'HEALTHY',
            totalFreedFormatted: '0 B',
            totalFreedBytes: 0,
            databasesScanned: 0,
            databaseResults: [],
            telemetryCompactedCount: 0,
            telemetryResults: [],
            harnessTasksPrunedCount: 0,
            harnessResults: []
          }
        }));
      } catch (err) {
        res.writeHead(500);
        res.end(JSON.stringify({ status: 'ERROR', error: err.message }));
      }
      return;
    }

    if (pathname === '/api/reporting/cost-routing' || pathname === '/api/reporting/cost-routing-gateway') {
      res.setHeader('Content-Type', 'application/json; charset=UTF-8');
      res.setHeader('Access-Control-Allow-Origin', '*');
      try {
        const feedPath = resolve(TOOLFORGE_ROOT, '_status-feed/cost_routing_status.json');
        const dashboardFeed = resolve(DASHBOARD_DIR, 'cost_routing_status.json');
        let data = null;
        if (existsSync(feedPath)) {
          data = JSON.parse(readFileSync(feedPath, 'utf8'));
        } else if (existsSync(dashboardFeed)) {
          data = JSON.parse(readFileSync(dashboardFeed, 'utf8'));
        }
        if (data) {
          res.writeHead(200);
          res.end(JSON.stringify({ status: 'SUCCESS', ...data }));
          return;
        }
        res.writeHead(200);
        res.end(JSON.stringify({
          status: 'STANDBY',
          metrics: { totalRequests: 0, totalSavedVsFrontierUsd: 0, totalSpentUsd: 0, qualityEscalations: 0, averageLatencyMs: 0 }
        }));
      } catch (err) {
        res.writeHead(500);
        res.end(JSON.stringify({ status: 'ERROR', error: err.message }));
      }
      return;
    }

    if (pathname === '/api/reporting/mobile-outbox' || pathname === '/api/reporting/outbox') {
      res.setHeader('Content-Type', 'application/json; charset=UTF-8');
      res.setHeader('Access-Control-Allow-Origin', '*');
      try {
        const outboxDirs = [
          resolve(TOOLFORGE_ROOT, 'trm-drive/inbox/outbox'),
          resolve(TOOLFORGE_ROOT, '.trm/inbox/outbox')
        ];
        if (process.env.TRM_GDRIVE_OUTBOX_DIR) {
          outboxDirs.push(resolve(process.env.TRM_GDRIVE_OUTBOX_DIR));
        }
        const rawReceipts = [];
        for (const dir of outboxDirs) {
          try {
            const files = (await fsPromises.readdir(dir)).filter(f => f.endsWith('.json'));
            const fileReads = await Promise.all(files.map(async (file) => {
              try {
                const content = JSON.parse(await fsPromises.readFile(join(dir, file), 'utf8'));
                return {
                  file,
                  ...content
                };
              } catch {
                return null;
              }
            }));
            for (const read of fileReads) {
              if (read) rawReceipts.push(read);
            }
          } catch {}
        }

        // Deduplicate by normalized action_id or intent
        const receiptMap = new Map();
        for (const r of rawReceipts) {
          const raw = r.action_id || r.intent || r.receipt_id || r.file || '';
          const key = raw.replace(/-completed$/, '').replace(/^rcpt-\d+-done-/, '').replace(/^rcpt-\d+-/, '').replace(/^receipt-\d+-/, '').replace(/_/g, '-').toLowerCase().trim();
          if (!key) continue;
          const existing = receiptMap.get(key);
          if (!existing) {
            receiptMap.set(key, r);
          } else {
            const isCompleted = r.status === 'COMPLETED' || existing.status === 'COMPLETED';
            receiptMap.set(key, {
              ...existing,
              ...r,
              issue_url: existing.issue_url || r.issue_url,
              pr_url: existing.pr_url || r.pr_url,
              research_ref: existing.research_ref || r.research_ref,
              status: isCompleted ? 'COMPLETED' : (r.status || existing.status),
              summary: (r.status === 'COMPLETED' && r.summary) ? r.summary : (existing.summary || r.summary)
            });
          }
        }

        const receipts = Array.from(receiptMap.values());
        receipts.sort((a, b) => {
          const aPending = a.status !== 'COMPLETED';
          const bPending = b.status !== 'COMPLETED';
          if (aPending && !bPending) return -1;
          if (!aPending && bPending) return 1;
          const timeA = new Date(a.timestamp || a.completed_at || a.dispatched_at || 0).getTime();
          const timeB = new Date(b.timestamp || b.completed_at || b.dispatched_at || 0).getTime();
          return timeB - timeA;
        });
        const sliced = receipts.slice(0, 40);
        const prs = await getPullRequests();

        for (const r of sliced) {
          if (r.pr_url) continue;
          const matchedPr = prs.find(p => prReferencesCard({ id: r.action_id, issue_url: r.issue_url, pr_branch: r.pr_branch }, p));
          if (matchedPr) {
            r.pr_url = matchedPr.url;
            r.pr_number = matchedPr.number;
            r.pr_title = matchedPr.title;
            r.pr_state = matchedPr.state;
          }
        }
        res.writeHead(200);
        res.end(JSON.stringify({ status: 'SUCCESS', total: receipts.length, count: sliced.length, receipts: sliced }));
      } catch (err) {
        res.writeHead(500);
        res.end(JSON.stringify({ status: 'ERROR', error: err.message }));
      }
      return;
    }

    if (pathname === '/api/reporting/weekly-retro') {
      res.setHeader('Content-Type', 'application/json; charset=UTF-8');
      try {
        const data = await retroTransport.fetch();
        const weekKey = data?.weekKey || (data?.date ? isoWeekKey(data.date) : null);
        if (weekKey && reportingHistory.store.isWeekRedacted?.(weekKey, { sourceSystem: reportingHistory.sourceSystem, sourceId: reportingHistory.sourceId })) {
          res.writeHead(503);
          res.end(JSON.stringify({ status: 'UNAVAILABLE', error: 'Weekly retro report has been redacted' }));
          return;
        }
        res.writeHead(200);
        res.end(JSON.stringify({ status: 'SUCCESS', data }));
      } catch {
        // Fall back to reporting submodule handler if file not on disk
        return reportingServer.emit('request', req, res);
      }
      return;
    }

    if (pathname.startsWith('/api/reporting/weekly-retro/')) {
      const projection = pathname.slice('/api/reporting/weekly-retro/'.length);
      if (['categories', 'evidence', 'actions'].includes(projection)) {
        res.setHeader('Content-Type', 'application/json; charset=UTF-8');
        try {
          const data = await retroTransport.fetch();
          const weekKey = data?.weekKey || (data?.date ? isoWeekKey(data.date) : null);
          if (weekKey && reportingHistory.store.isWeekRedacted?.(weekKey, { sourceSystem: reportingHistory.sourceSystem, sourceId: reportingHistory.sourceId })) {
            res.writeHead(503);
            res.end(JSON.stringify({ status: 'UNAVAILABLE', error: 'Weekly retro report has been redacted' }));
            return;
          }
          res.writeHead(200);
          res.end(JSON.stringify({ status: 'SUCCESS', data: Array.isArray(data[projection]) ? data[projection] : [] }));
          return;
        } catch {
          if (projection === 'categories') {
            res.writeHead(200);
            res.end(JSON.stringify({ status: 'SUCCESS', data: CATEGORY_REGISTRY.categories }));
            return;
          }
          return reportingServer.emit('request', req, res);
        }
      }
    }

    // Delegate all other /api/reporting routes to reporting engine
    return reportingServer.emit('request', req, res);
  };
}
