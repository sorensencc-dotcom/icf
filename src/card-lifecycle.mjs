// Single definition of card statuses, shared by every backlog write route.
const COMPLETED = ['COMPLETED', 'DONE'];
const CLOSED = ['CLOSED', 'CLOSED_NOT_PLANNED', 'SUPPRESSED_CLOSED_ISSUE', 'ARCHIVED'];
const REFUSED = ['REJECTED', 'REJECTED_STUB', 'FAILED'];
const OPEN = [
  'STAGED', 'PENDING', 'STAGED_FOR_TRIAGE', 'STAGED_FOR_HUMAN_REVIEW', 'HEALED_AND_STAGED', 'RESEARCH', 'STAGED_FOR_RESEARCH',
  'IN_PROGRESS', 'PROMOTED', 'DEFERRED', 'DEFERRED_YAGNI'
];
const KNOWN = new Set([...COMPLETED, ...CLOSED, ...REFUSED, ...OPEN]);

export const PROMOTE_RESERVATION_TTL_MS = 5 * 60 * 1000;
export const SPIKE_RESERVATION_TTL_MS = 30 * 60 * 1000;

const normalize = (status) => String(status || '').trim().toUpperCase();

export const isCompletedStatus = (status) => COMPLETED.includes(normalize(status));
export const isClosedStatus = (status) => CLOSED.includes(normalize(status));
export const isQuarantinedStatus = (status) => normalize(status).startsWith('QUARANTINED');
export const isRefusedStatus = (status) => /^(REJECTED|FAILED|QUARANTINED)/.test(normalize(status));
export const isTerminalStatus = (status) => isCompletedStatus(status) || isClosedStatus(status) || REFUSED.includes(normalize(status));
export const isKnownStatus = (status) => KNOWN.has(normalize(status)) || isQuarantinedStatus(status);

// A reservation left by a crashed process expires instead of blocking the card forever.
export function reservationActive(reservedAt, ttlMs, now = Date.now()) {
  const at = reservedAt ? Date.parse(reservedAt) : NaN;
  return Number.isFinite(at) && now - at < ttlMs;
}
