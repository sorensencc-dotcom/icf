import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = resolve(fileURLToPath(import.meta.url), '..');
export const ROOT = resolve(__dirname, '../..');
// Directory holding the sibling toolforge dirs (modules, scripts, skills, kb-sync, ...).
export const TOOLFORGE_ROOT = process.env.ICF_TOOLFORGE_ROOT ? resolve(process.env.ICF_TOOLFORGE_ROOT) : resolve(ROOT, '..');
// A typo'd override would silently point every script, status and wiki lookup at a nonexistent tree.
if (process.env.ICF_TOOLFORGE_ROOT && !existsSync(TOOLFORGE_ROOT)) {
  throw new Error('ICF_TOOLFORGE_ROOT does not exist: ' + TOOLFORGE_ROOT);
}

export function resolveToolforgeScriptsRoot(toolforgeRoot = TOOLFORGE_ROOT, env = process.env) {
  if (env?.ICF_TOOLFORGE_SCRIPTS_ROOT) return resolve(env.ICF_TOOLFORGE_SCRIPTS_ROOT);
  const canonical = resolve(toolforgeRoot, 'toolforge/scripts');
  if (existsSync(canonical)) return canonical;
  return resolve(toolforgeRoot, 'scripts');
}

export const TOOLFORGE_SCRIPTS_ROOT = resolveToolforgeScriptsRoot();
export const DASHBOARD_DIR = resolve(ROOT, 'dashboard');
export const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 8080;
export const HOST = process.env.ICF_HOST || '127.0.0.1';
export const RETRO_PATH = process.env.HELIX_WEEKLY_RETRO_PATH || resolve(TOOLFORGE_ROOT, '.icf-retros/weekly/latest-weekly-retro.json');
export const REPORTING_HISTORY_SOURCE_SYSTEM = 'icf';
export const REPORTING_HISTORY_SOURCE_ID = 'weekly-retro';
export const TOOLFORGE_MANIFEST = resolve(TOOLFORGE_ROOT, 'manifest.json');
export const DAY_PARAM = /^\d{4}-\d{2}-\d{2}$/;

const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export function trmHistoryDirs(toolforgeRoot = TOOLFORGE_ROOT, dashboardDir = DASHBOARD_DIR) {
  return [
    resolve(toolforgeRoot, '_status-feed/trm_history'),
    resolve(dashboardDir, 'trm_history')
  ];
}

export function isLoopback(address) {
  return LOOPBACK_ADDRESSES.has(address);
}

export function hasValidLoopbackHostOrigin(req, toolforgeDashboardOrigin) {
  const hostHeader = String(req.headers.host || '').trim().toLowerCase();
  const validHost = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(hostHeader);
  const allowedOrigins = new Set([
    toolforgeDashboardOrigin.toLowerCase(),
    ...(hostHeader && validHost ? [`http://${hostHeader}`, `https://${hostHeader}`] : [])
  ]);
  const originHeader = req.headers.origin;
  const validOrigin = originHeader === undefined || allowedOrigins.has(String(originHeader).trim().toLowerCase());
  return validHost && validOrigin;
}

export function hasJsonContentType(req) {
  return /^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?\s*$/i.test(req.headers['content-type'] || '');
}

export function parseJsonBody(req) {
  return new Promise((resolvePromise, rejectPromise) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 1024 * 1024) {
        req.destroy();
        rejectPromise(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      try {
        resolvePromise(body ? JSON.parse(body) : {});
      } catch (err) {
        rejectPromise(err);
      }
    });
    req.on('error', rejectPromise);
  });
}

const FALLBACK_REPO_MAP = {
  'toolforge': 'sorensencc-dotcom/toolforge',
  'sigil': 'sorensencc-dotcom/sigil',
  'sigil-repo': 'sorensencc-dotcom/sigil',
  'kb-sync': 'sorensencc-dotcom/kb-sync',
  'kbsync': 'sorensencc-dotcom/kb-sync',
  'personal-os': 'sorensencc-dotcom/personal-os',
  'personalos': 'sorensencc-dotcom/personal-os',
  'icf': 'sorensencc-dotcom/icf',
  'rewrite': 'sorensencc-dotcom/rewrite-mcp',
  'rewrite-mcp': 'sorensencc-dotcom/rewrite-mcp',
  'rewritemcp': 'sorensencc-dotcom/rewrite-mcp',
  'rewrite-docs': 'sorensencc-dotcom/rewrite-docs',
  'ironledger': 'sorensencc-dotcom/IronLedger',
  'IronLedger': 'sorensencc-dotcom/IronLedger',
  'agent-harness': 'sorensencc-dotcom/toolforge',
  'rewritelabs.io': 'sorensencc-dotcom/rewrite-docs'
};

const FALLBACK_NON_CODE_TARGETS = [
  'trm',
  'cic',
  'cic-kb',
  'research',
  'whichllm',
  'sandboxes',
  'cross-fleet',
  'strategic-intelligence'
];

export function loadRepoRegistry(registryPath = process.env.ICF_REPO_REGISTRY_PATH || resolve(TOOLFORGE_ROOT, 'sync-tools/repo-registry.json')) {
  const repoMap = { ...FALLBACK_REPO_MAP };
  let nonCode = new Set(FALLBACK_NON_CODE_TARGETS);
  try {
    if (existsSync(registryPath)) {
      const parsed = JSON.parse(readFileSync(registryPath, 'utf8'));
      if (Array.isArray(parsed?.nonCodeTargets)) {
        nonCode = new Set(parsed.nonCodeTargets.map((item) => String(item).trim().toLowerCase()).filter(Boolean));
      }
      if (parsed?.targets && typeof parsed.targets === 'object') {
        for (const [key, entry] of Object.entries(parsed.targets)) {
          if (!entry?.github) continue;
          repoMap[key] = entry.github;
          if (Array.isArray(entry.aliases)) {
            for (const alias of entry.aliases) {
              if (alias) repoMap[String(alias)] = entry.github;
            }
          }
        }
      }
    }
  } catch {}
  return { repoMap, nonCodeTargets: nonCode };
}

const loadedRegistry = loadRepoRegistry();
export const DEFAULT_REPO_MAP = loadedRegistry.repoMap;
export const NON_CODE_TARGETS = loadedRegistry.nonCodeTargets;

export function resolveTargetRepo(targetOrDomain) {
  if (!targetOrDomain) return null;
  const key = String(targetOrDomain).trim();
  if (key.includes('/')) return key;
  const lower = key.toLowerCase();
  if (NON_CODE_TARGETS.has(lower)) return null;
  for (const [k, v] of Object.entries(DEFAULT_REPO_MAP)) {
    if (k.toLowerCase() === lower) return v;
  }
  return null;
}
