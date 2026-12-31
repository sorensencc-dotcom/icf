import { createServer } from 'node:http';
import { readToolforgeInventory, createToolforgeInvocationConsumer, TOOLFORGE_PILOTS, toolforgeHttpFailure } from './toolforge-inventory.mjs';
import { readFileSync, writeFileSync, existsSync, statSync, readdirSync, unlinkSync, watch, renameSync, mkdirSync, promises as fsPromises } from 'node:fs';
import { join, resolve, extname, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import cp from 'node:child_process';
import os from 'node:os';
import zlib from 'node:zlib';
import { LocalFileAdapterTransport } from './adapters/LocalFileAdapterTransport.mjs';
import { createReportingServer } from '../reporting/src/server.mjs';
import { createSnapshotStore } from '../reporting/src/snapshot-store.mjs';
import { createHistoryAdapter } from '../reporting/src/history-adapter.mjs';
import { validateWeeklyRetroReport } from '../reporting/src/weekly-retro-contract.mjs';
import { weekRange, SUPPORTED_TREND_WINDOWS } from '../reporting/src/trend-summary.mjs';
import { createMobileSnapshotService } from './mobile-snapshot.mjs';
import { CATEGORY_REGISTRY } from '../reporting/src/weekly-retro-contract.mjs';
import { scorePriorityIndex } from './priority-index.mjs';
import { approvalPatch, decideApproval, displaySeats, readWriterSeats, writeWriterSeat, writerBlock, writerSeatsPath } from './approval.mjs';
import { withDiskLockSync } from './disk-lock.mjs';
import {
  isClosedStatus, isCompletedStatus, isKnownStatus, isQuarantinedStatus, isRefusedStatus, isTerminalStatus,
  PROMOTE_RESERVATION_TTL_MS, reservationActive, SPIKE_RESERVATION_TTL_MS
} from './card-lifecycle.mjs';

const PR_REPOS = ['sorensencc-dotcom/toolforge', 'sorensencc-dotcom/sigil'];
const PR_CACHE_TTL_MS = 60_000;
const PR_MAX_STALE_MS = 5 * 60_000;
let prCache = { timestamp: 0, byRepo: new Map() };
let prRefresh = null;

const ISSUE_CACHE_TTL_MS = 60_000;
const ISSUE_MAX_STALE_MS = 5 * 60_000;
let issueCache = { timestamp: 0, byRepo: new Map() };
let issueRefresh = null;

let trmBacklogCache = new Map();
let trmBacklogPendingPromises = new Map();
const TRM_BACKLOG_CACHE_TTL_MS = 30_000;
const TRM_BACKLOG_WRITE_PATHS = new Set([
  '/api/reporting/trm-backlog/triage-card',
  '/api/reporting/trm-backlog/writer-seat',
  '/api/reporting/trm-backlog/approve',
  '/api/reporting/trm-backlog/promote',
  '/api/reporting/trm-backlog/run-spike',
  '/api/reporting/trm-backlog/batch-triage',
  '/api/reporting/trm-backlog/stage-pr'
]);

function hasValidLoopbackHostOrigin(req, toolforgeDashboardOrigin) {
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

function hasJsonContentType(req) {
  return /^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?\s*$/i.test(req.headers['content-type'] || '');
}

export function invalidateTrmBacklogCache(inboxBase = null) {
  if (inboxBase) {
    trmBacklogCache.delete(inboxBase);
    trmBacklogPendingPromises.delete(inboxBase);
  } else {
    trmBacklogCache.clear();
    trmBacklogPendingPromises.clear();
  }
}

export function loadFactoryV2RoutingConfig(configPath = null) {
  const candidates = [
    configPath,
    process.env.FACTORY_V2_CONFIG_PATH,
    resolve(TOOLFORGE_SCRIPTS_ROOT, '..', 'config', 'factory-v2.json')
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate)) {
        const cfg = JSON.parse(readFileSync(candidate, 'utf8'));
        const allowedRepos = Array.isArray(cfg.allowedRepos)
          ? cfg.allowedRepos.map((r) => String(r || '').trim().toLowerCase().split('/').pop()).filter(Boolean)
          : ['toolforge', 'sigil'];
        return {
          allowedRepos,
          triageLabel: cfg.labels?.triage || 'factory:triage'
        };
      }
    } catch {}
  }
  return { allowedRepos: ['toolforge', 'sigil'], triageLabel: 'factory:triage' };
}

export function defaultPromoteLabelsForRepo(repo, configPath = null) {
  const short = String(repo || '').trim().toLowerCase().split('/').pop();
  if (!short) return ['enhancement'];
  const { allowedRepos, triageLabel } = loadFactoryV2RoutingConfig(configPath);
  return allowedRepos.includes(short) ? [triageLabel] : ['enhancement'];
}

// Resolves to null on failure, so the caller keeps that repo's previous PRs.
function fetchRepoPullRequests(repo) {
  return new Promise((done) => {
    cp.execFile('gh', [
      'pr', 'list',
      '--repo', repo,
      '--limit', '25',
      '--state', 'all',
      '--json', 'number,title,state,url,createdAt,mergedAt,headRefName,body'
    ], {
      cwd: resolve(TOOLFORGE_ROOT),
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true
    }, (err, stdout) => {
      try {
        const parsed = err ? null : JSON.parse(stdout);
        done(Array.isArray(parsed) ? parsed : null);
      } catch {
        done(null);
      }
    });
  });
}

function refreshPullRequests() {
  prRefresh ??= Promise.all(PR_REPOS.map(async (repo) => {
    const prs = await fetchRepoPullRequests(repo);
    if (prs) prCache.byRepo.set(repo, prs);
  })).then(() => {
    prCache.timestamp = Date.now();
  }).finally(() => {
    prRefresh = null;
  });
  return prRefresh;
}

