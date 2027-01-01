import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, watch, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { createToolforgeInvocationConsumer, toolforgeHttpFailure } from './toolforge-inventory.mjs';
import { createReportingServer } from '../reporting/src/server.mjs';
import { createMobileSnapshotService } from './mobile-snapshot.mjs';

import {
  HOST,
  PORT,
  RETRO_PATH,
  ROOT,
  TOOLFORGE_ROOT,
  hasJsonContentType,
  hasValidLoopbackHostOrigin,
  isLoopback
} from './routes/config.mjs';
import { handleGithubRoutes } from './routes/github.mjs';
import { handleToolforgeRoutes } from './routes/toolforge.mjs';
import { createActionsRouter } from './routes/actions.mjs';
import { createReportingHistory, createReportingRouter, createRetroTransport } from './routes/reporting.mjs';
import { TRM_BACKLOG_WRITE_PATHS, handleTrmBacklogRoutes, refreshTrmBacklogAsync } from './routes/trm-backlog.mjs';
import { handleStaticRoutes } from './routes/static.mjs';

process.stdout?.on?.('error', () => {});
process.stderr?.on?.('error', () => {});

export {
  DASHBOARD_DIR,
  DEFAULT_REPO_MAP,
  HOST,
  NON_CODE_TARGETS,
  PORT,
  REPORTING_HISTORY_SOURCE_ID,
  REPORTING_HISTORY_SOURCE_SYSTEM,
  RETRO_PATH,
  ROOT,
  TOOLFORGE_MANIFEST,
  TOOLFORGE_ROOT,
  TOOLFORGE_SCRIPTS_ROOT,
  isLoopback,
  loadRepoRegistry,
  parseJsonBody,
  resolveTargetRepo,
  resolveToolforgeScriptsRoot,
  trmHistoryDirs
} from './routes/config.mjs';

export {
  applyClosedIssueStates,
  getPullRequests,
  parseGitHubIssueUrl
} from './routes/github.mjs';

export {
  TRAIL_CACHE_TTL_MS,
  buildToolforgeSkillRunner,
  clearTrailTelemetryCache,
  getTrailTelemetry
} from './routes/toolforge.mjs';

export {
  buildCardDetailSections,
  buildTrmBacklogCards,
  canonicalCardSlug,
  cardBodyFetchFailed,
  cardMentionsId,
  commitTypeForCard,
  defaultPromoteLabelsForRepo,
  findCompletedAliasId,
  invalidateTrmBacklogCache,
  loadArchivedCard,
  loadFactoryV2RoutingConfig,
  prReferencesCard,
  promoteRefusalReason,
  refreshTrmBacklogAsync,
  trmInboxDir
} from './routes/trm-backlog.mjs';

function hasPathTraversal(rawUrl) {
  if (!rawUrl) return false;
  const rawPathname = rawUrl.split('?')[0];
  const lowerUrl = rawPathname.toLowerCase();
  if (
    lowerUrl.includes('/..') || lowerUrl.includes('\\..') || lowerUrl.includes('..\\') || lowerUrl.includes('../') ||
    lowerUrl === '..' || lowerUrl.includes('%2e%2e') || lowerUrl.includes('%c0%ae') || lowerUrl.includes('%e0%40%ae') ||
    lowerUrl.includes('%c0%af') || /%(?:2e|c0%ae|e0%40%ae)\./.test(lowerUrl) || /\.\%(?:2e|c0%ae|e0%40%ae)/.test(lowerUrl)
  ) {
    return true;
  }
  try {
    let decoded = rawPathname;
    let prev;
    do { prev = decoded; decoded = decodeURIComponent(decoded); } while (prev !== decoded);
    return decoded.includes('/..') || decoded.includes('\\..') || decoded.includes('..\\') || decoded.includes('../') || decoded === '..';
  } catch {
    return true;
  }
}

