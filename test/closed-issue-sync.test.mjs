import test from 'node:test';
import assert from 'node:assert/strict';
import { parseGitHubIssueUrl, applyClosedIssueStates } from '../src/server.mjs';

test('parseGitHubIssueUrl parses repo, number, and normalized key', () => {
  assert.deepEqual(
    parseGitHubIssueUrl('https://github.com/sorensencc-dotcom/kb-sync/issues/190'),
    { repo: 'sorensencc-dotcom/kb-sync', number: 190, key: 'sorensencc-dotcom/kb-sync#190' }
  );
  assert.equal(parseGitHubIssueUrl('https://github.com/sorensencc-dotcom/kb-sync/pull/190'), null);
  assert.equal(parseGitHubIssueUrl(null), null);
});

test('applyClosedIssueStates marks staged cards with closed GitHub issues as COMPLETED or CLOSED_NOT_PLANNED', () => {
  const cards = [
    { id: 'act-kbsync-190', status: 'STAGED', issue_url: 'https://github.com/sorensencc-dotcom/kb-sync/issues/190' },
    { id: 'act-kbsync-191', status: 'IN_PROGRESS', issue_url: 'https://github.com/sorensencc-dotcom/kb-sync/issues/191' },
    { id: 'act-kbsync-192', status: 'STAGED', issue_url: 'https://github.com/sorensencc-dotcom/kb-sync/issues/192' },
    { id: 'act-kbsync-arch', status: 'ARCHIVED', issue_url: 'https://github.com/sorensencc-dotcom/kb-sync/issues/190' }
  ];
  const closedByKey = new Map([
    ['sorensencc-dotcom/kb-sync#190', { number: 190, state: 'CLOSED', stateReason: 'COMPLETED' }],
    ['sorensencc-dotcom/kb-sync#191', { number: 191, state: 'CLOSED', stateReason: 'NOT_PLANNED' }]
  ]);

  applyClosedIssueStates(cards, closedByKey);

  assert.equal(cards[0].status, 'COMPLETED');
  assert.equal(cards[0].issue_state, 'CLOSED');
  assert.equal(cards[1].status, 'CLOSED_NOT_PLANNED');
  assert.equal(cards[1].issue_state, 'CLOSED');
  assert.equal(cards[2].status, 'STAGED');
  assert.equal(cards[2].issue_state, undefined);
  assert.equal(cards[3].status, 'ARCHIVED');
  assert.equal(cards[3].issue_state, 'CLOSED');
});