export function parseGitHubIssueUrl(url) {
  const m = String(url || '').trim().match(/^https?:\/\/github\.com\/([^/]+\/[^/]+)\/issues\/(\d+)(?:[/?#].*)?$/i);
  if (!m) return null;
  return { repo: m[1], number: Number(m[2]), key: `${m[1].toLowerCase()}#${m[2]}` };
}

function fetchRepoClosedIssues(repo) {
  return new Promise((done) => {
    cp.execFile('gh', [
      'issue', 'list',
      '--repo', repo,
      '--state', 'closed',
      '--limit', '100',
      '--json', 'number,state,stateReason,url,closedAt'
    ], {
      cwd: resolve(TOOLFORGE_ROOT),
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true
    }, (err, stdout) => {
      try {
        const parsed = err ? null : JSON.parse(stdout);
        done(Array.isArray(parsed) ? parsed : null);
      } catch {
        done(null);
      }
    });
  });
}

async function getClosedIssuesForUrls(urls) {
  const repos = [...new Set(urls.map(u => parseGitHubIssueUrl(u)?.repo).filter(Boolean))];
  const map = new Map();
  if (repos.length === 0 || process.env.TRM_INBOX_DIR) return map;

  const age = Date.now() - issueCache.timestamp;
  const missingRepo = repos.some(r => !issueCache.byRepo.has(r));
  if (age > ISSUE_CACHE_TTL_MS || missingRepo) {
    issueRefresh ??= Promise.all(repos.map(async (repo) => {
      const issues = await fetchRepoClosedIssues(repo);
      if (issues) issueCache.byRepo.set(repo, issues);
    })).then(() => {
      issueCache.timestamp = Date.now();
    }).finally(() => {
      issueRefresh = null;
    });
    if (age > ISSUE_MAX_STALE_MS || missingRepo) await issueRefresh.catch(() => {});
  }

  for (const repo of repos) {
    for (const issue of issueCache.byRepo.get(repo) || []) {
      if (String(issue.state || '').toUpperCase() !== 'CLOSED') continue;
      const key = `${repo.toLowerCase()}#${issue.number}`;
      map.set(key, issue);
    }
  }
  return map;
}

export function applyClosedIssueStates(cards, closedByKey) {
  for (const card of cards) {
    const parsed = parseGitHubIssueUrl(card.issue_url);
    if (!parsed) continue;
    const closed = closedByKey.get(parsed.key);
    if (!closed) continue;
    card.issue_state = 'CLOSED';
    card.issue_state_reason = closed.stateReason || null;
    if (
      card.status !== 'ARCHIVED' &&
      card.status !== 'DEFERRED' &&
      card.status !== 'DEFERRED_YAGNI' &&
      card.status !== 'COMPLETED' &&
      card.status !== 'DONE' &&
      card.status !== 'CLOSED' &&
      card.status !== 'CLOSED_NOT_PLANNED'
    ) {
      card.status = String(closed.stateReason || '').toUpperCase() === 'NOT_PLANNED'
        ? 'CLOSED_NOT_PLANNED'
        : 'COMPLETED';
    }
  }
}

export function canonicalCardSlug(id) {
  if (!id) return '';
  return String(id)
    .toLowerCase()
    .trim()
    .replace(/^act-(?:0?\d+|toolforge|sigil|trm|kb-?sync|rewrite-?mcp|icf|personal-?os|cic)-/i, '')
    .replace(/^act[-_]/i, '')
    .replace(/[-_]+/g, '-')
    .trim();
}

// A slightly stale cache answers at once and refreshes behind the caller.
// An empty one, or one left over from an idle gap, waits for gh.
export async function getPullRequests() {
  const age = Date.now() - prCache.timestamp;
  if (age > PR_CACHE_TTL_MS) {
    const refresh = refreshPullRequests().catch(() => {});
    if (age > PR_MAX_STALE_MS) await refresh;
  }
  return PR_REPOS.flatMap((repo) => prCache.byRepo.get(repo) || []);
}

export function parseJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 1024 * 1024) {
        req.destroy();
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

const __dirname = resolve(fileURLToPath(import.meta.url), '..');
process.stdout?.on?.('error', () => {});
process.stderr?.on?.('error', () => {});
export const ROOT = resolve(__dirname, '..');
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
// TRM_INBOX_DIR lets tests mutate a temp ledger instead of the live trm-drive inbox.
export const trmInboxDir = () => (process.env.TRM_INBOX_DIR ? resolve(process.env.TRM_INBOX_DIR) : resolve(TOOLFORGE_ROOT, 'trm-drive/inbox'));
// trm-ingress-watcher binds its ledger, status feed and G: Drive probes at import time, so it can only refresh the live
// toolforge inbox. With TRM_INBOX_DIR overridden there is nothing for it to refresh, and importing it would stall on the G: mount.
async function refreshTrmLedgerMarkdown() {
  if (process.env.TRM_INBOX_DIR) return;
  try {
    const { refreshLedgerMarkdown } = await import(pathToFileURL(resolve(TOOLFORGE_SCRIPTS_ROOT, 'trm-ingress-watcher.mjs')).href);
    refreshLedgerMarkdown();
  } catch (err) {
    console.warn('[refreshTrmLedgerMarkdown] Failed to refresh markdown:', err.message);
  }
}

export async function buildTrmBacklogCards(inboxBase = trmInboxDir()) {
  const ledgerPath = resolve(inboxBase, 'ledger.jsonl');
  const pendingDir = resolve(TOOLFORGE_ROOT, '.harness/tasks/pending');
  const inProgressDir = resolve(TOOLFORGE_ROOT, '.harness/tasks/in-progress');
  const completedDir = resolve(TOOLFORGE_ROOT, '.harness/tasks/completed');
  const archiveDir = resolve(TOOLFORGE_ROOT, '.harness/tasks/archive');
  const outboxDir = resolve(inboxBase, 'outbox');
  const completedOutboxDir = resolve(inboxBase, 'completed/outbox');
  // Before the file reads: a wait here must not age the data they return.
  const prs = await getPullRequests();

  const parseReceiptTime = (d) => {
    const raw = d.completed_at || d.dispatched_at || d.timestamp || d.processed_at;
    if (!raw) return 0;
    if (typeof raw === 'number') return raw;
    const str = String(raw).trim();
    const compact = str.replace(/^(\d{4}-\d{2}-\d{2}T\d{2})(\d{2})(\d{2})/, '$1:$2:$3');
    const ms = new Date(compact).getTime();
    return Number.isFinite(ms) ? ms : 0;
  };
  const receiptPromises = [];
  for (const dir of [completedOutboxDir, outboxDir]) {
    if (existsSync(dir)) {
      for (const f of readdirSync(dir)) {
        if (f.endsWith('.json')) {
          receiptPromises.push(fsPromises.readFile(resolve(dir, f), 'utf8').then(content => {
            try {
              return JSON.parse(content);
            } catch {
              return null;
            }
          }).catch(() => null));
        }
      }
    }
  }
  const rawReceipts = (await Promise.all(receiptPromises)).filter(Boolean);

  const receipts = new Map();
  for (const data of rawReceipts) {
    const id = data.action_id || data.id;
    if (!id) continue;
    const existing = receipts.get(id);
    if (!existing) {
      receipts.set(id, data);
    } else {
      const newIsTerminal = isTerminalStatus(data.status);
      const oldIsTerminal = isTerminalStatus(existing.status);
      const newTime = parseReceiptTime(data);
      const oldTime = parseReceiptTime(existing);
      const shouldReplace = (newTime > oldTime + 60000)
        ? true
        : (oldTime > newTime + 60000)
          ? false
          : (newIsTerminal && !oldIsTerminal) || (newIsTerminal === oldIsTerminal && newTime >= oldTime);
      const base = shouldReplace ? existing : data;
      const top = shouldReplace ? data : existing;
      receipts.set(id, {
        ...base,
        ...top,
        issue_url: top.issue_url || base.issue_url || null,
        pr_url: top.pr_url || base.pr_url || null,
        pr_number: top.pr_number || base.pr_number || null,
        pr_state: top.pr_state || base.pr_state || null,
        summary: top.summary || base.summary || '',
        target_notebook: top.target_notebook || base.target_notebook || null
      });
    }
  }

  const cardsMap = new Map();

  if (existsSync(ledgerPath)) {
    const raw = await fsPromises.readFile(ledgerPath, 'utf8');
    let start = 0;
    let end = 0;
    while ((end = raw.indexOf('\n', start)) !== -1) {
      if (end > start) {
        try {
          const item = JSON.parse(raw.substring(start, end));
          if (item.id) cardsMap.set(item.id, item);
        } catch {}
      }
      start = end + 1;
    }
    if (start < raw.length) {
      try {
        const item = JSON.parse(raw.substring(start));
        if (item.id) cardsMap.set(item.id, item);
      } catch {}
    }
  }

  const harnessPromises = [];
  for (const [dir, defaultStatus] of [
    [pendingDir, 'STAGED'],
    [inProgressDir, 'IN_PROGRESS'],
    [completedDir, 'COMPLETED'],
    [archiveDir, 'ARCHIVED']
  ]) {
    if (existsSync(dir)) {
      for (const f of readdirSync(dir)) {
        harnessPromises.push(fsPromises.readFile(resolve(dir, f), 'utf8').then(content => {
          let data = {};
          try { data = JSON.parse(content); } catch {}
          return { f, defaultStatus, data };
        }).catch(() => null));
      }
    }
  }
  const harnessFiles = (await Promise.all(harnessPromises)).filter(Boolean);
  for (const { f, defaultStatus, data } of harnessFiles) {
    try {
      const id = data.id || f.replace(/\.(md|gdoc|json)$/, '');
      const rcpt = receipts.get(id);

      if (!cardsMap.has(id)) {
        cardsMap.set(id, {
          id,
          target: data.target || data.domain || rcpt?.target_notebook || 'unassigned',
          domain: data.domain || rcpt?.domain || null,
          repo: data.repo || rcpt?.repo || null,
          target_notebook_name: data.target_notebook_name || rcpt?.target_notebook_name || null,
          intent: data.title || data.intent || rcpt?.intent || id,
          summary: data.summary || data.raw_preview || rcpt?.summary || data.intent || '',
          status: (data.status === 'COMPLETED' || data.status === 'DONE' || data.status === 'ARCHIVED')
            ? data.status
            : (rcpt?.status || data.status || defaultStatus),
          priority: data.priority || 'P2',
          created_at: data.created_at || data.created || data.timestamp || data.processed_at || rcpt?.timestamp || null,
          timestamp: data.timestamp || rcpt?.timestamp || null,
          issue_url: rcpt?.issue_url || data.issue_url || null,
          pr_url: rcpt?.pr_url || data.pr_url || null,
          pr_branch: rcpt?.pr_branch || data.pr_branch || null,
          research_ref: rcpt?.research_ref || data.research_ref || null,
          action_type: data.action_type,
          category: data.category,
          context: data.context,
          execution_plan: data.execution_plan,
          deliverables: data.deliverables
        });
      } else {
        const existing = cardsMap.get(id);
        for (const key of ['context', 'execution_plan', 'deliverables', 'direction', 'archived_path', 'title', 'raw_preview', 'domain', 'repo', 'target_notebook_name']) {
          if (existing[key] === undefined && data[key] !== undefined) existing[key] = data[key];
        }
        if (data.title && (!existing.title || existing.intent === existing.id || existing.intent.startsWith('act_'))) {
          existing.intent = data.title;
        }
        if (data.summary && (!existing.summary || existing.summary.startsWith('Mobile action item'))) {
          existing.summary = data.summary;
        }
        const isProtected = existing.status === 'DEFERRED' || existing.status === 'DEFERRED_YAGNI' || existing.status === 'ARCHIVED' || existing.status === 'IN_PROGRESS' || existing.status === 'CLOSED_NOT_PLANNED' || existing.status === 'CLOSED';
        if (rcpt?.status && !isProtected && (!existing.status || existing.status === 'STAGED' || existing.status === 'PENDING' || existing.status.startsWith('QUARANTINED'))) {
          existing.status = rcpt.status;
        }
        if (rcpt?.issue_url && !existing.issue_url) {
          existing.issue_url = rcpt.issue_url;
        }
        if (data?.issue_url && !existing.issue_url) {
          existing.issue_url = data.issue_url;
        }
        if (data?.pr_url && !existing.pr_url) {
          existing.pr_url = data.pr_url;
        }
        if (data?.pr_branch && !existing.pr_branch) {
          existing.pr_branch = data.pr_branch;
        }
      }
    } catch {}
  }

  for (const card of cardsMap.values()) {
    const rcpt = receipts.get(card.id);
    if (rcpt) {
      if (rcpt.issue_url && !card.issue_url) card.issue_url = rcpt.issue_url;
      if (rcpt.pr_url && !card.pr_url) card.pr_url = rcpt.pr_url;
      if (rcpt.pr_number && !card.pr_number) card.pr_number = rcpt.pr_number;
      if (rcpt.pr_branch && !card.pr_branch) card.pr_branch = rcpt.pr_branch;
      if (rcpt.research_ref && !card.research_ref) card.research_ref = rcpt.research_ref;
      if (rcpt.repo && !card.repo) card.repo = rcpt.repo;
      const isProtected = card.status === 'DEFERRED' || card.status === 'DEFERRED_YAGNI' || card.status === 'ARCHIVED' || card.status === 'IN_PROGRESS' || card.status === 'CLOSED_NOT_PLANNED' || card.status === 'CLOSED';
      if (!isProtected) {
        if (rcpt.status === 'COMPLETED' || rcpt.status === 'DONE' || rcpt.status === 'CLOSED_NOT_PLANNED' || rcpt.status === 'CLOSED') {
          card.status = rcpt.status === 'CLOSED_NOT_PLANNED' ? 'CLOSED_NOT_PLANNED' : 'COMPLETED';
        } else if (!card.status || card.status === 'STAGED' || card.status === 'PENDING' || card.status.startsWith('STAGED_') || card.status.startsWith('QUARANTINED')) {
          card.status = rcpt.status;
        }
      }
    }
  }

  const cards = Array.from(cardsMap.values());
  for (const card of cards) {
    const raw = card.created_date || card.created_at || card.created || card.timestamp || card.processed_at;
    if (raw) {
      const m = String(raw).match(/^(\d{4}-\d{2}-\d{2})/);
      if (m) card.created_date = m[1];
    }
    if (!card.created_date && card.id) {
      const m = card.id.match(/^act-(\d{4})(\d{2})(\d{2})/);
      if (m) card.created_date = `${m[1]}-${m[2]}-${m[3]}`;
    }
    if (!card.created_date && card.archived_path) {
      const m = card.archived_path.match(/(\d{4}-\d{2}-\d{2})/);
      if (m) card.created_date = m[1];
    }
    if (!card.repo) {
      const dKey = (card.domain || card.target || '').toLowerCase().trim();
      if (DEFAULT_REPO_MAP[dKey]) card.repo = DEFAULT_REPO_MAP[dKey];
    }
  }
  for (const card of cards) {
    let matchedPr = null;
    // A recorded PR URL is authoritative. PR numbers repeat across repositories.
    if (card.pr_url) {
      const urlTrimmed = card.pr_url.trim().toLowerCase();
      matchedPr = prs.find(p => p.url && p.url.trim().toLowerCase() === urlTrimmed);
    } else {
      matchedPr = prs.find(p => prReferencesCard(card, p));
    }
    if (matchedPr) {
      card.pr_url = matchedPr.url;
      card.pr_number = matchedPr.number;
      card.pr_title = matchedPr.title;
      card.pr_state = String(matchedPr.state || '').toUpperCase();
    }
    if (String(card.pr_state || '').toUpperCase() === 'MERGED') {
      if (card.status !== 'ARCHIVED' && card.status !== 'DEFERRED' && card.status !== 'DEFERRED_YAGNI') {
        card.status = 'COMPLETED';
      }
    }
  }

  const closedIssuesByKey = await getClosedIssuesForUrls(cards.map(c => c.issue_url).filter(Boolean));
  applyClosedIssueStates(cards, closedIssuesByKey);

  // Deduplicate twin cards across batch naming variants (e.g. act-01-* vs act-trm-*)
  const statusRank = (s) => {
    const norm = String(s || '').toUpperCase();
    if (norm === 'COMPLETED' || norm === 'DONE' || norm === 'CLOSED' || norm === 'CLOSED_NOT_PLANNED' || norm === 'SUPPRESSED_CLOSED_ISSUE' || norm === 'ARCHIVED') return 6;
    if (isRefusedStatus(norm)) return 5;
    if (norm === 'IN_PROGRESS' || norm === 'PROMOTED') return 4;
    if (norm === 'APPROVED' || norm === 'PROMOTION_LOCKED' || norm === 'DEFERRED' || norm === 'DEFERRED_YAGNI') return 3;
    if (norm === 'RESEARCH' || norm === 'STAGED_FOR_RESEARCH') return 2;
    if (norm === 'STAGED' || norm === 'PENDING' || norm === 'STAGED_FOR_TRIAGE' || norm === 'HEALED_AND_STAGED') return 1;
    return 0;
  };

  const slugCardMap = new Map();
  for (const card of cards) {
    const slug = canonicalCardSlug(card.id);
    if (!slug) {
      slugCardMap.set(card.id, card);
      continue;
    }
    const existing = slugCardMap.get(slug);
    if (!existing) {
      slugCardMap.set(slug, card);
    } else {
      const primary = statusRank(card.status) >= statusRank(existing.status) ? card : existing;
      const secondary = primary === card ? existing : card;

      const primaryHadIssueUrl = Boolean(primary.issue_url);
      primary.issue_url = primary.issue_url || secondary.issue_url || null;
      primary.pr_url = primary.pr_url || secondary.pr_url || null;
      primary.pr_number = primary.pr_number || secondary.pr_number || null;
      primary.pr_branch = primary.pr_branch || secondary.pr_branch || null;
      primary.pr_state = primary.pr_state || secondary.pr_state || null;
      primary.pr_title = primary.pr_title || secondary.pr_title || null;
      primary.research_ref = primary.research_ref || secondary.research_ref || null;
      if (!primary.repo) primary.repo = secondary.repo || null;
      if (!primary.target || primary.target === 'unassigned') primary.target = secondary.target || primary.target;
      if (primary.summary && primary.summary.startsWith('Mobile action item') && secondary.summary && !secondary.summary.startsWith('Mobile action item')) {
        primary.summary = secondary.summary;
      }
      if (!primary.created_at && secondary.created_at) primary.created_at = secondary.created_at;
      if (!primary.created_date && secondary.created_date) primary.created_date = secondary.created_date;

      // Retain the promoted ID if secondary already has issue/PR tracking
      if (secondary.issue_url && !primaryHadIssueUrl) primary.id = secondary.id;

      primary.alias_ids = Array.from(new Set([
        ...(primary.alias_ids || [primary.id]),
        ...(secondary.alias_ids || [secondary.id])
      ]));
      slugCardMap.set(slug, primary);
    }
  }
  const dedupedCards = Array.from(slugCardMap.values());

  for (const card of dedupedCards) {
    const score = scorePriorityIndex(card);
    card.priority_index = score.index;
    card.priority_index_detail = score;
  }

  dedupedCards.reverse();
  trmBacklogCache.set(inboxBase, { timestamp: Date.now(), count: dedupedCards.length, cards: dedupedCards });
  return dedupedCards;
}

export function refreshTrmBacklogAsync(inboxBase = trmInboxDir()) {
  const pending = trmBacklogPendingPromises.get(inboxBase);
  if (pending) return pending;
  const p = buildTrmBacklogCards(inboxBase).finally(() => {
    trmBacklogPendingPromises.delete(inboxBase);
  });
  trmBacklogPendingPromises.set(inboxBase, p);
  return p;
}
export const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 8080;
export const HOST = process.env.ICF_HOST || '127.0.0.1';
export const RETRO_PATH = process.env.HELIX_WEEKLY_RETRO_PATH || resolve(TOOLFORGE_ROOT, '.icf-retros/weekly/latest-weekly-retro.json');
export const REPORTING_HISTORY_SOURCE_SYSTEM = 'icf';
export const REPORTING_HISTORY_SOURCE_ID = 'weekly-retro';
export const TOOLFORGE_MANIFEST = resolve(TOOLFORGE_ROOT, 'manifest.json');

const TELEMETRY_DIR = resolve(TOOLFORGE_ROOT, 'modules/telemetry');
const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const COMMIT_CACHE_TTL_MS = 5 * 60_000;
const DAY_PARAM = /^\d{4}-\d{2}-\d{2}$/;

// Meridian reports carry AI-written text about the operator's day; serve them to this machine only.
export function trmHistoryDirs(toolforgeRoot = TOOLFORGE_ROOT, dashboardDir = DASHBOARD_DIR) {
  return [
    resolve(toolforgeRoot, '_status-feed/trm_history'),
    resolve(dashboardDir, 'trm_history')
  ];
}

export function isLoopback(address) {
  return LOOPBACK_ADDRESSES.has(address);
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

function importTelemetry(file) {
  return import(`file://${resolve(TELEMETRY_DIR, file).replace(/\\/g, '/')}`);
}

export function buildToolforgeSkillRunner(target, manifestPath = TOOLFORGE_MANIFEST, toolforgeRoot = TOOLFORGE_ROOT) {
  try {
    const skill = readToolforgeInventory(manifestPath, toolforgeRoot).skills.find(skill => skill.id === target || skill.name === target);
    return skill?.runnable ? skill.runner : null;
  } catch {
    return null;
  }
}

function formatLocalDay(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function shiftLocalDay(day, delta) {
  const [y, m, d] = day.split('-').map(Number);
  return formatLocalDay(new Date(y, m - 1, d + delta));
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

function isoWeekKey(date) {
  const value = new Date(`${date}T00:00:00.000Z`);
  if (Number.isNaN(value.getTime())) return null;
  const thursday = new Date(value);
  thursday.setUTCDate(value.getUTCDate() + 4 - (value.getUTCDay() || 7));
  const yearStart = new Date(Date.UTC(thursday.getUTCFullYear(), 0, 1));
  return `${thursday.getUTCFullYear()}-W${String(Math.ceil((((thursday - yearStart) / 86400000) + 1) / 7)).padStart(2, '0')}`;
}

function createReportingHistory(options = {}) {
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

const createRetroTransport = (filePath) => new LocalFileAdapterTransport({
  filePath,
  parse: (raw) => JSON.parse(raw)
});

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

function readToolforgeBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    const cleanup = () => {
      req.removeListener('data', data);
      req.removeListener('end', end);
      req.removeListener('error', error);
      req.removeListener('aborted', aborted);
    };
    const fail = code => { cleanup(); reject(Object.assign(new Error('body'), { code })); };
    const data = chunk => {
      bytes += chunk.length;
      if (bytes > 65536) { fail('PAYLOAD_TOO_LARGE'); req.resume(); return; }
      chunks.push(chunk);
    };
    const end = () => { cleanup(); resolve(Buffer.concat(chunks)); };
    const error = () => fail('HTTP_STREAM_FAILED');
    const aborted = () => fail('CANCELLED');
    req.on('data', data);
    req.on('end', end);
    req.on('error', error);
    req.on('aborted', aborted);
  });
}

export function commitTypeForCard(card = {}) {
  const category = String(card.category || '').toUpperCase();
  if (card.action_type === 'deterministic_fix') return 'fix';
  if (category === 'RESEARCH' || category === 'EVALUATE') return 'chore';
  return 'feat';
}

export function buildCardDetailSections(card = {}) {
  const fence = '`'.repeat(3);
  let out = '';
  if (card.context && Object.keys(card.context).length) {
    out += '\n### Context\n' + fence + 'json\n' + JSON.stringify(card.context, null, 2) + '\n' + fence + '\n';
    if (card.context.note && /fetch failed/i.test(card.context.note)) {
      out += '\n> Warning: the source document body was not fetched, so this card holds only filename-derived metadata. Open the original card before acting.\n';
    }
  }
  if (Array.isArray(card.execution_plan) && card.execution_plan.length) {
    out += '\n### Execution plan\n' + card.execution_plan.map(st => (st.step || 1) + '. ' + (st.action || '') + (st.command ? ' - `' + st.command + '`' : '')).join('\n') + '\n';
  }
  if (card.deliverables) {
    out += '\n### Deliverables & acceptance criteria\n' + (typeof card.deliverables === 'string' ? card.deliverables : JSON.stringify(card.deliverables, null, 2)) + '\n';
  }
  if (card.direction) {
    out += '\n### Direction\n' + (typeof card.direction === 'string' ? card.direction : JSON.stringify(card.direction, null, 2)) + '\n';
  }
  if (card.research_ref) {
    out += `\n### Research reference\n- RFC Document: \`${card.research_ref}\`\n`;
  }
  return out;
}

export function cardMentionsId(text, cardId) {
  const id = String(cardId || '').toLowerCase();
  if (!id || text == null || text === '') return false;
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`).test(String(text).toLowerCase());
}

export function cardBodyFetchFailed(card = {}) {
  const ctx = card.context && typeof card.context === 'object' ? card.context : {};
  if (ctx.body_fetch_failed === true) return true;
  if (typeof ctx.note === 'string' && /fetch failed/i.test(ctx.note)) return true;
  if (typeof card.error === 'string' && /body extraction failed|filename metadata/i.test(card.error)) return true;
  return false;
}

function promoteReceiptExists(inboxDir, cardId, kind) {
  if (!inboxDir || !cardId) return false;
  const name = `receipt-${cardId}-${kind}.json`;
  return ['completed/outbox', 'outbox'].some((d) => existsSync(resolve(inboxDir, d, name)));
}

export function findCompletedAliasId(cardId, ledgerRows = []) {
  const cardSlug = canonicalCardSlug(cardId);
  for (const row of ledgerRows) {
    if (!row || row.id === cardId) continue;
    if (row.research_ref) continue;
    const terminal = String(row.status || '').toUpperCase() === 'COMPLETED' || Boolean(row.completed_at);
    if (!terminal) continue;
    if (row.parent_action_id === cardId) return row.id;
    if (cardSlug && canonicalCardSlug(row.id) === cardSlug) return row.id;
    // Sibling remediations keep a different action id; archived_path still names the stub.
    if (cardMentionsId(row.archived_path, cardId)) return row.id;
  }
  return null;
}

// A PR belongs to a card only through an explicit reference: its recorded branch,
// the card id as a whole token in the branch name, or a closing keyword for the
// card's issue. The PR must also be in the card's repository when that is known.
// Title wording alone is not a reference.
export function prReferencesCard(card, pr) {
  const issue = String(card.issue_url || '').match(/github\.com\/([^/]+\/[^/]+)\/issues\/(\d+)/i);
  const cardRepo = issue ? issue[1] : (String(card.repo || '').includes('/') ? card.repo : null);
  const prRepo = String(pr.url || '').match(/github\.com\/([^/]+\/[^/]+)\/pull\//i);
  if (cardRepo && prRepo?.[1].toLowerCase() !== cardRepo.toLowerCase()) return false;
  const branch = String(pr.headRefName || '');
  if (card.pr_branch && branch === card.pr_branch) return true;
  const escape = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (card.id && new RegExp(`(^|[/_-])${escape(card.id)}($|[/_])`, 'i').test(branch)) return true;
  if (!issue) return false;
  const issueRefPattern = new RegExp(`\\b(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?):?\\s+#${issue[2]}\\b`, 'i');
  return issueRefPattern.test(String(pr.title || '')) || issueRefPattern.test(String(pr.body || ''));
}

export function promoteRefusalReason({
  cardId,
  lockRow = null,
  cardData = {},
  inboxDir = null,
  ledgerRows = [],
  hasUserProvidedBody = false
} = {}) {
  if (lockRow?.issue_url) return `card already promoted: ${lockRow.issue_url}`;
  const cardSlug = canonicalCardSlug(cardId);
  if (cardSlug && Array.isArray(ledgerRows)) {
    const activeAlias = ledgerRows.find((r) => r && r.id !== cardId && canonicalCardSlug(r.id) === cardSlug && (r.issue_url || r.pr_url || String(r.status || '').toUpperCase() === 'IN_PROGRESS'));
    if (activeAlias) {
      return `card already promoted via alias ${activeAlias.id}: ${activeAlias.issue_url || activeAlias.pr_url || 'in progress'}`;
    }
  }
  if (lockRow?.promotion_locked || lockRow?.approved || cardData.promotion_locked || cardData.approved) {
    return 'card is approval-locked';
  }
  // An operator-written body replaces a source body that could not be fetched, and nothing else.
  if (!hasUserProvidedBody && (cardBodyFetchFailed(cardData) || cardBodyFetchFailed(lockRow || {}))) {
    return 'source document body was not fetched';
  }
  const status = String(lockRow?.status || cardData.status || '');
  const isHealed = status.trim().toUpperCase() === 'HEALED_AND_STAGED';
  const overridable = hasUserProvidedBody && isQuarantinedStatus(status);
  if (isClosedStatus(status) || (isRefusedStatus(status) && !overridable)) return `card status is ${status}`;
  const rejectedId = lockRow?.id || cardId;
  if (rejectedId && !isHealed && promoteReceiptExists(inboxDir, rejectedId, 'rejected')) return 'rejection receipt exists';
  const isResearchCard = Boolean(lockRow?.research_ref || cardData.research_ref);
  const rowCompleted = Boolean(lockRow) && (isCompletedStatus(lockRow.status) || Boolean(lockRow.completed_at)) && !isResearchCard;
  if (rowCompleted) return 'card already completed';
  const id = lockRow?.id || cardId;
  if (id && !isResearchCard && promoteReceiptExists(inboxDir, id, 'completed')) return 'completion receipt exists';
  const aliasId = findCompletedAliasId(cardId, ledgerRows);
  if (aliasId) return `completed alias exists: ${aliasId}`;
  return null;
}

function ledgerRowFromCard(cardId, card) {
  const row = { id: cardId, status: 'STAGED' };
  for (const key of ['status', 'priority', 'category', 'target', 'domain', 'intent', 'title', 'summary', 'created_at', 'research_ref']) {
    if (card[key] !== undefined) row[key] = card[key];
  }
  return row;
}

export function loadArchivedCard(cardId, lockRow = null, inboxDir = null) {
  const candidatePaths = [];
  if (lockRow?.archived_path) candidatePaths.push(lockRow.archived_path);

  const baseInbox = inboxDir || trmInboxDir();
  const harnessPending = resolve(TOOLFORGE_ROOT, '.harness/tasks/pending');
  const harnessInProgress = resolve(TOOLFORGE_ROOT, '.harness/tasks/in-progress');
  const harnessCompleted = resolve(TOOLFORGE_ROOT, '.harness/tasks/completed');
  const harnessArchive = resolve(TOOLFORGE_ROOT, '.harness/tasks/archive');
  const inboxCompleted = resolve(baseInbox, 'completed');
  const gdriveArchive = resolve(process.env.TRM_GDRIVE_ARCHIVE_DIR || 'G:/My Drive/TRM-Research/04_archive/mobile-inbox');

  candidatePaths.push(
    resolve(harnessPending, `${cardId}.json`),
    resolve(harnessInProgress, `${cardId}.json`),
    resolve(harnessCompleted, `${cardId}.json`),
    resolve(harnessArchive, `${cardId}.json`),
    resolve(harnessPending, `${cardId}.md`),
    resolve(harnessInProgress, `${cardId}.md`),
    resolve(harnessCompleted, `${cardId}.md`),
    resolve(harnessArchive, `${cardId}.md`),
    resolve(inboxCompleted, `${cardId}.json`),
    resolve(inboxCompleted, `${cardId}.md`)
  );

  for (const dir of [harnessPending, harnessInProgress, harnessCompleted, harnessArchive, inboxCompleted, gdriveArchive]) {
    if (existsSync(dir)) {
      try {
        const files = readdirSync(dir);
        for (const f of files) {
          if (f.includes(cardId)) {
            candidatePaths.push(resolve(dir, f));
          }
        }
      } catch {}
    }
  }

  for (const p of candidatePaths) {
    if (p && existsSync(p)) {
      try {
        const stat = statSync(p);
        if (!stat.isFile()) continue;
        const content = readFileSync(p, 'utf8');
        if (p.endsWith('.json') || content.trim().startsWith('{')) {
          return JSON.parse(content);
        } else if (p.endsWith('.md') || content.includes('---')) {
          const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
          if (match) {
            const frontmatter = {};
            for (const line of match[1].split(/\r?\n/)) {
              const idx = line.indexOf(':');
              if (idx > 0) frontmatter[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
            }
            frontmatter.body = content.slice(match[0].length).trim();
            return frontmatter;
          }
        }
      } catch {}
    }
  }
  return null;
}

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

export function createGatewayServer(options = {}) {
  // Pre-warm the TRM backlog, and with it the PR cache, in the background on startup
  refreshTrmBacklogAsync().catch(() => {});

  const toolforgeRoot = resolve(options.toolforgeRoot || TOOLFORGE_ROOT);
  const toolforgeManifestPath = options.toolforgeManifestPath || join(toolforgeRoot, 'manifest.json');
  const toolforgeInvocation = createToolforgeInvocationConsumer({ toolforgeRoot, manifestPath: toolforgeManifestPath,
    nodeExecutable: options.toolforgeNodeExecutable ?? process.execPath,
    workspaceRoots: options.toolforgeWorkspaceRoots ?? [ROOT] }, options.toolforgeInvocationTestApi);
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

  // Single-flight job registry and recent history for webhook/action execution
  const activeJobs = new Map();
  const jobHistory = [];
  const MAX_JOB_HISTORY = 50;
  function recordJobHistory(entry) {
    jobHistory.unshift(entry);
    if (jobHistory.length > MAX_JOB_HISTORY) jobHistory.length = MAX_JOB_HISTORY;
  }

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
    let hasTraversal = false;
    if (req.url) {
      const rawPathname = req.url.split('?')[0];
      const lowerUrl = rawPathname.toLowerCase();
      if (lowerUrl.includes('/..') || lowerUrl.includes('\\..') || lowerUrl.includes('..\\') || lowerUrl.includes('../') || lowerUrl === '..' || lowerUrl.includes('%2e%2e') || lowerUrl.includes('%c0%ae') || lowerUrl.includes('%e0%40%ae') || lowerUrl.includes('%c0%af') || /%(?:2e|c0%ae|e0%40%ae)\./.test(lowerUrl) || /\.\%(?:2e|c0%ae|e0%40%ae)/.test(lowerUrl)) {
        hasTraversal = true;
      } else {
        try {
          let decoded = rawPathname;
          let prev;
          do { prev = decoded; decoded = decodeURIComponent(decoded); } while (prev !== decoded);
          if (decoded.includes('/..') || decoded.includes('\\..') || decoded.includes('..\\') || decoded.includes('../') || decoded === '..') hasTraversal = true;
        } catch (e) {
          hasTraversal = true;
        }
      }
    }
    if (hasTraversal) {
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
          send(toolforgeHttpFailure(null, 'FORBIDDEN')); return;
        }
        if (req.method !== 'POST') { send(toolforgeHttpFailure(null, 'METHOD_NOT_ALLOWED')); return; }
        if (!/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?\s*$/i.test(req.headers['content-type'] || '') ||
            (req.headers['content-encoding'] && req.headers['content-encoding'] !== 'identity')) {
          send(toolforgeHttpFailure(null, 'UNSUPPORTED_CONTENT_TYPE')); return;
        }
        let body;
        try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await readToolforgeBody(req))); }
        catch (cause) {
          send(toolforgeHttpFailure(null, cause.code === 'PAYLOAD_TOO_LARGE' ? cause.code : cause.code === 'HTTP_STREAM_FAILED' ? 'WORKER_FAILED' : 'INVALID_JSON', cause.code === 'HTTP_STREAM_FAILED' ? 'failed' : 'rejected'));
          return;
        }
        if (!body || Array.isArray(body) || typeof body !== 'object' || Object.keys(body).length !== 2 ||
            !Object.hasOwn(body, 'skillId') || !Object.hasOwn(body, 'input')) {
          send(toolforgeHttpFailure(null, 'INVALID_INPUT')); return;
        }
        if (!TOOLFORGE_PILOTS.includes(body.skillId)) { send(toolforgeHttpFailure(null, 'INVALID_TARGET')); return; }
        if (!body.input || typeof body.input !== 'object' || Array.isArray(body.input)) {
          send(toolforgeHttpFailure(body.skillId, 'INVALID_INPUT')); return;
        }
        send(await toolforgeInvocation.invokeSkill(body.skillId, body.input, { signal: controller.signal }));
      } catch {
        send(toolforgeHttpFailure(null, 'WORKER_FAILED', 'failed'));
      } finally {
        res.removeListener('close', disconnected);
        req.removeListener('close', incomplete);
        req.resume();
      }
      return;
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
      return;
    }

    if (pathname === '/api/telemetry/trail') {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=UTF-8',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*'
      });
      res.end(JSON.stringify(getTrailTelemetry(toolforgeRoot)));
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

    // Action Execution & Cache Clearing Endpoints (Loopback Only)
    if (pathname === '/api/actions/clear-cache') {
      if (!isLoopback(req.socket.remoteAddress)) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=UTF-8' });
        res.end(JSON.stringify({ ok: false, error: 'Forbidden: loopback only' }));
        return;
      }
      prCache = { timestamp: 0, byRepo: new Map() };
      clearTrailTelemetryCache();
      broadcastSseEvent('cache_cleared', { timestamp: new Date().toISOString() });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=UTF-8' });
      res.end(JSON.stringify({ ok: true, cleared: ['prCache', 'telemetry', 'trail'] }));
      return;
    }

    if (pathname === '/api/actions/status' || pathname === '/api/webhooks/status') {
      if (!isLoopback(req.socket.remoteAddress)) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=UTF-8' });
        res.end(JSON.stringify({ ok: false, error: 'Forbidden: loopback only' }));
        return;
      }
      if (req.method !== 'GET') {
        res.writeHead(405, { 'Content-Type': 'application/json; charset=UTF-8' });
        res.end(JSON.stringify({ ok: false, error: 'Method Not Allowed' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=UTF-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({
        ok: true,
        activeCount: activeJobs.size,
        activeJobs: Array.from(activeJobs.values()),
        recentHistory: jobHistory
      }));
      return;
    }

    if (pathname === '/api/actions/run' || pathname === '/api/webhooks/trigger') {
      const webhookToken = options.webhookToken ?? process.env.ICF_WEBHOOK_TOKEN;
      const bearerValid = Boolean(webhookToken && req.headers.authorization === `Bearer ${webhookToken}`);
      const loopback = isLoopback(req.socket.remoteAddress);
      if (!loopback && !bearerValid) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=UTF-8' });
        res.end(JSON.stringify({ ok: false, error: 'Forbidden: loopback or valid Bearer token required' }));
        return;
      }
      if (!bearerValid) {
        if (!hasValidLoopbackHostOrigin(req, toolforgeDashboardOrigin)) {
          res.writeHead(403, { 'Content-Type': 'application/json; charset=UTF-8' });
          res.end(JSON.stringify({ ok: false, error: 'Forbidden: valid loopback Host and Origin required' }));
          return;
        }
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { 'Content-Type': 'application/json; charset=UTF-8' });
        res.end(JSON.stringify({ ok: false, error: 'Method Not Allowed' }));
        return;
      }
      if (!hasJsonContentType(req)) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=UTF-8' });
        res.end(JSON.stringify({ ok: false, error: 'Unsupported Content-Type: application/json required' }));
        return;
      }

      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 65536) {
          res.writeHead(413, { 'Content-Type': 'application/json; charset=UTF-8' });
          res.end(JSON.stringify({ ok: false, error: 'Payload too large' }));
          return;
        }
      }

      let payload = {};
      try {
        payload = JSON.parse(body || '{}');
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=UTF-8' });
        res.end(JSON.stringify({ ok: false, error: 'Invalid JSON' }));
        return;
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
        return;
      }

      const jobKey = `${action}:${target || 'default'}`;
      if (activeJobs.has(jobKey) && !payload.force) {
        const active = activeJobs.get(jobKey);
        broadcastSseEvent('action_coalesced', { jobKey, action, target, pid: active.pid, startedAt: active.startedAt, timestamp: new Date().toISOString() });
        res.writeHead(202, { 'Content-Type': 'application/json; charset=UTF-8' });
        res.end(JSON.stringify({ ok: true, action, target, pid: active.pid, startedAt: active.startedAt, status: 'ALREADY_RUNNING', coalesced: true }));
        return;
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
        return;
      } catch (err) {
        activeJobs.delete(jobKey);
        res.writeHead(500, { 'Content-Type': 'application/json; charset=UTF-8' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
        return;
      }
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

      if (pathname === '/api/reporting/pull-requests' || pathname === '/api/reporting/prs') {
        res.setHeader('Content-Type', 'application/json; charset=UTF-8');
        res.setHeader('Access-Control-Allow-Origin', '*');
        try {
          const prs = await getPullRequests();
          res.writeHead(200);
          res.end(JSON.stringify({ status: 'SUCCESS', count: prs.length, prs }));
        } catch (err) {
          res.writeHead(500);
          res.end(JSON.stringify({ status: 'ERROR', error: err.message }));
        }
        return;
      }

      if (pathname === '/api/reporting/trm-backlog') {
        res.setHeader('Content-Type', 'application/json; charset=UTF-8');
        res.setHeader('Access-Control-Allow-Origin', '*');
        try {
          const now = Date.now();
          const forceRefresh = reqUrl.searchParams?.get('refresh') === '1' || reqUrl.searchParams?.get('nocache') === '1';
          const inboxBase = trmInboxDir();
          const sendBacklog = (cards) => {
            const factoryCfg = loadFactoryV2RoutingConfig();
            res.writeHead(200);
            res.end(JSON.stringify({
              status: 'SUCCESS',
              count: cards.length,
              cards,
              writer_seats: displaySeats(readWriterSeats(inboxBase)),
              factory_repos: factoryCfg.allowedRepos,
              factory_triage_label: factoryCfg.triageLabel
            }));
          };

          if (forceRefresh) {
            sendBacklog(await buildTrmBacklogCards(inboxBase));
            return;
          }

          const cached = trmBacklogCache.get(inboxBase);
          if (cached && cached.cards && cached.cards.length > 0) {
            if (now - cached.timestamp >= TRM_BACKLOG_CACHE_TTL_MS) {
              refreshTrmBacklogAsync(inboxBase);
            }
            sendBacklog(cached.cards);
            return;
          }

          sendBacklog(await refreshTrmBacklogAsync(inboxBase));
        } catch (err) {
          res.writeHead(500);
          res.end(JSON.stringify({ status: 'ERROR', error: err.message }));
        }
        return;
      }

      if (pathname === '/api/reporting/trm-backlog/triage-card') {
        res.setHeader('Content-Type', 'application/json; charset=UTF-8');
        try {
          const body = await parseJsonBody(req);
          if (body.status && !isKnownStatus(body.status)) {
            res.writeHead(400);
            res.end(JSON.stringify({ status: 'ERROR', error: `Unknown card status: ${body.status}` }));
            return;
          }
          const ledgerPath = resolve(trmInboxDir(), 'ledger.jsonl');
          let updatedCard = null;
          if (existsSync(ledgerPath)) {
            const lockPath = `${ledgerPath}.lock`;
            withDiskLockSync(lockPath, () => {
              const lines = readFileSync(ledgerPath, 'utf8').trim().split('\n').filter(Boolean);
              const updatedLines = [];
              for (const l of lines) {
                try {
                  const item = JSON.parse(l);
                  if (item.id === body.cardId) {
                    if (body.priority) item.priority = body.priority;
                    if (body.status) item.status = body.status;
                    updatedCard = item;
                  }
                  updatedLines.push(JSON.stringify(item));
                } catch {
                  updatedLines.push(l);
                }
              }
              if (!updatedCard) return;
              const tmpPath = `${ledgerPath}.${process.pid}.${Date.now()}.tmp`;
              writeFileSync(tmpPath, updatedLines.join('\n') + '\n', 'utf8');
              renameSync(tmpPath, ledgerPath);
            });
            invalidateTrmBacklogCache();
            await refreshTrmLedgerMarkdown();
          }
          if (!updatedCard) {
            res.writeHead(404);
            res.end(JSON.stringify({ status: 'ERROR', error: 'Card not found in the ledger', card_id: body.cardId }));
            return;
          }
          res.writeHead(200);
          res.end(JSON.stringify({ status: 'SUCCESS', card: updatedCard }));
        } catch (err) {
          res.writeHead(500);
          res.end(JSON.stringify({ status: 'ERROR', error: err.message }));
        }
        return;
      }

      if (pathname === '/api/reporting/trm-backlog/writer-seat') {
        res.setHeader('Content-Type', 'application/json; charset=UTF-8');
        if (req.method !== 'POST') {
          res.writeHead(405);
          res.end(JSON.stringify({ status: 'ERROR', error: 'Method Not Allowed' }));
          return;
        }
        try {
          const body = await parseJsonBody(req);
          const seats = writeWriterSeat(trmInboxDir(), body.repo, body.holder ?? null);
          broadcastSseEvent('writer.seat', { repo: body.repo, holder: body.holder || null, seats });
          res.writeHead(200);
          res.end(JSON.stringify({ status: 'SUCCESS', writer_seats: seats }));
        } catch (err) {
          res.writeHead(err.statusCode || 500);
          res.end(JSON.stringify({ status: 'ERROR', error: err.message }));
        }
        return;
      }

      if (pathname === '/api/reporting/trm-backlog/approve') {
        res.setHeader('Content-Type', 'application/json; charset=UTF-8');
        if (req.method !== 'POST') {
          res.writeHead(405);
          res.end(JSON.stringify({ status: 'ERROR', error: 'Method Not Allowed' }));
          return;
        }
        try {
          const body = await parseJsonBody(req);
          const cardId = body.cardId;
          const inboxDir = trmInboxDir();
          const ledgerPath = resolve(inboxDir, 'ledger.jsonl');
          const lockPath = `${ledgerPath}.lock`;
          const seatsLockPath = `${writerSeatsPath(inboxDir)}.lock`;
          // A caller or server dry run is a simulation: it must never write the ledger.
          const isDryRun = Boolean(body.dryRun || options.dryRun);
          const isMockExternal = Boolean(options.mockExternal || process.env.NODE_ENV === 'test' || process.env.VITEST || process.env.TAP);

          const { card, decision, patch, updatedCard } = withDiskLockSync(lockPath, () => {
            let foundCard = null;
            const lines = existsSync(ledgerPath) ? readFileSync(ledgerPath, 'utf8').split('\n').filter(Boolean) : [];
            for (const line of lines) {
              if (!line.includes(String(cardId))) continue;
              try {
                const item = JSON.parse(line);
                if (item.id === cardId) foundCard = item;
              } catch {}
            }
            const seats = withDiskLockSync(seatsLockPath, () => readWriterSeats(inboxDir));
            const nextDecision = decideApproval(foundCard, seats, { nonCodeTargets: NON_CODE_TARGETS });
            if (!nextDecision.ok) {
              return { card: foundCard, decision: nextDecision, patch: null, updatedCard: null };
            }
            const nextPatch = approvalPatch();
            if (isDryRun) {
              return { card: foundCard, decision: nextDecision, patch: nextPatch, updatedCard: { ...foundCard, ...nextPatch } };
            }
            let patchedCard = null;
            const updatedLines = lines.map((line) => {
              try {
                const item = JSON.parse(line);
                if (item.id !== cardId) return line;
                patchedCard = { ...item, ...nextPatch };
                return JSON.stringify(patchedCard);
              } catch {
                return line;
              }
            });
            const tmpPath = `${ledgerPath}.${process.pid}.${Date.now()}.tmp`;
            writeFileSync(tmpPath, updatedLines.join('\n') + '\n', 'utf8');
            renameSync(tmpPath, ledgerPath);
            return { card: foundCard, decision: nextDecision, patch: nextPatch, updatedCard: patchedCard };
          });

          if (!decision.ok) {
            res.writeHead(decision.status);
            res.end(JSON.stringify({ status: decision.status === 409 ? 'CONFLICT' : 'ERROR', error: decision.error, card_id: cardId }));
            return;
          }
          invalidateTrmBacklogCache();

          let staged = false;
          let stageResult = null;
          if (!decision.blockedBy) {
            const stageDryRun = isDryRun || isMockExternal;
            try {
              const { stagePr } = await import(pathToFileURL(resolve(TOOLFORGE_SCRIPTS_ROOT, 'trm-stage-pr.mjs')).href);
              stageResult = stagePr(cardId, {
                dryRun: stageDryRun,
                createBranch: !stageDryRun,
                inboxDir,
                ledgerPath
              });
              staged = true;
            } catch (err) {
              if (!isDryRun && existsSync(ledgerPath)) {
                withDiskLockSync(lockPath, () => {
                  const rawLines = readFileSync(ledgerPath, 'utf8').split('\n').filter(Boolean);
                  const rolledBack = rawLines.map((line) => {
                    try {
                      const item = JSON.parse(line);
                      if (item.id !== cardId) return line;
                      delete item.approved;
                      delete item.promotion_locked;
                      delete item.approved_at;
                      return JSON.stringify(item);
                    } catch {
                      return line;
                    }
                  });
                  const tmpPath = `${ledgerPath}.${process.pid}.${Date.now()}.tmp`;
                  writeFileSync(tmpPath, rolledBack.join('\n') + '\n', 'utf8');
                  renameSync(tmpPath, ledgerPath);
                });
                invalidateTrmBacklogCache();
              }
              res.writeHead(502);
              res.end(JSON.stringify({
                status: 'ERROR',
                error: `Staging failed: ${err.message}`,
                staged: false,
                stage_error: err.message,
                card_id: cardId
              }));
              return;
            }
          }

          const payload = {
            cardId,
            target: updatedCard?.target || card.target || null,
            blocked_by: decision.blockedBy,
            staged,
            stage_error: null,
            approved_at: patch.approved_at
          };
          if (!isDryRun) broadcastSseEvent('action.promoted', payload);
          res.writeHead(200);
          res.end(JSON.stringify({
            status: 'SUCCESS',
            ...(isDryRun ? { dryRun: true } : {}),
            event: 'action.promoted',
            card: updatedCard,
            staged,
            blocked_by: decision.blockedBy,
            stage_error: null,
            results: stageResult
          }));
        } catch (err) {
          res.writeHead(500);
          res.end(JSON.stringify({ status: 'ERROR', error: err.message }));
        }
        return;
      }

      if (pathname === '/api/reporting/trm-backlog/promote') {
        res.setHeader('Content-Type', 'application/json; charset=UTF-8');
        try {
          const body = await parseJsonBody(req);
          const cardId = body.cardId;

          // Re-promotion lock: refuse completed, in-flight, or already-promoted cards under the ledger lock.
          const promoteInboxDir = trmInboxDir();
          const lockLedgerPath = resolve(promoteInboxDir, 'ledger.jsonl');
          const lockPath = `${lockLedgerPath}.lock`;

          const writeLedgerAtomic = (lines) => {
            const tmpPath = `${lockLedgerPath}.${process.pid}.${Date.now()}.tmp`;
            writeFileSync(tmpPath, lines.join('\n') + '\n', 'utf8');
            renameSync(tmpPath, lockLedgerPath);
          };

          // A caller or server dry run is a simulation: it must never write the ledger.
          const isDryRun = Boolean(body.dryRun || options.dryRun);
          const isMockExternal = Boolean(options.mockExternal || process.env.NODE_ENV === 'test' || process.env.VITEST || process.env.TAP);

          const hasUserProvidedBody = Boolean(
            body.body &&
            typeof body.body === 'string' &&
            body.body.trim().length > 20
          );

          const preflight = withDiskLockSync(lockPath, () => {
            let lockRow = null;
            const ledgerRows = [];
            const rawLines = existsSync(lockLedgerPath) ? readFileSync(lockLedgerPath, 'utf8').split('\n').filter(Boolean) : [];
            for (const line of rawLines) {
              try {
                const item = JSON.parse(line);
                ledgerRows.push(item);
                if (item.id === cardId) lockRow = item;
              } catch {}
            }

            const archivedCard = loadArchivedCard(cardId, lockRow, promoteInboxDir);
            const cardData = {
              ...(lockRow || {}),
              ...(archivedCard || {})
            };

            if (!lockRow && !archivedCard) {
              return { errorStatus: 404, errorMsg: `Card '${cardId}' was not found in the ledger or any card store.` };
            }

            const reason = reservationActive(lockRow?.promoting_at, PROMOTE_RESERVATION_TTL_MS)
              ? 'promotion already in progress'
              : reservationActive(lockRow?.spiking_at, SPIKE_RESERVATION_TTL_MS)
              ? 'spike already in progress'
              : promoteRefusalReason({
                  cardId,
                  lockRow,
                  cardData,
                  inboxDir: promoteInboxDir,
                  ledgerRows,
                  hasUserProvidedBody
                });

            if (reason) {
              if (!isDryRun && lockRow && promoteReceiptExists(promoteInboxDir, lockRow.id, 'completed') && lockRow.status !== 'COMPLETED') {
                const reconciled = rawLines.map(l => {
                  try {
                    const item = JSON.parse(l);
                    if (item.id === lockRow.id) item.status = 'COMPLETED';
                    return JSON.stringify(item);
                  } catch { return l; }
                });
                writeLedgerAtomic(reconciled);
              }
              return { refused: true, reason, cardId: lockRow?.id || cardId };
            }

            const target = cardData.target || cardData.domain || 'core';
            const repo = body.repo || resolveTargetRepo(target);

            if (NON_CODE_TARGETS.has(String(target).toLowerCase()) && !body.repo) {
              return { errorStatus: 400, errorMsg: `CANNOT_PROMOTE_RESEARCH: Target '${target}' is a local research topic, not a code repository. Assign an explicit repository or manage via research notes.` };
            }

            if (!repo || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
              return { errorStatus: 400, errorMsg: `UNROUTABLE_TARGET: Target '${target}' has no mapped repository or repository format is invalid. Explicitly specify a valid repository before promotion.` };
            }

            if (!isDryRun) {
              const reservedAt = new Date().toISOString();
              // A card stored outside the ledger gets a row, so the lock and the outcome have a home.
              const lines = lockRow ? rawLines : [...rawLines, JSON.stringify(ledgerRowFromCard(cardId, cardData))];
              const reservedLines = lines.map(l => {
                try {
                  const item = JSON.parse(l);
                  if (item.id === cardId) {
                    item.promoting_at = reservedAt;
                    item.promoting_pid = process.pid;
                  }
                  return JSON.stringify(item);
                } catch { return l; }
              });
              writeLedgerAtomic(reservedLines);
            }

            return { refused: false, cardData, target, repo, addedRow: !lockRow && !isDryRun };
          });

          if (preflight.refused) {
            res.writeHead(409);
            res.end(JSON.stringify({ status: 'CONFLICT', error: `Promote refused: ${preflight.reason}`, card_id: preflight.cardId }));
            return;
          }
          if (preflight.errorStatus) {
            res.writeHead(preflight.errorStatus, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ status: 'ERROR', error: preflight.errorMsg }));
            return;
          }

          const { cardData, target, repo, addedRow } = preflight;
          const commitType = commitTypeForCard(cardData);
          const clearPromoteReservation = () => {
            if (!existsSync(lockLedgerPath)) return;
            withDiskLockSync(lockPath, () => {
              const rawLines = readFileSync(lockLedgerPath, 'utf8').split('\n').filter(Boolean);
              const cleaned = rawLines.flatMap(l => {
                try {
                  const item = JSON.parse(l);
                  if (item.id === cardId) {
                    if (addedRow) return [];
                    delete item.promoting_at;
                    delete item.promoting_pid;
                  }
                  return JSON.stringify(item);
                } catch { return l; }
              });
              writeLedgerAtomic(cleaned);
            });
          };

          const intent = cardData.intent || cardData.title || cardId;
          const title = body.title || `${commitType}(${target}): ${intent}`;

          let bodyText = body.body;
          if (!bodyText || bodyText === `Promoted from action card ${cardId}`) {
            bodyText = `### Overview\n${cardData.summary || cardData.intent || ''}\n\n### Card Context\n- Card ID: \`${cardId}\`\n- Target: \`${target}\`\n- Priority: \`${cardData.priority || 'P2'}\`\n\n### PR & Issue Traceability\n- When opening a Pull Request for this issue, include \`Closes #<issue_number>\` in the PR description.\n- Use conventional commit title: \`${commitType}(${target}): ${intent} (closes #<issue_number>)\`\n\n### Requirements\n- [ ] Review implementation requirements\n- [ ] Implement and verify via TDD\n` + buildCardDetailSections(cardData);
          }
          const explicitLabels = Array.isArray(body.labels)
            ? body.labels.filter(Boolean)
            : (body.labels ? String(body.labels).split(',').map(s => s.trim()).filter(Boolean) : []);
          const labelList = explicitLabels.length > 0 ? explicitLabels : defaultPromoteLabelsForRepo(repo);

          let issueUrl = null;

          if (isDryRun) {
            res.writeHead(200);
            res.end(JSON.stringify({ status: 'SUCCESS', dryRun: true, issue_url: null, labels: labelList, card: cardData }));
            return;
          }

          if (isMockExternal) {
            issueUrl = `https://github.com/${repo}/issues/mock-${Date.now()}`;
          } else {
            const tmpDir = os.tmpdir();
            const tmpFile = resolve(tmpDir, `trm-promote-${Date.now()}-${Math.random().toString(36).slice(2)}.md`);
            writeFileSync(tmpFile, bodyText, 'utf8');
            const runGhAsync = (args, timeout = 60000) => {
              return new Promise((resolvePromise, rejectPromise) => {
                cp.execFile('gh', args, {
                  encoding: 'utf8',
                  timeout,
                  windowsHide: true,
                  env: { ...process.env, GH_NO_UPDATE_NOTIFIER: '1', GH_PROMPT_DISABLED: '1' }
                }, (err, stdout, stderr) => {
                  if (err) {
                    err.stderr = stderr;
                    rejectPromise(err);
                  } else {
                    resolvePromise(stdout);
                  }
                });
              });
            };

            try {
              // First attempt: with requested labels
              if (labelList.length > 0) {
                try {
                  const args = ['issue', 'create', '--repo', repo, '--title', title, '--body-file', tmpFile];
                  for (const lbl of labelList) {
                    args.push('--label', lbl);
                  }
                  const out = await runGhAsync(args, 60000);
                  issueUrl = out.trim().split(/\r?\n/).pop();
                } catch (err) {
                  if (err.code === 'ETIMEDOUT' || err.killed) {
                    throw err;
                  }
                  // If failed (e.g. label does not exist on target repo), retry without labels
                  console.warn(`[promote] gh issue create with labels failed on ${repo}: ${err.message}. Retrying without labels.`);
                }
              }

              // Second attempt: without labels if first attempt failed or had no labels
              if (!issueUrl) {
                try {
                  const args = ['issue', 'create', '--repo', repo, '--title', title, '--body-file', tmpFile];
                  const out = await runGhAsync(args, 60000);
                  issueUrl = out.trim().split(/\r?\n/).pop();
                } catch (err) {
                  clearPromoteReservation();
                  console.error(`[promote] gh issue create failed on ${repo}: ${err.message}`);
                  res.writeHead(502, { 'Content-Type': 'application/json' });
                  res.end(JSON.stringify({ status: 'ERROR', error: `gh issue create failed: ${err.message}` }));
                  return;
                }
              }
            } catch (fatalErr) {
              clearPromoteReservation();
              console.error(`[promote] gh issue create timed out or failed on ${repo}: ${fatalErr.message}`);
              res.writeHead(504, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ status: 'ERROR', error: `gh issue create failed: ${fatalErr.message}` }));
              return;
            } finally {
              try { unlinkSync(tmpFile); } catch {}
            }
          }

          const ledgerPath = lockLedgerPath;
          let updatedCard = null;
          if (existsSync(ledgerPath)) {
            withDiskLockSync(lockPath, () => {
              const lines = readFileSync(ledgerPath, 'utf8').trim().split('\n').filter(Boolean);
              const updatedLines = [];
              for (const l of lines) {
                try {
                  const item = JSON.parse(l);
                  if (item.id === body.cardId) {
                    delete item.promoting_at;
                    delete item.promoting_pid;
                    item.issue_url = issueUrl;
                    item.status = 'IN_PROGRESS';
                    updatedCard = item;
                  }
                  updatedLines.push(JSON.stringify(item));
                } catch {
                  updatedLines.push(l);
                }
              }
              writeLedgerAtomic(updatedLines);
            });
            invalidateTrmBacklogCache();
            await refreshTrmLedgerMarkdown();
          }

          if (!updatedCard) {
            updatedCard = { id: body.cardId, status: 'IN_PROGRESS', issue_url: issueUrl };
          }

          if (!isMockExternal && issueUrl && !issueUrl.includes('mock-')) {
            try {
              const enricherScript = resolve(TOOLFORGE_SCRIPTS_ROOT, 'trm-post-promote-enricher.mjs');
              if (existsSync(enricherScript)) {
                const child = cp.spawn(process.execPath, [enricherScript, `--card-id=${body.cardId}`, `--issue-url=${issueUrl}`], {
                  detached: true,
                  stdio: 'ignore'
                });
                child.unref();
              }
            } catch (enrichErr) {
              console.warn(`[promote] Failed to spawn post-promote enricher: ${enrichErr.message}`);
            }
          }

          invalidateTrmBacklogCache();
          res.writeHead(200);
          res.end(JSON.stringify({ status: 'SUCCESS', issue_url: issueUrl, card: updatedCard }));
        } catch (err) {
          res.writeHead(500);
          res.end(JSON.stringify({ status: 'ERROR', error: err.message }));
        }
        return;
      }

      if (pathname === '/api/reporting/trm-backlog/run-spike') {
        res.setHeader('Content-Type', 'application/json; charset=UTF-8');
        try {
          const body = await parseJsonBody(req);
          const cardId = body.cardId;
          if (!cardId) {
            res.writeHead(400);
            res.end(JSON.stringify({ status: 'ERROR', error: 'Missing cardId' }));
            return;
          }

          const promoteInboxDir = trmInboxDir();
          const lockLedgerPath = resolve(promoteInboxDir, 'ledger.jsonl');

          const lockPath = `${lockLedgerPath}.lock`;
          const isDryRun = Boolean(body.dryRun || options.dryRun);
          const isMockExternal = Boolean(options.mockExternal || process.env.NODE_ENV === 'test');
          const updateRows = (update) => {
            if (!existsSync(lockLedgerPath)) return;
            const rows = readFileSync(lockLedgerPath, 'utf8').split('\n').filter(Boolean).map((line) => {
              try {
                const item = JSON.parse(line);
                if (item.id !== cardId) return line;
                update(item);
                return JSON.stringify(item);
              } catch { return line; }
            });
            const tmpPath = `${lockLedgerPath}.${process.pid}.${Date.now()}.tmp`;
            writeFileSync(tmpPath, rows.join('\n') + '\n', 'utf8');
            renameSync(tmpPath, lockLedgerPath);
          };

          // Load the engine before reserving, so a failed import cannot leave the card reserved.
          const kbSyncRoot = resolve(TOOLFORGE_ROOT, 'kb-sync');
          const { evaluateActionCard } = await import(pathToFileURL(resolve(kbSyncRoot, 'modules/trm/gap-triage-engine.mjs')).href);

          let lockRow = null;
          const refusal = withDiskLockSync(lockPath, () => {
            for (const line of existsSync(lockLedgerPath) ? readFileSync(lockLedgerPath, 'utf8').split('\n') : []) {
              if (!line || !line.includes(String(cardId))) continue;
              try {
                const item = JSON.parse(line);
                if (item.id === cardId) lockRow = item;
              } catch {}
            }
            if (!lockRow) return null;
            if (reservationActive(lockRow.spiking_at, SPIKE_RESERVATION_TTL_MS)) return 'spike already in progress';
            if (reservationActive(lockRow.promoting_at, PROMOTE_RESERVATION_TTL_MS)) return 'promotion already in progress';
            if (isTerminalStatus(lockRow.status) || lockRow.completed_at) return `card status is ${lockRow.status}`;
            if (!isDryRun) {
              updateRows((item) => {
                item.spiking_at = new Date().toISOString();
                item.spiking_pid = process.pid;
              });
            }
            return null;
          });
          if (refusal) {
            res.writeHead(409);
            res.end(JSON.stringify({ status: 'CONFLICT', error: `Spike refused: ${refusal}`, card_id: cardId }));
            return;
          }

          const archivedCard = loadArchivedCard(cardId, lockRow, promoteInboxDir);
          const cardData = {
            ...(lockRow || {}),
            ...(archivedCard || {})
          };

          const outputDir = resolve(kbSyncRoot, 'wiki/research');
          const outboxDir = resolve(promoteInboxDir, 'outbox');

          let spikeResult;
          try {
            spikeResult = await evaluateActionCard(cardData, {
              outputDir,
              outboxDir,
              writeReceipt: true,
              commentOnIssue: !(isDryRun || isMockExternal) && Boolean(cardData.issue_url),
              dryRun: isDryRun || isMockExternal
            });
          } catch (err) {
            if (!isDryRun) {
              withDiskLockSync(lockPath, () => updateRows((item) => {
                delete item.spiking_at;
                delete item.spiking_pid;
              }));
            }
            throw err;
          }

          if (!isDryRun) {
            withDiskLockSync(lockPath, () => updateRows((item) => {
              delete item.spiking_at;
              delete item.spiking_pid;
              item.status = 'DONE';
              item.completed_at = new Date().toISOString();
              item.research_ref = spikeResult.rfcPath || spikeResult.rfcFilename || item.research_ref;
            }));
            await refreshTrmLedgerMarkdown();
            invalidateTrmBacklogCache();
          }

          res.writeHead(200);
          res.end(JSON.stringify({ status: 'SUCCESS', ...(isDryRun ? { dryRun: true } : {}), result: spikeResult }));
        } catch (err) {
          res.writeHead(500);
          res.end(JSON.stringify({ status: 'ERROR', error: err.message }));
        }
        return;
      }

      if (pathname === '/api/reporting/trm-backlog/batch-triage') {
        res.setHeader('Content-Type', 'application/json; charset=UTF-8');
        try {
          const body = await parseJsonBody(req);
          const isDryRun = Boolean(body.dryRun || options.dryRun || options.mockExternal || process.env.NODE_ENV === 'test');
          const lane = String(body.lane || 'all').trim().toLowerCase();
          if (!['all', 'spikes', 'coding'].includes(lane)) {
            res.writeHead(400);
            res.end(JSON.stringify({ status: 'ERROR', error: `Invalid batch-triage lane: ${body.lane}` }));
            return;
          }
          const limit = body.limit === undefined || body.limit === null || body.limit === '' ? null : Number(body.limit);
          if (limit !== null && (!Number.isInteger(limit) || limit <= 0)) {
            res.writeHead(400);
            res.end(JSON.stringify({ status: 'ERROR', error: `Invalid batch-triage limit: ${body.limit}` }));
            return;
          }
          const target = body.target ? String(body.target).trim() : null;
          const stagePr = Boolean(body.stagePr);
          const inboxDir = trmInboxDir();
          if (target && (stagePr || lane === 'coding' || lane === 'all')) {
            const seatsLockPath = `${writerSeatsPath(inboxDir)}.lock`;
            const seats = withDiskLockSync(seatsLockPath, () => readWriterSeats(inboxDir));
            const blockedBy = writerBlock(seats, target);
            if (blockedBy) {
              res.writeHead(409);
              res.end(JSON.stringify({
                status: 'CONFLICT',
                error: `Dispatch blocked. ${blockedBy} is the writer on ${target}.`,
                blocked_by: blockedBy
              }));
              return;
            }
          }

          const { processBatchTriage } = await import(pathToFileURL(resolve(TOOLFORGE_SCRIPTS_ROOT, 'trm-batch-triage.mjs')).href);
          const results = await processBatchTriage({
            dryRun: isDryRun,
            lane,
            limit,
            target,
            stagePr,
            inboxDir
          });
          await refreshTrmLedgerMarkdown();
          invalidateTrmBacklogCache();

          res.writeHead(200);
          res.end(JSON.stringify({ status: 'SUCCESS', results }));
        } catch (err) {
          res.writeHead(500);
          res.end(JSON.stringify({ status: 'ERROR', error: err.message }));
        }
        return;
      }

      if (pathname === '/api/reporting/trm-backlog/stage-pr') {
        res.setHeader('Content-Type', 'application/json; charset=UTF-8');
        try {
          const body = await parseJsonBody(req);
          const cardId = body.cardId;
          if (!cardId) {
            res.writeHead(400);
            res.end(JSON.stringify({ status: 'ERROR', error: 'cardId is required' }));
            return;
          }
          const isDryRun = Boolean(body.dryRun || options.dryRun || options.mockExternal || process.env.NODE_ENV === 'test');
          const createBranch = Boolean(body.createBranch);

          const promoteInboxDir = trmInboxDir();
          const lockLedgerPath = resolve(promoteInboxDir, 'ledger.jsonl');
          const lockPath = `${lockLedgerPath}.lock`;
          const seatsLockPath = `${writerSeatsPath(promoteInboxDir)}.lock`;
          const gate = withDiskLockSync(lockPath, () => {
            let stageCard = null;
            if (existsSync(lockLedgerPath)) {
              for (const line of readFileSync(lockLedgerPath, 'utf8').split('\n')) {
                if (!line || !line.includes(String(cardId))) continue;
                try {
                  const item = JSON.parse(line);
                  if (item.id === cardId) stageCard = item;
                } catch {}
              }
            }
            const archivedCard = loadArchivedCard(cardId, stageCard, promoteInboxDir);
            const cardData = stageCard || archivedCard;
            if (!cardData) {
              return { status: 404, body: { status: 'ERROR', error: `Card '${cardId}' was not found in the ledger or any card store.` } };
            }
            if (reservationActive(cardData.promoting_at, PROMOTE_RESERVATION_TTL_MS)) {
              return { status: 409, body: { status: 'CONFLICT', error: 'stage-pr refused: promotion already in progress', card_id: cardId } };
            }
            if (reservationActive(cardData.spiking_at, SPIKE_RESERVATION_TTL_MS)) {
              return { status: 409, body: { status: 'CONFLICT', error: 'stage-pr refused: spike already in progress', card_id: cardId } };
            }
            if (isClosedStatus(cardData.status) || isCompletedStatus(cardData.status) || isRefusedStatus(cardData.status)) {
              return { status: 409, body: { status: 'CONFLICT', error: `stage-pr refused: card status is ${cardData.status}`, card_id: cardId } };
            }
            const seats = withDiskLockSync(seatsLockPath, () => readWriterSeats(promoteInboxDir));
            const blockedBy = writerBlock(seats, cardData.target || cardData.domain || body.target);
            if (blockedBy) {
              return {
                status: 409,
                body: {
                  status: 'CONFLICT',
                  error: `Dispatch blocked. ${blockedBy} is the writer on ${cardData.target || body.target || 'that repo'}.`,
                  blocked_by: blockedBy,
                  card_id: cardId
                }
              };
            }
            return { ok: true };
          });
          if (!gate.ok) {
            res.writeHead(gate.status);
            res.end(JSON.stringify(gate.body));
            return;
          }
          const { stagePr } = await import(pathToFileURL(resolve(TOOLFORGE_ROOT, 'scripts/trm-stage-pr.mjs')).href);
          const results = stagePr(cardId, {
            dryRun: isDryRun,
            createBranch,
            inboxDir: promoteInboxDir,
            ledgerPath: lockLedgerPath
          });
          await refreshTrmLedgerMarkdown();
          invalidateTrmBacklogCache();

          res.writeHead(200);
          res.end(JSON.stringify({ status: 'SUCCESS', results }));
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
        } catch (err) {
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
          } catch (err) {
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
    }

    // 2. Static Dashboard & Web Assets
    const reportingModulePaths = {
      '/modules/wiki/weekly-reporting-dashboard.mjs': 'reporting/weekly-reporting-dashboard.mjs',
      '/modules/wiki/src/weekly-retro-contract.mjs': 'reporting/src/weekly-retro-contract.mjs',
      '/modules/wiki/src/category-contract.mjs': 'reporting/src/category-contract.mjs',
      '/modules/wiki/src/action-continuity.mjs': 'reporting/src/action-continuity.mjs'
    };
    if (reportingModulePaths[pathname]) {
      const modulePath = resolve(ROOT, reportingModulePaths[pathname]);
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(readFileSync(modulePath));
      return;
    }
    let relativePath = pathname === '/' || pathname === '/dashboard' || pathname === '/dashboard/' || pathname === '/dashboard.html' || pathname === '/modules/wiki/dashboard.html'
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