export function createGatewayServer(options = {}) {
  // Pre-warm the TRM backlog, and with it the PR cache, in the background on startup
  refreshTrmBacklogAsync().catch(() => {});

  const toolforgeRoot = resolve(options.toolforgeRoot || TOOLFORGE_ROOT);
  const toolforgeManifestPath = options.toolforgeManifestPath || join(toolforgeRoot, 'manifest.json');
  const toolforgeInvocation = createToolforgeInvocationConsumer({
    toolforgeRoot,
    manifestPath: toolforgeManifestPath,
    nodeExecutable: options.toolforgeNodeExecutable ?? process.execPath,
    workspaceRoots: options.toolforgeWorkspaceRoots ?? [ROOT]
  }, options.toolforgeInvocationTestApi);
  const toolforgeDashboardOrigin = options.toolforgeDashboardOrigin ?? `http://127.0.0.1:${PORT}`;
  const reportingHistory = options.historyAdapter
    ? { store: options.snapshotStore || null, historyAdapter: options.historyAdapter }
    : createReportingHistory(options);
  // The reporting module defaults to a test fixture, so always name the live report.
  const reportPath = options.reportPath || RETRO_PATH;
  const reportingServer = createReportingServer({ ...options, ...reportingHistory, reportPath });
  const retroTransport = createRetroTransport(reportPath);
  const mobileSnapshot = options.mobileSnapshot || (process.env.ICF_SNAPSHOT_SIGNING_KEY && process.env.ICF_MOBILE_AUTH_TOKEN ? createMobileSnapshotService({ reportPath }) : null);

  const sseClients = new Set();
  function broadcastSseEvent(event, data) {
    if (!sseClients.size) return;
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of sseClients) {
      try {
        client.res.write(payload);
      } catch {
        sseClients.delete(client);
      }
    }
  }

  const handleActionsRoutes = createActionsRouter({
    options,
    toolforgeRoot,
    toolforgeManifestPath,
    toolforgeDashboardOrigin,
    broadcastSseEvent
  });
  const handleReportingRoutes = createReportingRouter({
    options,
    reportingHistory,
    reportingServer,
    retroTransport
  });

  const statusFeedDir = resolve(TOOLFORGE_ROOT, '_status-feed');
  let feedWatcher = null;
  let debounceTimeout = null;

  if (existsSync(statusFeedDir) && !options.disableWatcher) {
    try {
      feedWatcher = watch(statusFeedDir, (eventType, filename) => {
        if (!filename || !filename.endsWith('.json')) return;
        if (debounceTimeout) clearTimeout(debounceTimeout);
        debounceTimeout = setTimeout(() => {
          if (!sseClients.size) return;
          try {
            const fullPath = join(statusFeedDir, filename);
            if (existsSync(fullPath)) {
              let parsedData = null;
              try { parsedData = JSON.parse(readFileSync(fullPath, 'utf8')); } catch {}
              broadcastSseEvent('telemetry', {
                feed: filename,
                timestamp: new Date().toISOString(),
                data: parsedData
              });
            }
          } catch {}
        }, 150);
        if (debounceTimeout && debounceTimeout.unref) debounceTimeout.unref();
      });
      if (feedWatcher && feedWatcher.unref) feedWatcher.unref();
    } catch {}
  }

  const heartbeatInterval = setInterval(() => {
    if (sseClients.size > 0) {
      broadcastSseEvent('heartbeat', {
        timestamp: new Date().toISOString(),
        host: os.hostname(),
        uptime: process.uptime(),
        subscribers: sseClients.size,
        status: 'HEALTHY'
      });
    }
  }, options.heartbeatIntervalMs || 15000);
  if (heartbeatInterval.unref) heartbeatInterval.unref();

  const server = createServer(async (req, res) => {
    let pilotRequest = false;
    try { pilotRequest = new URL(req.url, 'http://127.0.0.1').pathname === '/api/toolforge/invoke'; } catch {}
    // Check requested URL for directory traversal patterns (isolating pathname to prevent query string false positives)
    if (hasPathTraversal(req.url)) {
      if (pilotRequest) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=UTF-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(toolforgeHttpFailure(null, 'FORBIDDEN')));
      } else {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('403 Forbidden: Invalid file path');
      }
      return;
    }

    const reqUrl = new URL(req.url, pilotRequest ? 'http://127.0.0.1' : `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = reqUrl.pathname;

    if (await handleToolforgeRoutes(req, res, pathname, { toolforgeRoot, toolforgeManifestPath, toolforgeInvocation, toolforgeDashboardOrigin })) {
      return;
    }

    // Real-Time SSE Event Stream endpoint
    if (pathname === '/api/events' || pathname === '/api/stream' || pathname === '/api/reporting/stream') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'Access-Control-Allow-Origin': '*'
      });
      res.write(`event: connected\ndata: ${JSON.stringify({ status: 'CONNECTED', timestamp: new Date().toISOString(), host: os.hostname(), uptime: process.uptime() })}\n\n`);

      const client = { id: Date.now(), res, req };
      sseClients.add(client);

      req.on('close', () => {
        sseClients.delete(client);
      });
      return;
    }

    if (pathname === '/api/mobile/snapshot' || pathname === '/api/mobile/health') {
      if (!mobileSnapshot) { res.writeHead(503, { 'Content-Type': 'application/json; charset=UTF-8' }); res.end(JSON.stringify({ status: 'UNAVAILABLE', error: 'Mobile snapshot service is not configured' })); return; }
      if (req.method !== 'GET' || req.headers.authorization !== `Bearer ${mobileSnapshot.authToken}`) { res.writeHead(401, { 'Content-Type': 'application/json; charset=UTF-8' }); res.end(JSON.stringify({ status: 'UNAUTHORIZED' })); return; }
      const snapshot = await mobileSnapshot.getSnapshot();
      if (!snapshot || !mobileSnapshot.verify(snapshot)) { res.writeHead(503, { 'Content-Type': 'application/json; charset=UTF-8' }); res.end(JSON.stringify({ status: 'UNAVAILABLE', freshness: 'unavailable', error: 'No valid snapshot available' })); return; }
      const payload = pathname === '/api/mobile/health' ? { status: 'SUCCESS', freshness: snapshot.freshness, age_ms: snapshot.age_ms, created_at: snapshot.manifest.created_at, last_failure: snapshot.last_failure } : { status: 'SUCCESS', freshness: snapshot.freshness, partial: false, manifest: snapshot.manifest, signature: snapshot.signature, data: snapshot.data };
      res.writeHead(200, { 'Content-Type': 'application/json; charset=UTF-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(payload)); return;
    }

    if (await handleActionsRoutes(req, res, pathname)) {
      return;
    }

    // 1. API Projections & Reporting Routes
    if (pathname.startsWith('/api/reporting/')) {
      if (req.method !== 'GET') {
        // Host and Origin are caller-supplied, so they only add to the socket check.
        if (!isLoopback(req.socket.remoteAddress) || !hasValidLoopbackHostOrigin(req, toolforgeDashboardOrigin)) {
          res.writeHead(403, { 'Content-Type': 'application/json; charset=UTF-8' });
          res.end(JSON.stringify({ ok: false, error: 'Forbidden: valid loopback Host and Origin required' }));
          return;
        }
        if (!hasJsonContentType(req)) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=UTF-8' });
          res.end(JSON.stringify({ ok: false, error: 'Unsupported Content-Type: application/json required' }));
          return;
        }
      }
      if (TRM_BACKLOG_WRITE_PATHS.has(pathname) && req.method !== 'POST') {
        res.writeHead(405, { 'Content-Type': 'application/json; charset=UTF-8' });
        res.end(JSON.stringify({ status: 'ERROR', error: 'Method Not Allowed' }));
        return;
      }

      if (await handleGithubRoutes(req, res, pathname)) {
        return;
      }
      if (await handleTrmBacklogRoutes(req, res, pathname, reqUrl, { options, broadcastSseEvent })) {
        return;
      }
      return handleReportingRoutes(req, res, pathname, reqUrl);
    }

    // 2. Static Dashboard & Web Assets
    handleStaticRoutes(req, res, pathname);
  });

  server.on('close', () => {
    void toolforgeInvocation.dispose().catch(() => {});
    clearInterval(heartbeatInterval);
    if (feedWatcher) {
      try { feedWatcher.close(); } catch {}
    }
    for (const client of sseClients) {
      try { client.res.end(); } catch {}
    }
    sseClients.clear();
  });

  return server;
}

function writeIcfEndpointFile(endpointPath, { pid, host, port }) {
  const clientHost = (host === '0.0.0.0' || host === '::') ? '127.0.0.1' : host;
  const baseUrl = `http://${clientHost}:${port}`;
  const payload = {
    pid,
    host: clientHost,
    port,
    baseUrl,
    dashboardUrl: `${baseUrl}/dashboard`,
    trmBacklogUrl: `${baseUrl}/api/reporting/trm-backlog?refresh=1`,
    startedAt: new Date().toISOString(),
  };
  const dir = resolve(endpointPath, '..');
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${endpointPath}.${pid}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  renameSync(tmpPath, endpointPath);
  return payload;
}

