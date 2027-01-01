import cp from 'node:child_process';
import { resolve } from 'node:path';
import {
  TOOLFORGE_ROOT,
  TOOLFORGE_SCRIPTS_ROOT,
  hasJsonContentType,
  hasValidLoopbackHostOrigin,
  isLoopback
} from './config.mjs';
import { clearPrCache } from './github.mjs';
import { buildToolforgeSkillRunner, clearTrailTelemetryCache } from './toolforge.mjs';

const SCHEDULED_TASKS = {
  '\\Ironbots\\': [
    'CI-Watchdog', 'Daemon-Healer', 'Ironbots-Reporter', 'IronLedger-Sentinel', 'KB-Sentinel',
    'Notebook-Ingester', 'Storage-Pruner', 'TRM-Bot', 'TRM-Drive-Sync', 'Watchlist-Miner',
    'Daily-Report-Reconciliation', 'Ecosystem-Guide-Sync'
  ],
  '\\CIC\\': ['CIC-Daily-Status', 'CIC-Mirror-ClaudeMemory'],
  '\\KB-SYNC\\': [
    'KB-Sync-Master-Pipeline', 'KB-Sync-Catchup', 'KB-Sync-Ops', 'KB-Sync-Ops-Audit',
    'KB-Sync-Research', 'KB-Sync-Research-Audit'
  ],
  '\\TRM\\': ['toolforge-trm-sync-treatment'],
  // Not found in Task Scheduler on 2026-12-24.
  '\\': ['IronLedger-Bank-Sync', 'IronLedger-PriceFeed-Sync', 'IronLedger-Receipt-Sync']
};

