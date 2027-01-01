// Fleet definitions, mobile outbox, GitHub PRs, storage, trail telemetry, and SSE

  const FLEET_DEFINITIONS = [
    {
      id: 'notebook-ingester',
      name: 'Notebook-Ingester',
      fullName: 'NotebookLM & Knowledge Ingester',
      category: '\\Ironbots\\',
      schedule: 'Daily 02:00 AM',
      responsibility: 'Ingests research accessions & wiki nodes into SQLite FTS5 index',
      logonType: 'soren (S4U) · Highest',
      artifact: '_status-feed/notebook_ingester_report.json',
      cliCmd: "Start-ScheduledTask -TaskName 'Notebook-Ingester' -TaskPath '\\Ironbots\\'",
      npmCmd: "npm --prefix 'C:\\dev\\icf' run bot:notebook:ingest"
    },
    {
      id: 'kb-sentinel',
      name: 'KB-Sentinel',
      fullName: 'KB-Sentinel Drift & Autoheal',
      category: '\\Ironbots\\',
      schedule: 'Daily 03:00 AM',
      responsibility: 'Wiki frontmatter linting, broken wikilink check & autohealing',
      logonType: 'soren (S4U) · Highest',
      artifact: '_status-feed/kb_sentinel_report.json',
      cliCmd: "Start-ScheduledTask -TaskName 'KB-Sentinel' -TaskPath '\\Ironbots\\'",
      npmCmd: "npm --prefix 'C:\\dev\\icf' run bot:kb:sentinel"
    },
    {
      id: 'trm-bot',
      name: 'TRM-Bot',
      fullName: 'TRM Gap Triage & RFC Drafter',
      category: '\\Ironbots\\',
      schedule: 'Daily 04:00 AM',
      responsibility: 'Research gap triage, SQLite FTS5 matching & RFC note drafting',
      logonType: 'soren (S4U) · Highest',
      artifact: '_status-feed/trm_bot_report.json',
      cliCmd: "Start-ScheduledTask -TaskName 'TRM-Bot' -TaskPath '\\Ironbots\\'",
      npmCmd: "npm --prefix 'C:\\dev\\icf' run bot:trm:triage"
    },
    {
      id: 'watchlist-miner',
      name: 'Watchlist-Miner',
      fullName: 'Watchlist & Competitor Drift Miner',
      category: '\\Ironbots\\',
      schedule: 'Daily 05:00 AM',
      responsibility: 'Tracks upstream model architecture baselines and flags competitor drift',
      logonType: 'soren (S4U) · Highest',
      artifact: '_status-feed/watchlist_miner_report.json',
      cliCmd: "Start-ScheduledTask -TaskName 'Watchlist-Miner' -TaskPath '\\Ironbots\\'",
      npmCmd: "npm --prefix 'C:\\dev\\icf' run bot:watchlist:mine"
    },
    {
      id: 'daemon-healer',
      name: 'Daemon-Healer',
      fullName: 'Daemon-Healer Port 8080 Supervisor',
      category: '\\Ironbots\\',
      schedule: 'Every 15 Minutes',
      responsibility: 'Probes port 8080 health; auto-kills stale PIDs & restarts server from C:\\dev',
      logonType: 'soren (S4U) · Highest',
      artifact: '_status-feed/daemon_health.json',
      cliCmd: "Start-ScheduledTask -TaskName 'Daemon-Healer' -TaskPath '\\Ironbots\\'",
      npmCmd: "npm --prefix 'C:\\dev\\icf' run bot:daemon:heal"
    },
    {
      id: 'ironledger-sentinel',
      name: 'IronLedger-Sentinel',
      fullName: 'IronLedger Sentinel & Workbench Supervisor',
      category: '\\Ironbots\\',
      schedule: 'Every 15 Minutes',
      responsibility: 'Probes Workbench port 8000, verifies double-entry balance invariants & heals Docker container',
      logonType: 'soren (S4U) · Highest',
      artifact: '_status-feed/ironledger_health.json',
      cliCmd: "Start-ScheduledTask -TaskName 'IronLedger-Sentinel' -TaskPath '\\Ironbots\\'",
      npmCmd: "npm --prefix 'C:\\dev' run bot:ironledger:sentinel"
    },
    {
      id: 'ci-watchdog',
      name: 'CI-Watchdog',
      fullName: 'CI-Watchdog Workflow Failure Triage',
      category: '\\Ironbots\\',
      schedule: 'Daily 06:00 AM',
      responsibility: 'Polls GitHub Actions for failures; extracts delivery-guard error logs',
      logonType: 'soren (S4U) · Highest',
      artifact: '_status-feed/ci_alerts.json',
      cliCmd: "Start-ScheduledTask -TaskName 'CI-Watchdog' -TaskPath '\\Ironbots\\'",
      npmCmd: "npm --prefix 'C:\\dev\\icf' run bot:ci:watchdog"
    },
    {
      id: 'ironbots-reporter',
      name: 'Ironbots-Reporter',
      fullName: 'Ironbots Fleet Reporter & Scorer',
      category: '\\Ironbots\\',
      schedule: 'Daily 06:30 AM',
      responsibility: 'Aggregates 24h fleet telemetry, computes health score & renders daily digest',
      logonType: 'soren (S4U) · Highest',
      artifact: '_status-feed/ironbots_daily_report.json',
      cliCmd: "Start-ScheduledTask -TaskName 'Ironbots-Reporter' -TaskPath '\\Ironbots\\'",
      npmCmd: "npm --prefix 'C:\\dev\\icf' run bot:report"
    },
    {
      id: 'storage-pruner',
      name: 'Storage-Pruner',
      fullName: 'Storage-Pruner SQLite & Telemetry Compactor',
      category: '\\Ironbots\\',
      schedule: 'Weekly Sat 03:30 AM',
      responsibility: 'Vacuums SQLite databases, purges stale staging sandboxes & compacts telemetry',
      logonType: 'soren (S4U) · Highest',
      artifact: '_status-feed/storage_pruner_status.json',
      cliCmd: "Start-ScheduledTask -TaskName 'Storage-Pruner' -TaskPath '\\Ironbots\\'",
      npmCmd: "node 'C:\\dev\\scripts\\storage-pruner.mjs'"
    },
    {
      id: 'trm-drive-sync',
      name: 'TRM-Drive-Sync',
      fullName: 'TRM-Drive-Sync Ingress Watcher',
      category: '\\Ironbots\\',
      schedule: 'Every 4 Hours',
      responsibility: 'Syncs mobile research notes & triage cards between Drive and local repo',
      logonType: 'soren (Password) · Highest',
      artifact: '_status-feed/trm_ingress_status.json',
      cliCmd: "Start-ScheduledTask -TaskName 'TRM-Drive-Sync' -TaskPath '\\Ironbots\\'",
      npmCmd: 'powershell.exe -File C:\\dev\\kb-sync\\scripts\\schedule-task-wrapper-TRM-Drive-Sync.ps1'
    }
  ];


  let currentOutboxFilter = 'active'; // Default to active/pending to reduce noise!
  let cachedOutboxReceipts = [];

  function setOutboxFilter(filter) {
    currentOutboxFilter = filter;
    ['Active', 'All', 'Completed'].forEach(name => {
      const btn = document.getElementById(`btnOutboxFilter${name}`);
      if (btn) {
        if (name.toLowerCase() === filter) {
          btn.classList.add('active');
        } else {
          btn.classList.remove('active');
        }
      }
    });
    renderOutboxReceipts();
  }

  function renderOutboxReceipts() {
    const container = document.getElementById('mobileOutboxStreamContainer');
    if (!container) return;

    let filtered = cachedOutboxReceipts;
    if (currentOutboxFilter === 'active') {
      filtered = cachedOutboxReceipts.filter(r => r.status !== 'COMPLETED');
    } else if (currentOutboxFilter === 'completed') {
      filtered = cachedOutboxReceipts.filter(r => r.status === 'COMPLETED');
    }

    if (filtered.length === 0) {
      const msg = currentOutboxFilter === 'active'
        ? 'No active pending items in queue.'
        : (currentOutboxFilter === 'completed' ? 'No completed receipts found.' : 'No receipts in outbox buffer.');
      container.innerHTML = `<div style="font-size: 0.85rem; color: var(--ash); font-style: italic; padding: 0.5rem 0;">${msg}</div>`;
      return;
    }

    container.innerHTML = filtered.map(r => {
      const isQuarantined = r.status === 'QUARANTINED' || r.status === 'QUARANTINE_MOVE_FAILED';
      const isCompleted = r.status === 'COMPLETED';
      const badgeClass = isQuarantined ? 'high' : (isCompleted ? 'live' : 'progress');
      const badgeText = isQuarantined ? 'QUARANTINED' : (r.status || 'PENDING');
      const color = isQuarantined ? 'var(--ember)' : (isCompleted ? '#5a9e6f' : 'var(--brass)');
      const timeStr = (r.timestamp || r.completed_at || r.dispatched_at) ? new Date(r.timestamp || r.completed_at || r.dispatched_at).toLocaleTimeString() : 'Just now';
      const cardTitle = r.card_title || r.summary || r.action_id || r.file;
      const handler = r.action_type || (r.execution_plan && r.execution_plan[0]?.handler) || 'ironbot';
      const issueNumber = r.issue_url ? r.issue_url.split('/').pop() : null;
      const prNumber = r.pr_number || (r.pr_url ? r.pr_url.split('/').pop() : null);

      return `
        <div style="background: rgba(44, 36, 32, 0.4); border-left: 3px solid ${color}; padding: 0.55rem 0.75rem; border-top: 1px solid rgba(154, 144, 136, 0.1); border-right: 1px solid rgba(154, 144, 136, 0.1); border-bottom: 1px solid rgba(154, 144, 136, 0.1);">
          <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.25rem;">
            <span class="status-badge ${badgeClass}" style="font-size: 0.55rem;">● ${escapeHtml(badgeText)}</span>
            <span style="font-size: 0.7rem; color: var(--ash); font-family: monospace;">${escapeHtml(timeStr)}</span>
          </div>
          <div style="font-size: 0.85rem; font-weight: 700; color: var(--white); margin-bottom: 0.25rem;">${escapeHtml(cardTitle)}</div>
          <div style="display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; font-size: 0.72rem; color: var(--ash); font-family: monospace; margin-bottom: 0.35rem;">
            <span>Handler: <strong style="color:var(--bone);">${escapeHtml(handler)}</strong></span>
            <span>·</span>
            <span>Latency: <strong style="color:var(--bone);">${escapeHtml(String(r.duration_ms || 0))}ms</strong></span>
          </div>
          <div style="display: flex; flex-wrap: wrap; gap: 0.4rem; align-items: center; margin-top: 0.25rem;">
            ${r.issue_url ? `<a href="${escapeHtml(r.issue_url)}" target="_blank" rel="noopener" style="display:inline-flex; align-items:center; gap:0.2rem; background:rgba(196,80,26,0.15); color:var(--ember); padding:0.15rem 0.45rem; border:1px solid rgba(196,80,26,0.4); text-decoration:none; font-size:0.68rem; font-family:monospace; font-weight:600;">Issue #${escapeHtml(issueNumber)} ↗</a>` : ''}
            ${r.pr_url ? `<a href="${escapeHtml(r.pr_url)}" target="_blank" rel="noopener" style="display:inline-flex; align-items:center; gap:0.2rem; background:rgba(90,158,111,0.15); color:#5a9e6f; padding:0.15rem 0.45rem; border:1px solid rgba(90,158,111,0.4); text-decoration:none; font-size:0.68rem; font-family:monospace; font-weight:600;">PR #${escapeHtml(String(prNumber))} (${escapeHtml(r.pr_state || 'MERGED')}) ↗</a>` : ''}
            ${r.research_ref ? `<span style="display:inline-flex; align-items:center; background:rgba(184,146,42,0.15); color:var(--brass); padding:0.15rem 0.45rem; border:1px solid rgba(184,146,42,0.3); font-size:0.68rem; font-family:monospace;">RFC Note</span>` : ''}
            ${(!r.issue_url && !r.pr_url && !r.research_ref) ? `<span style="display:inline-flex; align-items:center; color:var(--ash); font-size:0.68rem; font-family:monospace; font-style:italic;">⏳ Staged in backlog · No PR yet</span>` : ''}
          </div>
          ${r.error ? `<div style="font-size:0.72rem; color:var(--ember); margin-top:0.2rem; font-family:monospace;">${escapeHtml(r.error)}</div>` : ''}
        </div>
      `;
    }).join('');
  }

  async function loadMobileOutbox() {
    try {
      const res = await fetch('/api/reporting/mobile-outbox', { cache: 'no-store' });
      if (!res.ok) return;
      const json = await res.json();
      cachedOutboxReceipts = json.receipts || [];
      renderOutboxReceipts();
    } catch {}
  }

  async function loadPullRequests() {
    const container = document.getElementById('pullRequestsStreamContainer');
    const badge = document.getElementById('prsLiveBadge');
    if (!container) return;
    try {
      const res = await fetch('/api/reporting/pull-requests', { cache: 'no-store' });
      if (!res.ok) return;
      const json = await res.json();
      const prs = json.prs || [];
      if (badge) {
        badge.textContent = `● ${prs.length} TRACKED`;
      }
      if (prs.length === 0) {
        container.innerHTML = `<div style="font-size: 0.85rem; color: var(--ash); font-style: italic; padding: 0.5rem 0;">No pull requests found.</div>`;
        return;
      }
      container.innerHTML = prs.map(p => {
        const isMerged = p.state === 'MERGED' || p.mergedAt;
        const isOpen = p.state === 'OPEN' || p.state === 'open';
        const badgeClass = isMerged ? 'live' : (isOpen ? 'progress' : 'soon');
        const badgeText = isMerged ? 'MERGED' : (isOpen ? 'OPEN' : p.state);
        const color = isMerged ? '#5a9e6f' : (isOpen ? 'var(--brass)' : 'var(--ash)');
        const timeStr = p.mergedAt ? new Date(p.mergedAt).toLocaleTimeString() : (p.createdAt ? new Date(p.createdAt).toLocaleTimeString() : '');
        return `
          <div style="background: rgba(44, 36, 32, 0.4); border-left: 3px solid ${color}; padding: 0.55rem 0.75rem; border-top: 1px solid rgba(154, 144, 136, 0.1); border-right: 1px solid rgba(154, 144, 136, 0.1); border-bottom: 1px solid rgba(154, 144, 136, 0.1);">
            <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.25rem;">
              <span class="status-badge ${badgeClass}" style="font-size: 0.55rem;">● ${escapeHtml(badgeText)}</span>
              <span style="font-size: 0.7rem; color: var(--ash); font-family: monospace;">${escapeHtml(timeStr)}</span>
            </div>
            <div style="font-size: 0.85rem; font-weight: 700; color: var(--white); margin-bottom: 0.25rem;">
              <a href="${escapeHtml(p.url)}" target="_blank" rel="noopener" style="color:var(--white); text-decoration:none;">
                <span style="color:var(--ember); font-family:monospace; margin-right:0.3rem;">#${escapeHtml(String(p.number))}</span>${escapeHtml(p.title)} ↗
              </a>
            </div>
            <div style="display: flex; justify-content: space-between; align-items: center; font-size: 0.72rem; color: var(--ash); font-family: monospace;">
              <span>${p.headRefName ? `Branch: <code style="color:var(--bone);">${escapeHtml(p.headRefName)}</code>` : 'GitHub PR'}</span>
              <a href="${escapeHtml(p.url)}" target="_blank" rel="noopener" style="color:var(--ember); text-decoration:underline;">View PR ↗</a>
            </div>
          </div>
        `;
      }).join('');
    } catch {}
  }

  async function loadStorageAnalytics() {
    try {
      const res = await fetch('/api/reporting/storage-pruner', { cache: 'no-store' });
      if (!res.ok) return;
      const json = await res.json();
      const data = json.data || {};
      
      const totalFreedEl = document.getElementById('storageTotalFreed');
      const dbCountEl = document.getElementById('storageDbCount');
      const gzCountEl = document.getElementById('storageGzCount');
      const statusBadge = document.getElementById('storageStatusBadge');
      const tableBody = document.getElementById('storageDbTableBody');

      if (totalFreedEl) totalFreedEl.textContent = data.totalFreedFormatted || '0 B';
      if (dbCountEl) dbCountEl.textContent = data.databasesScanned || '0';
      if (gzCountEl) gzCountEl.textContent = data.telemetryCompactedCount || '0';
      if (statusBadge) {
        statusBadge.textContent = `● ${data.status || 'HEALTHY'}`;
        statusBadge.className = data.status === 'FAILURES_DETECTED' ? 'status-badge high' : 'status-badge live';
      }

      if (tableBody) {
        const dbResults = data.databaseResults || [];
        if (dbResults.length === 0) {
          tableBody.innerHTML = `<tr><td colspan="3" style="color: var(--ash); font-style: italic;">No database vacuum telemetry recorded.</td></tr>`;
        } else {
          tableBody.innerHTML = dbResults.map(db => {
            const dbName = db.dbPath ? db.dbPath.split(/[\\\\/]/).pop() : 'database';
            const sizeStr = `${(db.sizeAfter / 1024).toFixed(1)} KB`;
            const statusClass = db.status === 'SUCCESS' ? 'live' : (db.status === 'SKIPPED_DRY_RUN' ? 'date' : 'high');
            return `
              <tr>
                <td><strong style="color:var(--white);">${escapeHtml(dbName)}</strong></td>
                <td><span style="font-family:monospace; color:var(--bone);">${escapeHtml(sizeStr)}</span></td>
                <td><span class="status-badge ${statusClass}" style="font-size:0.55rem;">● ${escapeHtml(db.status)}</span></td>
              </tr>
            `;
          }).join('');
        }
      }
    } catch {}
  }

  async function loadTrailTelemetry() {
    try {
      const res = await fetch('/api/telemetry/trail', { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      
      const reductionEl = document.getElementById('graftDetailReduction');
      const reductionSubEl = document.getElementById('graftDetailReductionSub');
      const savedPerCallEl = document.getElementById('graftDetailSavedPerCall');
      const savedPerCallSubEl = document.getElementById('graftDetailSavedPerCallSub');
      const claudeEl = document.getElementById('graftDetailClaudeAvoided');
      const geminiEl = document.getElementById('graftDetailGeminiAvoided');
      const commitBadgeEl = document.getElementById('graftCommitBadge');
      const statusBadge = document.getElementById('graftTabStatus');

      if (reductionEl && data.lifetimeSavedTokens !== undefined) {
        const millions = (data.lifetimeSavedTokens / 1_000_000).toFixed(2);
        reductionEl.textContent = `${millions}M`;
      }
      if (reductionSubEl && data.lifetimeSavedTokens !== undefined) {
        reductionSubEl.textContent = `${data.lifetimeSavedTokens.toLocaleString()} tokens lifetime`;
      }
      if (savedPerCallEl && data.weeklySavedTokens !== undefined) {
        const k = Math.round(data.weeklySavedTokens / 1000);
        savedPerCallEl.innerHTML = `${k}K <span style="font-size: 0.85rem; color: var(--ash);">tok</span>`;
      }
      if (savedPerCallSubEl && data.totalNodes !== undefined) {
        savedPerCallSubEl.textContent = `${data.totalNodes.toLocaleString()} AST nodes · ${data.activeLearnings || 0} learnings`;
      }
      if (claudeEl && data.costAvoidedClaudeUsd !== undefined) {
        claudeEl.textContent = `$${data.costAvoidedClaudeUsd.toFixed(2)}`;
      }
      if (geminiEl && data.costAvoidedGeminiUsd !== undefined) {
        geminiEl.textContent = `$${data.costAvoidedGeminiUsd.toFixed(2)}`;
      }
      if (commitBadgeEl && data.totalNodes !== undefined) {
        commitBadgeEl.textContent = `${data.totalNodes.toLocaleString()} AST Nodes`;
      }
      if (statusBadge) {
        statusBadge.textContent = '● TRAIL CODE ACTIVE';
        statusBadge.className = 'status-badge live';
      }
    } catch {}
  }

  function initRealtimeEventStream() {
    if (!window.EventSource) return;
    try {
      const sse = new EventSource('/api/events');
      sse.addEventListener('connected', (e) => {
        const badge = document.getElementById('sseLiveBadge');
        if (badge) {
          badge.textContent = '● LIVE SSE';
          badge.style.opacity = '1';
        }
      });
      sse.addEventListener('action.promoted', () => {
        loadTrmBacklog();
      });
      sse.addEventListener('writer.seat', (e) => {
        try {
          const payload = JSON.parse(e.data);
          if (Array.isArray(payload.seats)) cachedWriterSeats = payload.seats;
        } catch {}
        renderWriterSeats();
      });
      sse.addEventListener('telemetry', (e) => {
        try {
          const payload = JSON.parse(e.data);
          if (payload.feed === 'ironbots_daily_report.json') {
            loadIronbotsDailyReport();
          } else if (payload.feed === 'daily_status.json' || payload.feed === 'trm_ingress_status.json') {
            const historySelect = document.getElementById('trmHistoryDateSelector');
            const isViewingHistory = Boolean(historySelect && historySelect.value && currentTrmHistoryDates[0] && historySelect.value !== currentTrmHistoryDates[0]);
            if (!isViewingHistory) loadDailyStatus();
            loadMobileOutbox();
            loadPullRequests();
          } else if (payload.feed === 'storage_pruner_status.json') {
            loadStorageAnalytics();
          } else if (payload.feed === 'cost_routing_status.json') {
            fetchCostRoutingMetrics();
          } else if (payload.feed === 'trail' || payload.feed === 'trail_telemetry') {
            loadTrailTelemetry();
          }
        } catch {}
      });
      sse.addEventListener('heartbeat', () => {
        const badge = document.getElementById('sseLiveBadge');
        if (badge) {
          badge.style.opacity = '1';
        }
      });
      sse.onerror = () => {
        const badge = document.getElementById('sseLiveBadge');
        if (badge) {
          badge.textContent = '○ POLLING';
          badge.style.opacity = '0.6';
        }
      };
    } catch {}
  }

  // Theme Switching Logic (Warm Parchment / Dark Forge)
  
  // Filter & Search Functions for Fleet Cards
  function filterFleetCards(type, btn) {
    document.querySelectorAll('.filter-pill').forEach(p => p.classList.remove('active'));
    if (btn) btn.classList.add('active');
    const cards = document.querySelectorAll('.feed-card');
    cards.forEach(card => {
      if (type === 'all') {
        card.style.display = 'flex';
      } else {
        const st = card.getAttribute('data-fleet-status');
        card.style.display = (st === type) ? 'flex' : 'none';
      }
    });
  }

  function searchFleetCards(query) {
    const q = (query || '').toLowerCase().trim();
    const cards = document.querySelectorAll('.feed-card');
    cards.forEach(card => {
      const text = card.textContent.toLowerCase();
      card.style.display = text.includes(q) ? 'flex' : 'none';
    });
  }

  // Enhanced Theme Switching