function removeIcfEndpointIfOwned(endpointPath, pid = process.pid) {
  try {
    if (!existsSync(endpointPath)) return;
    const raw = JSON.parse(readFileSync(endpointPath, 'utf8'));
    if (raw?.pid === pid) unlinkSync(endpointPath);
  } catch {}
}

export function listenIcfWithDynamicPort(
  server,
  {
    requestedPort = PORT,
    host = HOST,
    strictPort = process.env.ICF_STRICT_PORT === '1',
    endpointPath = process.env.ICF_ENDPOINT_FILE || resolve('C:\\dev\\_status-feed', 'icf-dashboard-endpoint.json'),
  } = {},
) {
  return new Promise((resolvePromise, rejectPromise) => {
    let fellBackToEphemeral = false;
    const onListening = () => {
      server.off('error', onError);
      const addr = server.address();
      const boundPort = typeof addr === 'object' && addr ? addr.port : requestedPort;
      const endpoint = writeIcfEndpointFile(endpointPath, { pid: process.pid, host, port: boundPort });
      resolvePromise({ port: boundPort, endpoint, fellBackToEphemeral });
    };
    const onError = (err) => {
      if (err?.code === 'EADDRINUSE' && !strictPort && !fellBackToEphemeral && requestedPort !== 0) {
        fellBackToEphemeral = true;
        console.warn(`[ICF Gateway Server] Port ${requestedPort} in use; falling back to dynamic ephemeral port.`);
        server.listen(0, host);
        return;
      }
      server.off('listening', onListening);
      rejectPromise(err);
    };
    server.on('error', onError);
    server.once('listening', onListening);
    server.listen(requestedPort, host);
  });
}

