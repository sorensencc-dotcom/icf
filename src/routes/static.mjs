import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import zlib from 'node:zlib';
import { DASHBOARD_DIR, ROOT, TOOLFORGE_ROOT, trmHistoryDirs } from './config.mjs';

// Files under _status-feed that the dashboard requests; nothing else there is public.
const PUBLIC_STATUS_FEED = /^(?:(?:daily_status|cost_routing_status|notebook_ingester_report|kb_sentinel_report|trm_bot_report|watchlist_miner_report|daemon_health|ironledger_health|ci_alerts|ironbots_daily_report|storage_pruner_status|trm_ingress_status)\.json|trm_history\/\d{4}-\d{2}-\d{2}\.json)$/;

function resolveInside(baseDir, requested) {
  const target = resolve(baseDir, requested);
  const rel = relative(baseDir, target);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return target;
}

const MIME_TYPES = {
  '.html': 'text/html; charset=UTF-8',
  '.js': 'application/javascript; charset=UTF-8',
  '.mjs': 'application/javascript; charset=UTF-8',
  '.css': 'text/css; charset=UTF-8',
  '.json': 'application/json; charset=UTF-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=UTF-8',
  '.md': 'text/markdown; charset=UTF-8'
};

const REPORTING_MODULE_PATHS = {
  '/modules/wiki/weekly-reporting-dashboard.mjs': 'reporting/weekly-reporting-dashboard.mjs',
  '/modules/wiki/src/weekly-retro-contract.mjs': 'reporting/src/weekly-retro-contract.mjs',
  '/modules/wiki/src/category-contract.mjs': 'reporting/src/category-contract.mjs',
  '/modules/wiki/src/action-continuity.mjs': 'reporting/src/action-continuity.mjs'
};

export function handleStaticRoutes(req, res, pathname) {
  if (REPORTING_MODULE_PATHS[pathname]) {
    const modulePath = resolve(ROOT, REPORTING_MODULE_PATHS[pathname]);
    res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(readFileSync(modulePath));
    return;
  }

  const relativePath = pathname === '/' || pathname === '/dashboard' || pathname === '/dashboard/' || pathname === '/dashboard.html' || pathname === '/modules/wiki/dashboard.html'
    ? 'index.html'
    : (pathname.startsWith('/dashboard/') ? pathname.slice('/dashboard/'.length) : pathname.replace(/^\/+/, ''));

  // Resolve candidates across dashboard directory, modules/wiki, and _status-feed
  const candidatePaths = [];
  // A request path can name an absolute or UNC path, which resolve() honours,
  // so every candidate must still sit inside the directory it came from.
  const addCandidate = (baseDir, requested) => {
    const target = resolveInside(baseDir, requested);
    if (target) candidatePaths.push(target);
  };
  addCandidate(DASHBOARD_DIR, relativePath);

  if (pathname.startsWith('/modules/wiki/')) {
    const stripped = pathname.slice('/modules/wiki/'.length);
    addCandidate(DASHBOARD_DIR, stripped);
    addCandidate(resolve(TOOLFORGE_ROOT, 'modules', 'wiki'), stripped);
  } else if (pathname.startsWith('/_status-feed/')) {
    const stripped = pathname.slice('/_status-feed/'.length);
    // The feed directory also holds memory mirrors, backups and logs.
    if (PUBLIC_STATUS_FEED.test(stripped)) addCandidate(resolve(TOOLFORGE_ROOT, '_status-feed'), stripped);
    addCandidate(DASHBOARD_DIR, stripped);
  } else if (pathname.startsWith('/trm_history/')) {
    const filename = pathname.split('/').pop();
    for (const dir of trmHistoryDirs()) {
      addCandidate(dir, filename);
    }
  } else if (pathname.startsWith('/wiki/')) {
    const stripped = pathname.slice('/wiki/'.length);
    for (const segments of [[ROOT, 'wiki'], [TOOLFORGE_ROOT, 'wiki'], [TOOLFORGE_ROOT, 'kb-sync', 'obsidian', 'vault', 'wiki'], [TOOLFORGE_ROOT, 'kb-sync', 'wiki'], [TOOLFORGE_ROOT, 'kb-sync-wiki']]) {
      addCandidate(resolve(...segments), stripped);
    }
  }

  for (const targetPath of candidatePaths) {
    if (existsSync(targetPath) && statSync(targetPath).isFile()) {
      try {
        const ext = extname(targetPath).toLowerCase();
        const contentType = MIME_TYPES[ext] || 'application/octet-stream';
        const fileContent = readFileSync(targetPath);
        const headers = { 'Content-Type': contentType };
        if (ext === '.html' || ext === '.js' || ext === '.mjs') headers['Cache-Control'] = 'no-store';
        res.writeHead(200, headers);
        res.end(fileContent);
        return;
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end(`500 Internal Server Error: ${err.message}`);
        return;
      }
    }

    // If .json was requested but only .json.gz exists, gunzip transparently
    if (targetPath.endsWith('.json')) {
      const gzPath = targetPath + '.gz';
      if (existsSync(gzPath) && statSync(gzPath).isFile()) {
        try {
          const buf = readFileSync(gzPath);
          const unzipped = zlib.gunzipSync(buf);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=UTF-8' });
          res.end(unzipped);
          return;
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'text/plain' });
          res.end(`500 Internal Server Error: ${err.message}`);
          return;
        }
      }
    }
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end(`404 Not Found: ${pathname}`);
}
