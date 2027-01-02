import cp from 'node:child_process';
import { replaceFileSync } from '../replace-file.mjs';
import { existsSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync, promises as fsPromises } from 'node:fs';
import os from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { approvalPatch, decideApproval, displaySeats, readWriterSeats, writeWriterSeat, writerBlock, writerSeatsPath } from '../approval.mjs';
import {
  isClosedStatus, isCompletedStatus, isKnownStatus, isQuarantinedStatus, isRefusedStatus, isTerminalStatus,
  PROMOTE_RESERVATION_TTL_MS, reservationActive, SPIKE_RESERVATION_TTL_MS
} from '../card-lifecycle.mjs';
import { withDiskLockSync } from '../disk-lock.mjs';
import { scorePriorityIndex } from '../priority-index.mjs';
import {
  DEFAULT_REPO_MAP,
  NON_CODE_TARGETS,
  TOOLFORGE_ROOT,
  TOOLFORGE_SCRIPTS_ROOT,
  parseJsonBody,
  resolveTargetRepo
} from './config.mjs';
import { applyClosedIssueStates, getClosedIssuesForUrls, getPullRequests } from './github.mjs';

let trmBacklogCache = new Map();
let trmBacklogPendingPromises = new Map();
const TRM_BACKLOG_CACHE_TTL_MS = 30_000;

export const TRM_BACKLOG_WRITE_PATHS = new Set([
  '/api/reporting/trm-backlog/triage-card',
  '/api/reporting/trm-backlog/writer-seat',
  '/api/reporting/trm-backlog/approve',
  '/api/reporting/trm-backlog/promote',
  '/api/reporting/trm-backlog/run-spike',
  '/api/reporting/trm-backlog/batch-triage',
  '/api/reporting/trm-backlog/stage-pr'
]);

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
    // Read the ledger synchronously. An async read keeps a handle open across event-loop turns, and on
    // Windows a write in this process that replaces ledger.jsonl (rename) fails with EPERM while it is open.
    const raw = readFileSync(ledgerPath, 'utf8');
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

export async function handleTrmBacklogRoutes(req, res, pathname, reqUrl, { options, broadcastSseEvent }) {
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
        return true;
      }

      const cached = trmBacklogCache.get(inboxBase);
      if (cached && cached.cards && cached.cards.length > 0) {
        if (now - cached.timestamp >= TRM_BACKLOG_CACHE_TTL_MS) {
          refreshTrmBacklogAsync(inboxBase);
        }
        sendBacklog(cached.cards);
        return true;
      }

      sendBacklog(await refreshTrmBacklogAsync(inboxBase));
    } catch (err) {
      res.writeHead(500);
      res.end(JSON.stringify({ status: 'ERROR', error: err.message }));
    }
    return true;
  }

  if (pathname === '/api/reporting/trm-backlog/triage-card') {
    res.setHeader('Content-Type', 'application/json; charset=UTF-8');
    try {
      const body = await parseJsonBody(req);
      if (body.status && !isKnownStatus(body.status)) {
        res.writeHead(400);
        res.end(JSON.stringify({ status: 'ERROR', error: `Unknown card status: ${body.status}` }));
        return true;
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
          replaceFileSync(tmpPath, ledgerPath);
        });
        invalidateTrmBacklogCache();
        await refreshTrmLedgerMarkdown();
      }
      if (!updatedCard) {
        res.writeHead(404);
        res.end(JSON.stringify({ status: 'ERROR', error: 'Card not found in the ledger', card_id: body.cardId }));
        return true;
      }
      res.writeHead(200);
      res.end(JSON.stringify({ status: 'SUCCESS', card: updatedCard }));
    } catch (err) {
      res.writeHead(500);
      res.end(JSON.stringify({ status: 'ERROR', error: err.message }));
    }
    return true;
  }

  if (pathname === '/api/reporting/trm-backlog/writer-seat') {
    res.setHeader('Content-Type', 'application/json; charset=UTF-8');
    if (req.method !== 'POST') {
      res.writeHead(405);
      res.end(JSON.stringify({ status: 'ERROR', error: 'Method Not Allowed' }));
      return true;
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
    return true;
  }

  if (pathname === '/api/reporting/trm-backlog/approve') {
    res.setHeader('Content-Type', 'application/json; charset=UTF-8');
    if (req.method !== 'POST') {
      res.writeHead(405);
      res.end(JSON.stringify({ status: 'ERROR', error: 'Method Not Allowed' }));
      return true;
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
        replaceFileSync(tmpPath, ledgerPath);
        return { card: foundCard, decision: nextDecision, patch: nextPatch, updatedCard: patchedCard };
      });

      if (!decision.ok) {
        res.writeHead(decision.status);
        res.end(JSON.stringify({ status: decision.status === 409 ? 'CONFLICT' : 'ERROR', error: decision.error, card_id: cardId }));
        return true;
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
              replaceFileSync(tmpPath, ledgerPath);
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
          return true;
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
    return true;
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
        replaceFileSync(tmpPath, lockLedgerPath);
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
        return true;
      }
      if (preflight.errorStatus) {
        res.writeHead(preflight.errorStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ERROR', error: preflight.errorMsg }));
        return true;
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
        return true;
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
              return true;
            }
          }
        } catch (fatalErr) {
          clearPromoteReservation();
          console.error(`[promote] gh issue create timed out or failed on ${repo}: ${fatalErr.message}`);
          res.writeHead(504, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'ERROR', error: `gh issue create failed: ${fatalErr.message}` }));
          return true;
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
    return true;
  }

  if (pathname === '/api/reporting/trm-backlog/run-spike') {
    res.setHeader('Content-Type', 'application/json; charset=UTF-8');
    try {
      const body = await parseJsonBody(req);
      const cardId = body.cardId;
      if (!cardId) {
        res.writeHead(400);
        res.end(JSON.stringify({ status: 'ERROR', error: 'Missing cardId' }));
        return true;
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
        replaceFileSync(tmpPath, lockLedgerPath);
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
        return true;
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
    return true;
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
        return true;
      }
      const limit = body.limit === undefined || body.limit === null || body.limit === '' ? null : Number(body.limit);
      if (limit !== null && (!Number.isInteger(limit) || limit <= 0)) {
        res.writeHead(400);
        res.end(JSON.stringify({ status: 'ERROR', error: `Invalid batch-triage limit: ${body.limit}` }));
        return true;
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
          return true;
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
    return true;
  }

  if (pathname === '/api/reporting/trm-backlog/stage-pr') {
    res.setHeader('Content-Type', 'application/json; charset=UTF-8');
    try {
      const body = await parseJsonBody(req);
      const cardId = body.cardId;
      if (!cardId) {
        res.writeHead(400);
        res.end(JSON.stringify({ status: 'ERROR', error: 'cardId is required' }));
        return true;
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
        return true;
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
    return true;
  }

  return false;
}