// Direct execution entrypoint
const isDirectEntry = process.argv[1] && (
  resolve(process.argv[1]).toLowerCase() === resolve(fileURLToPath(import.meta.url)).toLowerCase() ||
  process.argv[1].replace(/\\/g, '/').endsWith('src/server.mjs')
);

if (isDirectEntry) {
  const endpointPath = process.env.ICF_ENDPOINT_FILE || resolve('C:\\dev\\_status-feed', 'icf-dashboard-endpoint.json');
  const server = createGatewayServer();
  const { port, endpoint } = await listenIcfWithDynamicPort(server, { requestedPort: PORT, host: HOST, endpointPath });
  console.log(`[ICF Gateway Server] Running at http://${HOST}:${port} (endpoint: ${endpoint.baseUrl})`);
  console.log(`[ICF Gateway Server] Dashboard: ${endpoint.dashboardUrl}`);
  console.log(`[ICF Gateway Server] API Endpoint: ${endpoint.baseUrl}/api/reporting/weekly-retro`);
  console.log(`[ICF Gateway Server] Ironbots Reporting: ${endpoint.baseUrl}/api/reporting/ironbots`);

  const cleanup = () => removeIcfEndpointIfOwned(endpointPath, process.pid);
  process.once('exit', cleanup);
  process.once('SIGINT', () => { cleanup(); process.exit(0); });
  process.once('SIGTERM', () => { cleanup(); process.exit(0); });
}
