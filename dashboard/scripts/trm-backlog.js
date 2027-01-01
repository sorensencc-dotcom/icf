// TRM Action Backlog triage, promotion, research spikes, and writer seats

  let cachedTrmBacklogCards = [];
  let cachedWriterSeats = [];
  let cachedFactoryRepos = ['toolforge', 'sigil'];
  let cachedFactoryTriageLabel = 'factory:triage';
  let currentTrmBacklogFilter = 'OPEN';
  let trmBacklogLoaded = false;
  let trmBacklogError = null;
  let trmBacklogInFlight = null;

  async function loadTrmBacklog() {
    if (trmBacklogInFlight) return trmBacklogInFlight;

    const quickBadge = document.getElementById('trmBacklogQuickBadge');
    const quickTotal = document.getElementById('trmQuickTotalCount');
    const quickStaged = document.getElementById('trmQuickStagedCount');
    const quickProgress = document.getElementById('trmQuickInProgressCount');
    const quickDeferred = document.getElementById('trmQuickDeferredCount');

    trmBacklogInFlight = (async () => {
      try {
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timerId = controller ? setTimeout(() => controller.abort(), 15000) : null;
        const res = await fetch('/api/reporting/trm-backlog', {
          cache: 'no-store',
          signal: controller ? controller.signal : undefined
        });
        if (timerId) clearTimeout(timerId);

        if (!res.ok) {
          trmBacklogLoaded = true;
          trmBacklogError = `Server returned HTTP ${res.status}`;
          if (quickBadge) quickBadge.textContent = '● ERROR';
          renderTrmBacklogTable();
          return;
        }
        const data = await res.json();
        cachedTrmBacklogCards = data.cards || [];
        cachedWriterSeats = Array.isArray(data.writer_seats) ? data.writer_seats : cachedWriterSeats;
        if (Array.isArray(data.factory_repos)) cachedFactoryRepos = data.factory_repos;
        if (data.factory_triage_label) cachedFactoryTriageLabel = data.factory_triage_label;
        trmBacklogLoaded = true;
        trmBacklogError = null;

        // Update Tab 01 quick stats
        const total = cachedTrmBacklogCards.length;
        const staged = cachedTrmBacklogCards.filter(c => c.status === 'STAGED' || c.status === 'PENDING' || c.status === 'STAGED_FOR_TRIAGE' || c.status === 'STAGED_FOR_RESEARCH').length;
        const inProgress = cachedTrmBacklogCards.filter(c => c.status === 'IN_PROGRESS').length;
        const deferred = cachedTrmBacklogCards.filter(c => c.status === 'DEFERRED' || c.status === 'DEFERRED_YAGNI').length;

        if (quickTotal) quickTotal.textContent = String(total);
        if (quickStaged) quickStaged.textContent = String(staged);
        if (quickProgress) quickProgress.textContent = String(inProgress);
        if (quickDeferred) quickDeferred.textContent = String(deferred);
        if (quickBadge) quickBadge.textContent = staged > 0 ? `● ${staged} NEEDS TRIAGE` : '● ALL TRIAGED';

        filterTrmBacklog(currentTrmBacklogFilter);
      } catch (e) {
        console.error('Failed to load TRM backlog', e);
        trmBacklogLoaded = true;
        trmBacklogError = `Connection failed (${e.name === 'AbortError' ? 'Request timed out' : (e.message || 'Server offline')}).`;
        if (quickBadge) quickBadge.textContent = '● OFFLINE';
        renderTrmBacklogTable();
      } finally {
        trmBacklogInFlight = null;
      }
    })();

    return trmBacklogInFlight;
  }

  function filterTrmBacklog(filter) {
    currentTrmBacklogFilter = filter;

    const filterBtns = {
      'OPEN': document.getElementById('btnBacklogFilterOpen'),
      'ALL': document.getElementById('btnBacklogFilterAll'),
      'STAGED': document.getElementById('btnBacklogFilterStaged'),
      'RESEARCH': document.getElementById('btnBacklogFilterResearch'),
      'IN_PROGRESS': document.getElementById('btnBacklogFilterProgress'),
      'DEFERRED': document.getElementById('btnBacklogFilterDeferred'),
      'COMPLETED': document.getElementById('btnBacklogFilterCompleted')
    };
    Object.entries(filterBtns).forEach(([k, btn]) => {
      if (btn) {
        if (k === filter) btn.classList.add('active');
        else btn.classList.remove('active');
      }
    });

    renderTrmBacklogTable();
  }
  window.filterTrmBacklog = filterTrmBacklog;

  let trmBacklogSortColumn = null;
  let trmBacklogSortAsc = true;

  function sortTrmBacklog(col) {
    if (trmBacklogSortColumn === col) {
      trmBacklogSortAsc = !trmBacklogSortAsc;
    } else {
      trmBacklogSortColumn = col;
      trmBacklogSortAsc = true;
    }
    renderTrmBacklogTable();
  }
  window.sortTrmBacklog = sortTrmBacklog;


  async function reportTriageRefusal(res) {
    const data = await res.json().catch(() => ({}));
    if (typeof showToast === 'function') showToast(`Card not updated: ${data.error || res.status}`);
  }

  async function updateCardPriority(cardId, priority) {
    try {
      const res = await fetch('/api/reporting/trm-backlog/triage-card', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cardId, priority })
      });
      if (!res.ok) await reportTriageRefusal(res);
      loadTrmBacklog();
    } catch (e) {
      console.error('Failed to update priority', e);
      if (typeof showToast === 'function') showToast(`Could not update priority for ${cardId}: ${e.message}`);
    }
  }

  async function updateCardStatus(cardId, status) {
    try {
      const res = await fetch('/api/reporting/trm-backlog/triage-card', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cardId, status })
      });
      if (!res.ok) await reportTriageRefusal(res);
      loadTrmBacklog();
    } catch (e) {
      console.error('Failed to update status', e);
      if (typeof showToast === 'function') showToast(`Could not update status for ${cardId}: ${e.message}`);
    }
  }

  const BACKLOG_DOMAIN_TO_REPO = {
    'toolforge': 'sorensencc-dotcom/toolforge',
    'sigil': 'sorensencc-dotcom/sigil',
    'rewrite-mcp': 'sorensencc-dotcom/rewrite-mcp',
    'rewrite-docs': 'sorensencc-dotcom/rewrite-docs',
    'rewrite': 'sorensencc-dotcom/rewrite-mcp',
    'kb-sync': 'sorensencc-dotcom/kb-sync',
    'personal-os': 'sorensencc-dotcom/personal-os',
    'icf': 'sorensencc-dotcom/icf',
    'ironledger': 'sorensencc-dotcom/IronLedger',
    'research': 'sorensencc-dotcom/kb-sync',
    'cic': 'sorensencc-dotcom/kb-sync',
    'cic-kb': 'sorensencc-dotcom/kb-sync',
    'whichllm': 'sorensencc-dotcom/kb-sync',
    'sandboxes': 'sorensencc-dotcom/kb-sync',
    'strategic-intelligence': 'sorensencc-dotcom/kb-sync',
    'cross-fleet': 'sorensencc-dotcom/toolforge',
    'agent-harness': 'sorensencc-dotcom/toolforge',
    'trm': 'sorensencc-dotcom/toolforge',
    'rewritelabs.io': 'sorensencc-dotcom/rewrite-docs'
  };

  function resolveRepoForCard(card) {
    if (card.repo && card.repo !== 'IronLedger' && card.repo.includes('/')) return card.repo;
    const domainKey = (card.domain || card.target || '').toLowerCase().trim();
    if (BACKLOG_DOMAIN_TO_REPO[domainKey]) return BACKLOG_DOMAIN_TO_REPO[domainKey];

    const textToScan = `${card.id || ''} ${card.intent || ''} ${card.title || ''} ${card.target_notebook_name || ''} ${card.summary || ''}`.toLowerCase();
    if (textToScan.includes('kbsync') || textToScan.includes('kb-sync') || textToScan.includes('williamson') || textToScan.includes('bombard') || textToScan.includes('redaction') || textToScan.includes('research') || textToScan.includes('wiki') || textToScan.includes('gap-')) {
      return 'sorensencc-dotcom/kb-sync';
    }
    if (textToScan.includes('sigil') || textToScan.includes('relay')) return 'sorensencc-dotcom/sigil';
    if (textToScan.includes('ironledger') || textToScan.includes('ledger') || textToScan.includes('finances') || textToScan.includes('tax lot')) return 'sorensencc-dotcom/IronLedger';
    if (textToScan.includes('icf') || textToScan.includes('forge') || textToScan.includes('dashboard')) return 'sorensencc-dotcom/icf';
    if (textToScan.includes('rewrite-docs') || textToScan.includes('rewritelabs')) return 'sorensencc-dotcom/rewrite-docs';
    if (textToScan.includes('rewrite')) return 'sorensencc-dotcom/rewrite-mcp';

    if (card.research_ref || card.category === 'RESEARCH' || card.status === 'STAGED_FOR_RESEARCH' || (card.action_type === 'antigravity_triage' && domainKey.includes('research'))) {
      return 'sorensencc-dotcom/kb-sync';
    }
    return 'sorensencc-dotcom/toolforge';
  }

  function setPromoteRepo(repo) {
    const repoInput = document.getElementById('promoteRepoInput');
    if (repoInput) repoInput.value = repo;
  }


  function openPromoteModal(cardId) {
    const card = cachedTrmBacklogCards.find(c => c.id === cardId);
    if (!card) return;

    const modal = document.getElementById('promoteModal');
    const cardIdInput = document.getElementById('promoteCardIdInput');
    const titleInput = document.getElementById('promoteTitleInput');
    const repoInput = document.getElementById('promoteRepoInput');
    const labelsInput = document.getElementById('promoteLabelsInput');
    const bodyInput = document.getElementById('promoteBodyInput');

    if (cardIdInput) cardIdInput.value = card.id;
    const prefix = commitTypeForCard(card);
    const target = card.target || card.domain || 'core';
    const intent = card.intent || card.title || card.id;
    if (titleInput) titleInput.value = `${prefix}(${target}): ${intent}`;
    const resolvedRepo = resolveRepoForCard(card);
    if (repoInput) repoInput.value = resolvedRepo;
    const shortRepo = String(resolvedRepo || '').trim().toLowerCase().split('/').pop();
    const isFactoryRepo = cachedFactoryRepos.includes(shortRepo);
    const defaultLabels = [];
    if (card.tags && card.tags.length) defaultLabels.push(...card.tags);
    if (isFactoryRepo && !defaultLabels.some(l => String(l).startsWith('factory:'))) {
      defaultLabels.unshift(cachedFactoryTriageLabel || 'factory:triage');
    } else if (defaultLabels.length === 0) {
      defaultLabels.push('enhancement');
    }
    if (labelsInput) labelsInput.value = defaultLabels.join(', ');
    if (bodyInput) {
      bodyInput.value = `### Overview\n${card.summary || card.intent || ''}\n\n### Card Context\n- Card ID: \`${card.id}\`\n- Target: \`${card.target || card.domain || 'toolforge'}\`\n- Priority: \`${card.priority || 'P2'}\`\n\n### PR & Issue Traceability\n- When opening a Pull Request for this issue, include \`Closes #<issue_number>\` in the PR description.\n- Use conventional commit title: \`${commitTypeForCard(card)}(${card.target || 'core'}): ${card.intent || card.id} (closes #<issue_number>)\`\n\n### Requirements\n- [ ] Review implementation requirements\n- [ ] Implement and verify via TDD\n` + buildCardDetailSections(card);
      // Lets submit tell an edited body from this generated one.
      bodyInput.dataset.generated = bodyInput.value;
    }

    const errBox = document.getElementById('promoteModalError');
    if (errBox) {
      errBox.textContent = '';
      errBox.style.display = 'none';
    }
    if (modal) modal.style.display = 'flex';
  }

  function closePromoteModal() {
    const modal = document.getElementById('promoteModal');
    if (modal) modal.style.display = 'none';
  }

  async function submitPromoteModal() {
    const cardId = document.getElementById('promoteCardIdInput')?.value;
    const title = document.getElementById('promoteTitleInput')?.value;
    const repo = (document.getElementById('promoteRepoInput')?.value || '').trim();
    const labelsStr = document.getElementById('promoteLabelsInput')?.value || '';
    const bodyInput = document.getElementById('promoteBodyInput');
    // An unedited body is not an operator override. Omit it so the server gates still apply.
    const body = bodyInput && bodyInput.value !== bodyInput.dataset.generated ? bodyInput.value : undefined;

    const errBox = document.getElementById('promoteModalError');
    const setModalError = (msg) => {
      if (!errBox) return;
      errBox.textContent = msg || '';
      errBox.style.display = msg ? 'block' : 'none';
    };
    setModalError('');

    if (!repo) {
      const msg = 'Target repository is required before promotion (e.g. sorensencc-dotcom/kb-sync).';
      setModalError(msg);
      showToast(msg);
      document.getElementById('promoteRepoInput')?.focus();
      return;
    }

    const labels = labelsStr.split(',').map(s => s.trim()).filter(Boolean);
    const submitBtn = document.getElementById('promoteSubmitBtn') || document.querySelector('#promoteModal .panel-action');
    const originalText = submitBtn ? submitBtn.textContent : '';
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = 'Creating Issue...';
      submitBtn.style.opacity = '0.7';
      submitBtn.style.cursor = 'wait';
    }

    try {
      const res = await fetch('/api/reporting/trm-backlog/promote', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cardId, title, repo, body, labels })
      });
      const data = await res.json();
      if (res.ok && data.status === 'SUCCESS') {
        closePromoteModal();
        showToast(`Issue created: ${data.issue_url || 'Success'}`);
        loadTrmBacklog();
      } else {
        const msg = `Promotion failed for ${cardId}: ${data.error || `HTTP ${res.status}`}`;
        setModalError(msg);
        showToast(msg);
      }
    } catch (e) {
      console.error('Promotion error', e);
      const msg = `Promotion request error for ${cardId}: ${e.message}`;
      setModalError(msg);
      showToast(msg);
    } finally {
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = originalText;
        submitBtn.style.opacity = '1';
        submitBtn.style.cursor = '';
      }
    }
  }

  function confirmTrmAction({ title, body, confirmLabel = 'Confirm' }) {
    return new Promise((resolveConfirm) => {
      const modal = document.getElementById('trmConfirmModal');
      const titleEl = document.getElementById('trmConfirmTitle');
      const bodyEl = document.getElementById('trmConfirmBody');
      const okBtn = document.getElementById('trmConfirmOkBtn');
      const cancelBtn = document.getElementById('trmConfirmCancelBtn');
      const closeBtn = document.getElementById('trmConfirmCloseBtn');
      if (!modal || !titleEl || !bodyEl || !okBtn || !cancelBtn) {
        resolveConfirm(false);
        return;
      }
      titleEl.textContent = title;
      bodyEl.textContent = body;
      okBtn.textContent = confirmLabel;
      modal.style.display = 'flex';

      const finish = (result) => {
        modal.style.display = 'none';
        okBtn.removeEventListener('click', onOk);
        cancelBtn.removeEventListener('click', onCancel);
        closeBtn?.removeEventListener('click', onCancel);
        modal.removeEventListener('click', onBackdrop);
        document.removeEventListener('keydown', onKey);
        resolveConfirm(result);
      };
      const onOk = () => finish(true);
      const onCancel = () => finish(false);
      const onBackdrop = (e) => { if (e.target === modal) finish(false); };
      const onKey = (e) => { if (e.key === 'Escape') finish(false); };

      okBtn.addEventListener('click', onOk);
      cancelBtn.addEventListener('click', onCancel);
      closeBtn?.addEventListener('click', onCancel);
      modal.addEventListener('click', onBackdrop);
      document.addEventListener('keydown', onKey);
      okBtn.focus();
    });
  }

  async function runResearchSpike(cardId) {
    const confirmed = await confirmTrmAction({
      title: `Run research spike on ${cardId}?`,
      body: 'Executes an autonomous research spike for this card and records the resulting RFC.',
      confirmLabel: 'Run Spike'
    });
    if (!confirmed) return;
    try {
      showToast(`Running research spike for ${cardId}...`);
      const res = await fetch('/api/reporting/trm-backlog/run-spike', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cardId })
      });
      const data = await res.json();
      if (res.ok && data.status === 'SUCCESS') {
        showToast(`Spike completed: ${data.result?.rfcFilename || 'Success'}`);
        loadTrmBacklog();
      } else {
        showToast(`Spike failed for ${cardId}: ${data.error || 'Unknown error'}`);
      }
    } catch (e) {
      console.error('Spike error', e);
      showToast(`Spike request error for ${cardId}: ${e.message}`);
    }
  }

  async function runBatchTriage() {
    const confirmed = await confirmTrmAction({
      title: 'Run Batch Triage?',
      body: 'Runs across all pending action cards: executes autonomous spikes for research cards, promotes/enriches coding cards, and stages PRs.',
      confirmLabel: 'Run Batch Triage'
    });
    if (!confirmed) return;
    try {
      showToast('Running batch triage...');
      const res = await fetch('/api/reporting/trm-backlog/batch-triage', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dryRun: false, stagePr: true })
      });
      const data = await res.json();
      if (res.ok && data.status === 'SUCCESS') {
        const { spikesExecuted, codingPromoted, prStaged, errors } = data.results || {};
        showToast(`Batch Triage complete: ${spikesExecuted} spikes, ${codingPromoted} promoted, ${prStaged} staged for PR${errors?.length ? `, ${errors.length} errors` : ''}`);
        loadTrmBacklog();
      } else {
        showToast(`Batch triage failed: ${data.error || 'Unknown error'}`);
      }
    } catch (e) {
      console.error('Batch triage error', e);
      showToast('Batch triage request error: ' + e.message);
    }
  }

  function renderWriterSeats() {
    const bar = document.getElementById('writerSeatBar');
    if (!bar) return;
    const fallback = [
      { repo: 'toolforge', holder: null },
      { repo: 'sigil', holder: null },
      { repo: 'rewrite-mcp', holder: null },
      { repo: 'icf', holder: null }
    ];
    const seats = cachedWriterSeats.length ? cachedWriterSeats : fallback;
    bar.innerHTML = seats.map(seat => {
      const held = Boolean(seat.holder);
      const tone = held ? 'color:var(--accent-terracotta);border-color:var(--accent-terracotta);font-weight:700;' : '';
      return `<button type="button" class="btn-secondary" title="Click to cycle writer seat for ${escapeHtml(seat.repo)}" aria-label="Writer seat for ${escapeHtml(seat.repo)}: ${escapeHtml(seat.holder || 'free')}. Click to cycle." style="font-size:0.72rem; padding:0.2rem 0.5rem; ${tone}" onclick="cycleWriterSeat('${escapeHtml(seat.repo)}')">${escapeHtml(seat.repo)} · ${escapeHtml(seat.holder || 'free')}</button>`;
    }).join('');
  }

  async function cycleWriterSeat(repo) {
    const order = [null, 'Claude Code', 'Muse', 'Helix'];
    const current = (cachedWriterSeats.find(seat => seat.repo === repo) || {}).holder || null;
    const next = order[(order.indexOf(current) + 1) % order.length];
    try {
      const res = await fetch('/api/reporting/trm-backlog/writer-seat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repo, holder: next })
      });
      const data = await res.json();
      if (!res.ok) {
        showToast(data.error || `Could not update writer seat for ${repo}`);
        return;
      }
      cachedWriterSeats = data.writer_seats || [];
      renderTrmBacklogTable();
    } catch (e) {
      showToast(`Writer seat error for ${repo}: ${e.message}`);
    }
  }

  async function approveCard(cardId) {
    const confirmed = await confirmTrmAction({
      title: `Approve ${cardId}?`,
      body: 'Locks promotion for this card and stages a PR only if the repo writer seat is free.',
      confirmLabel: 'Approve Card'
    });
    if (!confirmed) return;
    try {
      showToast(`Approving ${cardId}...`);
      const res = await fetch('/api/reporting/trm-backlog/approve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cardId })
      });
      const data = await res.json();
      if (!res.ok || data.status !== 'SUCCESS') {
        showToast(data.error || `Approval refused for ${cardId}`);
        return;
      }
      if (data.blocked_by) showToast(`Locked. ${data.blocked_by} holds the repo, so stage-pr did not run.`);
      else if (data.staged) showToast(`Approved. Staged ${data.results?.branchName || cardId}.`);
      else showToast(`Approved and locked. Stage-pr did not finish${data.stage_error ? ': ' + data.stage_error : '.'}`);
      loadTrmBacklog();
    } catch (e) {
      showToast(`Approval error for ${cardId}: ${e.message}`);
    }
  }

  async function stagePrForCard(cardId) {
    const confirmed = await confirmTrmAction({
      title: `Stage PR for ${cardId}?`,
      body: 'Creates a PR branch and test scaffold for this card.',
      confirmLabel: 'Stage PR'
    });
    if (!confirmed) return;
    try {
      showToast(`Staging PR contract for ${cardId}...`);
      const res = await fetch('/api/reporting/trm-backlog/stage-pr', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cardId, createBranch: true })
      });
      const data = await res.json();
      if (res.ok && data.status === 'SUCCESS') {
        showToast(`PR staged: ${data.results?.branchName}`);
        loadTrmBacklog();
      } else {
        showToast(`Stage PR failed for ${cardId}: ${data.error || 'Unknown error'}`);
      }
    } catch (e) {
      console.error('Stage PR error', e);
      showToast(`Stage PR error for ${cardId}: ${e.message}`);
    }
  }