export function createActionsRouter({ options, toolforgeRoot, toolforgeManifestPath, toolforgeDashboardOrigin, broadcastSseEvent }) {
  // Single-flight job registry and recent history for webhook/action execution
  const activeJobs = new Map();
  const jobHistory = [];
  const MAX_JOB_HISTORY = 50;

  function recordJobHistory(entry) {
    jobHistory.unshift(entry);
    if (jobHistory.length > MAX_JOB_HISTORY) jobHistory.length = MAX_JOB_HISTORY;
  }

  return async function handleActionsRoutes(req, res, pathname) {
    // Action Execution & Cache Clearing Endpoints (Loopback Only)
    if (pathname === '/api/actions/clear-cache') {
      if (!isLoopback(req.socket.remoteAddress)) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=UTF-8' });
        res.end(JSON.stringify({ ok: false, error: 'Forbidden: loopback only' }));
        return true;
      }
      clearPrCache();
      clearTrailTelemetryCache();
      broadcastSseEvent('cache_cleared', { timestamp: new Date().toISOString() });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=UTF-8' });
      res.end(JSON.stringify({ ok: true, cleared: ['prCache', 'telemetry', 'trail'] }));
      return true;
    }

    if (pathname === '/api/actions/status' || pathname === '/api/webhooks/status') {
      if (!isLoopback(req.socket.remoteAddress)) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=UTF-8' });
        res.end(JSON.stringify({ ok: false, error: 'Forbidden: loopback only' }));
        return true;
      }
      if (req.method !== 'GET') {
        res.writeHead(405, { 'Content-Type': 'application/json; charset=UTF-8' });
        res.end(JSON.stringify({ ok: false, error: 'Method Not Allowed' }));
        return true;
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=UTF-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({
        ok: true,
        activeCount: activeJobs.size,
        activeJobs: Array.from(activeJobs.values()),
        recentHistory: jobHistory
      }));
      return true;
    }

    if (pathname === '/api/actions/run' || pathname === '/api/webhooks/trigger') {
      const webhookToken = options.webhookToken ?? process.env.ICF_WEBHOOK_TOKEN;
      const bearerValid = Boolean(webhookToken && req.headers.authorization === `Bearer ${webhookToken}`);
      const loopback = isLoopback(req.socket.remoteAddress);
      if (!loopback && !bearerValid) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=UTF-8' });
        res.end(JSON.stringify({ ok: false, error: 'Forbidden: loopback or valid Bearer token required' }));
        return true;
      }
      if (!bearerValid) {
        if (!hasValidLoopbackHostOrigin(req, toolforgeDashboardOrigin)) {
          res.writeHead(403, { 'Content-Type': 'application/json; charset=UTF-8' });
          res.end(JSON.stringify({ ok: false, error: 'Forbidden: valid loopback Host and Origin required' }));
          return true;
        }
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { 'Content-Type': 'application/json; charset=UTF-8' });
        res.end(JSON.stringify({ ok: false, error: 'Method Not Allowed' }));
        return true;
      }
      if (!hasJsonContentType(req)) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=UTF-8' });
        res.end(JSON.stringify({ ok: false, error: 'Unsupported Content-Type: application/json required' }));
        return true;
      }

      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 65536) {
          res.writeHead(413, { 'Content-Type': 'application/json; charset=UTF-8' });
          res.end(JSON.stringify({ ok: false, error: 'Payload too large' }));
          return true;
        }
      }

      let payload = {};
      try {
        payload = JSON.parse(body || '{}');
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=UTF-8' });
        res.end(JSON.stringify({ ok: false, error: 'Invalid JSON' }));
        return true;
      }

      const action = payload.action || (payload.job ? 'run-bot' : undefined);
      const target = payload.target || payload.job;
      const ACTION_WHITELIST = {
        'run-bot': {
          'kb-sentinel': ['node', [resolve(TOOLFORGE_ROOT, 'scripts/kb-sentinel-bot.mjs')]],
          'notebook-ingester': ['node', [resolve(TOOLFORGE_ROOT, 'scripts/notebook-ingester-bot.mjs')]],
          'trm-bot': ['node', [resolve(TOOLFORGE_SCRIPTS_ROOT, 'trm-bot-runner.mjs')]],
          'watchlist-miner': ['node', [resolve(TOOLFORGE_ROOT, 'scripts/watchlist-miner-bot.mjs')]],
          'daemon-healer': ['node', [resolve(TOOLFORGE_ROOT, 'scripts/daemon-healer-bot.mjs')]],
          'ironledger-sentinel': ['node', [resolve(TOOLFORGE_ROOT, 'scripts/ironledger-sentinel-bot.mjs')]],
          'ci-watchdog': ['node', [resolve(TOOLFORGE_ROOT, 'scripts/ci-watchdog-bot.mjs')]],
          'ironbots-reporter': ['node', [resolve(TOOLFORGE_ROOT, 'scripts/ironbots-daily-reporter.mjs')]],
          'storage-pruner': ['node', [resolve(TOOLFORGE_ROOT, 'scripts/storage-pruner.mjs')]],
          'trm-drive-sync': ['powershell.exe', ['-NoProfile', '-File', resolve(TOOLFORGE_ROOT, 'kb-sync/scripts/schedule-task-wrapper-TRM-Drive-Sync.ps1')]]
        },
        'run-task': (taskName) => {
          // Task Scheduler identity is folder plus name; a bare name only finds root tasks.
          const folder = Object.keys(SCHEDULED_TASKS).find((path) => SCHEDULED_TASKS[path].includes(taskName));
          if (!folder) return null;
          return ['powershell.exe', ['-NoProfile', '-Command', `Start-ScheduledTask -TaskPath '${folder}' -TaskName '${taskName}' -ErrorAction Stop`]];
        },
        'run-skill': (skillName) => {
          return buildToolforgeSkillRunner(skillName, toolforgeManifestPath, toolforgeRoot);
        },
        'validate-wiki': () => ['node', [resolve(TOOLFORGE_ROOT, 'modules/wiki/validate-staging-docs.mjs')]],
        'autoheal-wiki': (subtype) => {
          if (subtype === 'frontmatter') {
            return ['node', [resolve(TOOLFORGE_ROOT, 'modules/wiki/validate-staging-docs.mjs'), '--autoheal', 'wiki']];
          }
          if (subtype === 'hygiene') {
            return ['node', [resolve(TOOLFORGE_ROOT, 'modules/wiki/validate-staging-docs.mjs'), '--fix', 'wiki']];
          }
          return ['node', [resolve(TOOLFORGE_ROOT, 'modules/wiki/autoheal-sweeper.mjs'), '--fix', '--allow-dirty', '--target-dir', 'wiki']];
        }
      };

      let runner = null;
      if (action === 'run-bot') {
        runner = ACTION_WHITELIST['run-bot'] && ACTION_WHITELIST['run-bot'][target];
      } else if (action === 'run-task') {
        runner = ACTION_WHITELIST['run-task'](target);
      } else if (action === 'run-skill') {
        runner = ACTION_WHITELIST['run-skill'](target);
      } else if (action === 'validate-wiki') {
        runner = ACTION_WHITELIST['validate-wiki']();
      } else if (action === 'autoheal-wiki') {
        runner = ACTION_WHITELIST['autoheal-wiki'](target);
      }

      if (!runner) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=UTF-8' });
        res.end(JSON.stringify({ ok: false, error: `Invalid action or target: ${action}/${target}` }));
        return true;
      }

      const jobKey = `${action}:${target || 'default'}`;
      if (activeJobs.has(jobKey) && !payload.force) {
        const active = activeJobs.get(jobKey);
        broadcastSseEvent('action_coalesced', { jobKey, action, target, pid: active.pid, startedAt: active.startedAt, timestamp: new Date().toISOString() });
        res.writeHead(202, { 'Content-Type': 'application/json; charset=UTF-8' });
        res.end(JSON.stringify({ ok: true, action, target, pid: active.pid, startedAt: active.startedAt, status: 'ALREADY_RUNNING', coalesced: true }));
        return true;
      }

      const [cmd, cmdArgs] = runner;
      try {
        const startedAt = new Date().toISOString();
        const proc = cp.spawn(cmd, cmdArgs, {
          cwd: action === 'run-skill' ? toolforgeRoot : resolve(TOOLFORGE_ROOT),
          detached: true,
          stdio: 'ignore'
        });

        const jobRecord = { jobKey, action, target: target || 'default', pid: proc.pid, startedAt, status: 'RUNNING' };
        activeJobs.set(jobKey, jobRecord);

        const finalizeJob = (status, code = null, error = null) => {
          if (activeJobs.get(jobKey) !== jobRecord) return;
          activeJobs.delete(jobKey);
          const completedAt = new Date().toISOString();
          const durationMs = Math.max(0, Date.now() - Date.parse(startedAt));
          const summary = { ...jobRecord, status, exitCode: code, error, completedAt, durationMs };
          recordJobHistory(summary);
          broadcastSseEvent(status === 'COMPLETED' ? 'action_completed' : 'action_error', summary);
          const notifyUrl = options.outboundWebhookUrl ?? process.env.ICF_OUTBOUND_WEBHOOK_URL;
          if (notifyUrl && status !== 'COMPLETED') {
            fetch(notifyUrl, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ text: `[ICF Webhook Broker] Job ${jobKey} failed (status=${status}, exit=${code ?? error})`, job: summary })
            }).catch(() => {});
          }
        };

        proc.on('error', (procErr) => {
          console.error(`[ICF-ACTION-ENGINE] Async execution error for ${action}/${target}:`, procErr.message);
          finalizeJob('FAILED', null, procErr.message);
        });
        if (typeof proc.once === 'function') {
          proc.once('exit', (code, signal) => {
            const succeeded = code === 0 && !signal;
            const errDetail = succeeded
              ? null
              : signal
                ? `Killed by signal ${signal}`
                : `Exit code ${code}`;
            finalizeJob(succeeded ? 'COMPLETED' : 'FAILED', code, errDetail);
          });
        } else {
          activeJobs.delete(jobKey);
        }
        proc.unref();

        broadcastSseEvent('action_dispatched', { action, target, pid: proc.pid, timestamp: startedAt });

        res.writeHead(200, { 'Content-Type': 'application/json; charset=UTF-8' });
        res.end(JSON.stringify({ ok: true, action, target, pid: proc.pid, status: 'DISPATCHED' }));
        return true;
      } catch (err) {
        activeJobs.delete(jobKey);
        res.writeHead(500, { 'Content-Type': 'application/json; charset=UTF-8' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
        return true;
      }
    }

    return false;
  };
}
