import cp from 'node:child_process';
import { resolve } from 'node:path';
import { TOOLFORGE_ROOT } from './config.mjs';

const PR_REPOS = ['sorensencc-dotcom/toolforge', 'sorensencc-dotcom/sigil'];
const PR_CACHE_TTL_MS = 60_000;
const PR_MAX_STALE_MS = 5 * 60_000;
let prCache = { timestamp: 0, byRepo: new Map() };
let prRefresh = null;

const ISSUE_CACHE_TTL_MS = 60_000;
const ISSUE_MAX_STALE_MS = 5 * 60_000;
let issueCache = { timestamp: 0, byRepo: new Map() };
let issueRefresh = null;

export function clearPrCache() {
  prCache = { timestamp: 0, byRepo: new Map() };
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

export async function getClosedIssuesForUrls(urls) {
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

export async function handleGithubRoutes(req, res, pathname) {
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
    return true;
  }
  return false;
}
