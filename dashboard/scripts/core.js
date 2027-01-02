// Core dashboard state, navigation, theme, KB sync, and TRM intelligence

  const REPO_CD = 'cd C:\\\\dev\\\\kb-sync';

  const MCP_SERVERS = [
    { name: 'ironledger', desc: 'Deterministic ledger queries, capital gains, tax lots & price feeds', type: 'stdio / http :8000', tools: '10 Tools', status: 'live' },
    { name: 'notebooklm-mcp', desc: 'Google NotebookLM sources, notes, research & studio synthesis', type: 'stdio / active', tools: '32 Tools', status: 'live' },
    { name: 'browseros-neo', desc: 'Live browser automation & session control', type: 'stdio / lazy', tools: '19 Tools', status: 'live' },
    { name: 'chrome-devtools-mcp', desc: 'DevTools protocol inspection & heap trace', type: 'stdio / lazy', tools: '25 Tools', status: 'live' },
    { name: 'github-mcp-server', desc: 'Repository PRs, issues, commits & reviews', type: 'stdio / lazy', tools: '34 Tools', status: 'live' },
    { name: 'ijfw-memory', desc: 'Cross-project memory, preludes & fact recall', type: 'stdio / lazy', tools: '12 Tools', status: 'live' },
    { name: 'kb-context-cache', desc: 'VFS upsert, topic notes & context cache', type: 'stdio / lazy', tools: '3 Tools', status: 'live' },
    { name: 'notion-mcp-server', desc: 'Morning briefings database & wiki sync', type: 'stdio / lazy', tools: '22 Tools', status: 'live' },
    { name: 'graft', desc: 'AST call hierarchies & code graphs', type: 'stdio / active', tools: '6 Tools', status: 'live' },
    { name: 'postgres', desc: 'PostgreSQL 15 relational database adapter', type: 'stdio / ${DATABASE_URL}', tools: 'Schema/SQL', status: 'progress' },
    { name: 'gmp-code-assist', desc: 'Google Maps Platform docs & assist', type: 'stdio / lazy', tools: '2 Tools', status: 'live' },
    { name: 'trm-devops', desc: 'TRM DevOps operational triage & telemetry', type: 'node / stdio', tools: '8 Tools', status: 'live' }
  ];

  const DOMAINS_DATA = [
    { path: 'modules/wiki', files: 4, frontiers: 1, structural: 4, hygiene: 4 },
    { path: '.', files: 4, frontiers: 0, structural: 2, hygiene: 4 },
    { path: 'modules/wiki/templates', files: 3, frontiers: 0, structural: 3, hygiene: 2 },
    { path: 'obsidian/vault/wiki/kb-sync', files: 4, frontiers: 0, structural: 0, hygiene: 4 },
    { path: 'obsidian/vault/wiki', files: 1, frontiers: 1, structural: 0, hygiene: 2 },
    { path: 'obsidian/vault/wiki/notebooklm', files: 3, frontiers: 3, structural: 0, hygiene: 0 },
    { path: 'obsidian/vault/wiki/concepts', files: 3, frontiers: 3, structural: 0, hygiene: 0 },
    { path: 'obsidian/vault/KB-Vault', files: 2, frontiers: 0, structural: 2, hygiene: 1 },
    { path: 'obsidian/vault/Reports/roadmap-sync', files: 1, frontiers: 0, structural: 1, hygiene: 1 },
    { path: 'modules/review-capacity', files: 1, frontiers: 0, structural: 1, hygiene: 1 },
    { path: 'docs', files: 1, frontiers: 0, structural: 0, hygiene: 2 },
    { path: 'schemas', files: 1, frontiers: 0, structural: 1, hygiene: 0 },
    { path: 'modules/artifact-generator', files: 1, frontiers: 0, structural: 1, hygiene: 0 },
    { path: 'docs/targets', files: 1, frontiers: 0, structural: 0, hygiene: 1 },
    { path: 'docs/kb/notebooklm-sync', files: 1, frontiers: 0, structural: 0, hygiene: 1 },
    { path: '.superpowers/sdd', files: 1, frontiers: 0, structural: 1, hygiene: 0 }
  ];

  let currentKbFilter = 'all';

  function showToast(msg) {
    const t = document.getElementById('toastMessage');
    if (!t) return;
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(window._toastTimeout);
    window._toastTimeout = setTimeout(() => t.classList.remove('show'), 3000);
  }

  async function executeAction(actionType, target, btnElement) {
    const origText = btnElement ? btnElement.innerHTML : '';
    if (btnElement) {
      btnElement.disabled = true;
      btnElement.innerHTML = 'Running... ⏳';
    }
    try {
      const res = await fetch('/api/actions/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: actionType, target })
      });
      const data = await res.json();
      if (res.ok && data.ok) {
        showToast(`Triggered: ${target} ${data.pid ? '(PID ' + data.pid + ')' : ''}`);
        if (btnElement) {
          btnElement.innerHTML = 'Triggered ✓';
          setTimeout(() => { btnElement.innerHTML = origText; btnElement.disabled = false; }, 3000);
        }
      } else {
        showToast(`Action failed (${target}): ${data.error || 'Server error'}`);
        if (btnElement) {
          btnElement.innerHTML = origText;
          btnElement.disabled = false;
        }
      }
    } catch (err) {
      showToast(`Error running ${target}: ${err.message}`);
      if (btnElement) {
        btnElement.innerHTML = origText;
        btnElement.disabled = false;
      }
    }
  }
  window.executeAction = executeAction;


  function switchTab(tabId) {
    document.querySelectorAll('.tab-pane').forEach(p => p.classList.remove('active'));
    document.querySelectorAll('.tab-btn, .tab-item').forEach(b => {
      b.classList.remove('active');
      const tag = b.querySelector('.tag');
      if (tag) { tag.className = 'tag date'; }
    });

    const targetPane = document.getElementById(tabId);
    const targetBtn = document.getElementById('btn-' + tabId);
    if (targetPane) targetPane.classList.add('active');
    if (targetBtn) {
      targetBtn.classList.add('active');
      const tag = targetBtn.querySelector('.tag');
      if (tag) tag.className = 'tag high';
      if (typeof targetBtn.scrollIntoView === 'function') {
        targetBtn.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
      }
    }

    if (tabId === 'tab-trm') {
      loadTrmBacklog();
    }
  }

  function renderMcpCards() {
    const container = document.getElementById('mcpGridContainer');
    if (!container) return;
    container.innerHTML = MCP_SERVERS.map(s => `
      <div class="item-card" style="padding: 1.25rem; display: flex; flex-direction: column; justify-content: space-between;">
        <div>
          <div style="display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 0.75rem;">
            <div style="font-family: var(--font-display); font-size: 1.1rem; font-weight: 700; color: var(--white);">${s.name}</div>
            <span class="status-badge ${s.status}">● ${s.status.toUpperCase()}</span>
          </div>
          <div style="font-size: 0.8rem; color: var(--ash);">${s.desc}</div>
        </div>
        <div style="display: flex; justify-content: space-between; align-items: center; margin-top: 0.85rem; padding-top: 0.6rem; border-top: 1px solid rgba(154, 144, 136, 0.1);">
          <span class="tag date">${s.type}</span>
          <span class="tag new">${s.tools}</span>
        </div>
      </div>
    `).join('');
  }

  function renderDomainsTable() {
    const tbody = document.getElementById('domainsTableBody');
    if (!tbody) return;

    const filtered = DOMAINS_DATA.filter(d => {
      if (currentKbFilter === 'frontiers') return d.frontiers > 0;
      if (currentKbFilter === 'structural') return d.structural > 0;
      if (currentKbFilter === 'hygiene') return d.hygiene > 0;
      if (currentKbFilter === 'errors') return false;
      return true;
    });

    tbody.innerHTML = filtered.map(d => `
      <tr>
        <td><code style="font-family: var(--font-ui); color: var(--bone);">${d.path}</code></td>
        <td style="color: var(--bone);">${d.files}</td>
        <td style="color: var(--rust);">${d.frontiers}</td>
        <td style="color: var(--brass);">${d.structural}</td>
        <td style="color: var(--ash);">${d.hygiene}</td>
        <td><span class="tag date">Auto-Indexed</span></td>
      </tr>
    `).join('');
  }

  function setKbFilter(filterKey) {
    currentKbFilter = (currentKbFilter === filterKey && filterKey !== 'all') ? 'all' : filterKey;
    ['all', 'errors', 'frontiers', 'structural', 'hygiene'].forEach(k => {
      const el = document.getElementById('kbf-' + k);
      if (el) {
        el.style.borderColor = (currentKbFilter === k) ? 'rgba(196,80,26,0.45)' : 'rgba(154,144,136,0.15)';
      }
    });
    renderDomainsTable();
  }

  let currentTrmData = null;
  let currentPipelineData = null;
  let currentTrmHistoryDates = [];
  let selectedTrmNotebookId = '0caf6707-f8f2-4d2a-acd2-020acead55ba';
  let currentTrmGapsFilter = 'ALL';
  let cachedAllTrmGaps = [];


  function skillId(skill) {
    return String((skill && (skill.id || skill.name)) || '').trim();
  }

  async function loadDailyStatus() {
    const candidateUrls = [
      'daily_status.json',
      '/_status-feed/daily_status.json'
    ];

    let data = null;
    for (const url of candidateUrls) {
      try {
        const res = await fetch(url, { cache: 'no-store' });
        if (res.ok) {
          data = await res.json();
          break;
        }
      } catch {}
    }

    if (data) {
      const tsStr = data.timestamp || data.generated_at;
      if (tsStr) {
        const ts = new Date(tsStr).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        const repEl = document.getElementById('reportTimestamp');
        if (repEl) repEl.textContent = `SYNCED AT ${ts}`;
      }
      if (data.trm_intelligence) {
        currentTrmData = data.trm_intelligence;
        currentPipelineData = data.trm_pipeline || null;
        renderTrmIntelligence(data.trm_intelligence, data.trm_pipeline);
      }
      if (data.todos) {
        renderTodos(data.todos);
      }
      if (data.jev_runtime) {
        const jev = data.jev_runtime;
        const jevStatEl = document.getElementById('jevRuntimeStatus');
        const jevRedEl = document.getElementById('jevCompactionReduction');
        if (jevStatEl) {
          const p50 = jev.p50_latency_ms ? `${jev.p50_latency_ms}ms` : 'sub-100ms';
          jevStatEl.innerHTML = `<span class="status-badge live">● ${p50} p50 (${jev.resident_weights || 'Ollama'})</span>`;
        }
        if (jevRedEl && jev.token_reduction_pct !== undefined) {
          jevRedEl.textContent = `${jev.token_reduction_pct}% reduction`;
        }
      }
    }
  }

  function renderTodos(todos) {
    const list = document.getElementById('dailyTodosList');
    if (!list || !Array.isArray(todos.top_open)) return;
    if (todos.top_open.length === 0) {
      list.innerHTML = '<li class="item-card" style="border-left: 3px solid var(--brass);"><div style="font-size: 0.85rem; color: var(--ash); font-style: italic;">No open items.</div></li>';
      return;
    }
    list.innerHTML = todos.top_open.map(t => {
      const isP1 = t.priority === 'P0' || t.priority === 'P1';
      const borderColor = isP1 ? 'var(--ember)' : 'var(--brass)';
      const tagClass = isP1 ? 'high' : 'new';
      return `
          <li class="item-card" style="border-left: 3px solid ${borderColor};">
            <div style="display: flex; align-items: center; gap: 0.6rem; margin-bottom: 0.35rem;">
              <span class="tag ${tagClass}">${escapeHtml(t.priority || 'P?')}</span>
              <span style="font-size: 0.95rem; font-weight: 700; color: var(--white);">${escapeHtml(t.title || '')}</span>
            </div>
            <div style="font-size: 0.8rem; line-height: 1.5; color: var(--ash); font-style: italic;">${escapeHtml(t.detail || '')}</div>
          </li>`;
    }).join('');
  }


  function filterTrmGaps(filter) {
    currentTrmGapsFilter = filter;
    
    const filterBtns = {
      'ALL': document.getElementById('btnGapFilterAll'),
      'OPEN': document.getElementById('btnGapFilterOpen'),
      'TRIAGED': document.getElementById('btnGapFilterTriaged'),
      'RESOLVED': document.getElementById('btnGapFilterResolved')
    };
    Object.entries(filterBtns).forEach(([k, btn]) => {
      if (btn) {
        if (k === filter) btn.classList.add('active');
        else btn.classList.remove('active');
      }
    });

    renderTrmGapsTable();
  }
  window.filterTrmGaps = filterTrmGaps;

  function renderTrmGapsTable() {
    const gapsBody = document.getElementById('trmGapsTableBody');
    if (!gapsBody) return;

    const searchInput = document.getElementById('trmGapsSearchInput');
    const searchQuery = searchInput ? searchInput.value.trim().toLowerCase() : '';

    const openCount = cachedAllTrmGaps.filter(g => !g.resolved && g.status !== 'RESOLVED' && !g.triaged && g.status !== 'TRIAGED').length;
    const triagedCount = cachedAllTrmGaps.filter(g => !g.resolved && g.status !== 'RESOLVED' && (g.triaged || g.status === 'TRIAGED')).length;
    const resolvedCount = cachedAllTrmGaps.filter(g => g.resolved || g.status === 'RESOLVED').length;

    const countAllEl = document.getElementById('trmGapCountAll');
    const countOpenEl = document.getElementById('trmGapCountOpen');
    const countTriagedEl = document.getElementById('trmGapCountTriaged');
    const countResolvedEl = document.getElementById('trmGapCountResolved');
    if (countAllEl) countAllEl.textContent = String(cachedAllTrmGaps.length);
    if (countOpenEl) countOpenEl.textContent = String(openCount);
    if (countTriagedEl) countTriagedEl.textContent = String(triagedCount);
    if (countResolvedEl) countResolvedEl.textContent = String(resolvedCount);

    let filtered = cachedAllTrmGaps;
    if (currentTrmGapsFilter === 'OPEN') {
      filtered = filtered.filter(g => !g.resolved && g.status !== 'RESOLVED' && !g.triaged && g.status !== 'TRIAGED');
    } else if (currentTrmGapsFilter === 'TRIAGED') {
      filtered = filtered.filter(g => !g.resolved && g.status !== 'RESOLVED' && (g.triaged || g.status === 'TRIAGED'));
    } else if (currentTrmGapsFilter === 'RESOLVED') {
      filtered = filtered.filter(g => g.resolved || g.status === 'RESOLVED');
    }

    if (searchQuery) {
      filtered = filtered.filter(g => {
        const targetMatch = (g.target || '').toLowerCase().includes(searchQuery);
        const excerptMatch = (g.excerpt || '').toLowerCase().includes(searchQuery);
        return targetMatch || excerptMatch;
      });
    }

    const summaryEl = document.getElementById('trmGapsCountSummary');
    if (summaryEl) {
      const filterLabel = currentTrmGapsFilter === 'ALL' ? 'all' : currentTrmGapsFilter.toLowerCase();
      summaryEl.textContent = `Showing ${filtered.length} of ${cachedAllTrmGaps.length} gaps (${filterLabel}${searchQuery ? `, matching "${searchQuery}"` : ''})`;
    }

    if (filtered.length === 0) {
      gapsBody.innerHTML = `<tr><td colspan="4" style="text-align:center; padding: 1.5rem; color: var(--fg-muted); font-style: italic;">No research gaps match the current filter.</td></tr>`;
      return;
    }

    gapsBody.innerHTML = filtered.map(g => {
      let badge = `<span class="status-badge soon" style="font-size:0.65rem; padding:0.2rem 0.5rem; background: rgba(196,80,26,0.15); color: var(--ember); border-color: rgba(196,80,26,0.3);">● OPEN</span>`;
      if (g.resolved || g.status === 'RESOLVED') {
        badge = `<span class="status-badge live" style="font-size:0.65rem; padding:0.2rem 0.5rem;">● RESOLVED</span>`;
      } else if (g.triaged || g.status === 'TRIAGED') {
        badge = `<span class="status-badge progress" style="font-size:0.65rem; padding:0.2rem 0.5rem; background: rgba(122,159,191,0.15); color: #7a9fbf; border-color: rgba(122,159,191,0.3);">● TRIAGED</span>`;
      }

      const rfcHref = g.rfc_link ? (g.rfc_link.startsWith('/') ? g.rfc_link : '/' + g.rfc_link) : null;
      const rfcCell = rfcHref ? 
        `<a href="${rfcHref}" target="_blank" class="tag date" style="text-decoration:none; display:inline-flex; align-items:center; gap:0.25rem;">RFC ↗</a>` : 
        `<span style="color:var(--ash); font-size:0.75rem;">—</span>`;

      return `
        <tr>
          <td>${badge}</td>
          <td><code style="font-family: var(--font-ui); color: var(--bone); font-weight: 700;">${escapeHtml(g.target)}</code></td>
          <td><div style="font-size: 0.8rem; color: var(--ash); line-height: 1.4;">${escapeHtml(g.excerpt)}</div></td>
          <td>${rfcCell}</td>
        </tr>
      `;
    }).join('');
  }
  window.renderTrmGapsTable = renderTrmGapsTable;

  function updateTrmNotebookView(notebookId) {
    if (!notebookId) return;
    selectedTrmNotebookId = notebookId;

    const nbSelect = document.getElementById('trmNotebookSelector');
    if (nbSelect && nbSelect.value !== notebookId) nbSelect.value = notebookId;

    const extLink = document.getElementById('trmExtNotebookLink');
    if (extLink) extLink.href = `https://notebooklm.google.com/notebook/${notebookId}`;

    const titleEl = document.getElementById('trmSelectedNotebookTitle');
    const metaEl = document.getElementById('trmNotebookMeta');

    let findings = (currentTrmData && currentTrmData.notebook_findings && currentTrmData.notebook_findings[notebookId]) || null;

    // Fallback: If findings object not pre-computed or empty, extract from questions_answered
    if ((!findings || (!findings.contradictions?.length && !findings.undersourced?.length && !findings.adjacent?.length && !findings.followup?.length)) &&
        currentTrmData && Array.isArray(currentTrmData.questions_answered)) {
      const matchingQuestions = currentTrmData.questions_answered.filter(q => {
        if (q.key && q.key.startsWith(notebookId + ':')) return true;
        if (currentTrmData.notebooks) {
          const matchNb = currentTrmData.notebooks.find(n => n.id === notebookId);
          if (matchNb && matchNb.title && q.notebook === matchNb.title) return true;
        }
        return false;
      });

      if (matchingQuestions.length > 0) {
        let nbTitle = notebookId;
        if (currentTrmData.notebooks) {
          const matchNb = currentTrmData.notebooks.find(n => n.id === notebookId);
          if (matchNb && matchNb.title) nbTitle = matchNb.title;
        }

        const contradictions = [];
        const undersourced = [];
        const adjacent = [];
        const followup = [];

        matchingQuestions.forEach(q => {
          const key = q.key || '';
          const questionText = (q.question || '').toLowerCase();
          const item = {
            title: q.question || 'Vector Finding',
            desc: q.excerpt || q.desc || q.text || '',
            date: q.date || '',
            key: q.key || ''
          };

          if (key.includes(':open-contradictions:') || questionText.includes('contradiction') || questionText.includes('open question')) {
            contradictions.push(item);
          } else if (key.includes(':under-sourced:') || questionText.includes('single-source') || questionText.includes('under-corroborated')) {
            undersourced.push(item);
          } else if (key.includes(':adjacent-topics:') || questionText.includes('adjacent')) {
            adjacent.push(item);
          } else if (key.includes(':follow-up:') || questionText.includes('follow-up') || questionText.includes('strengthen')) {
            followup.push(item);
          } else {
            contradictions.push(item);
          }
        });

        findings = {
          title: nbTitle,
          id: notebookId,
          total_questions: matchingQuestions.length,
          contradictions,
          undersourced,
          adjacent,
          followup
        };
      }
    }

    if (findings && (findings.contradictions?.length || findings.undersourced?.length || findings.adjacent?.length || findings.followup?.length || findings.total_questions > 0)) {
      if (titleEl) titleEl.textContent = `Findings for ${findings.title || notebookId}`;
      const vectorCount = findings.total_questions || ((findings.contradictions ? findings.contradictions.length : 0) + (findings.undersourced ? findings.undersourced.length : 0) + (findings.adjacent ? findings.adjacent.length : 0) + (findings.followup ? findings.followup.length : 0));

      const allContradictionsResolved = Array.isArray(findings.contradictions) && findings.contradictions.length > 0 &&
        findings.contradictions.every(c => c.resolved || c.status === 'RESOLVED' || (c.title && c.title.includes('[RECONCILED:')));
      const allUndersourcedResolved = Array.isArray(findings.undersourced) && findings.undersourced.length > 0 &&
        findings.undersourced.every(u => u.resolved || u.status === 'RESOLVED' || (u.title && u.title.includes('[RECONCILED:')));
      const isReconciled = (findings.extraction_status && findings.extraction_status.includes('RESOLVED')) || (allContradictionsResolved && allUndersourcedResolved);

      const statusText = findings.extraction_status || (isReconciled ? `RESOLVED (${vectorCount} Vectors Reconciled)` : `COMPLETE (${vectorCount} Vectors Mined)`);
      if (metaEl) {
        metaEl.innerHTML = `ID: <code>${notebookId}</code> · Extraction Status: <span class="status-badge ${isReconciled ? 'live' : 'progress'}" style="font-size:0.75rem; padding:0.15rem 0.5rem; vertical-align:middle;">● ${escapeHtml(statusText)}</span>`;
      }

      const headContradictions = document.getElementById('trmHeadContradictions');
      if (headContradictions) {
        if (allContradictionsResolved) {
          headContradictions.innerHTML = `⚖️ Reconciled Contradictions <span class="status-badge live" style="font-size:0.65rem; margin-left:0.4rem; vertical-align:middle;">● ALL RESOLVED</span>`;
        } else {
          headContradictions.innerHTML = `⚖️ Unresolved Contradictions Identified`;
        }
      }

      const headUndersourced = document.getElementById('trmHeadUndersourced');
      if (headUndersourced) {
        if (allUndersourcedResolved) {
          headUndersourced.innerHTML = `⚠️ Corroborated Historical Assertions <span class="status-badge live" style="font-size:0.65rem; margin-left:0.4rem; vertical-align:middle;">● ALL RECONCILED</span>`;
        } else {
          headUndersourced.innerHTML = `⚠️ Under-Sourced Assertions`;
        }
      }

      renderSynthesisQuadrant('trmSynthContradictions', findings.contradictions);
      renderSynthesisQuadrant('trmSynthUndersourced', findings.undersourced);
      renderSynthesisQuadrant('trmSynthAdjacent', findings.adjacent);
      renderSynthesisQuadrant('trmSynthFollowup', findings.followup);
    } else {
      // Fallback or empty state
      let nbTitle = notebookId;
      if (currentTrmData && currentTrmData.notebooks) {
        const matchNb = currentTrmData.notebooks.find(n => n.id === notebookId);
        if (matchNb) nbTitle = matchNb.title;
      }
      if (titleEl) titleEl.textContent = `Findings for ${nbTitle}`;
      if (metaEl) {
        metaEl.innerHTML = `ID: <code>${notebookId}</code> · Extraction Status: <span style="color:var(--ash);">AWAITING MINING SWEEP</span>`;
      }

      const headContradictions = document.getElementById('trmHeadContradictions');
      if (headContradictions) headContradictions.innerHTML = `⚖️ Unresolved Contradictions Identified`;
      const headUndersourced = document.getElementById('trmHeadUndersourced');
      if (headUndersourced) headUndersourced.innerHTML = `⚠️ Under-Sourced Assertions`;

      renderSynthesisQuadrant('trmSynthContradictions', []);
      renderSynthesisQuadrant('trmSynthUndersourced', []);
      renderSynthesisQuadrant('trmSynthAdjacent', []);
      renderSynthesisQuadrant('trmSynthFollowup', []);
    }
  }

  function renderSynthesisQuadrant(containerId, items) {
    const el = document.getElementById(containerId);
    if (!el) return;

    if (!items || items.length === 0) {
      el.innerHTML = `<div style="font-size: 0.8rem; color: var(--ash); font-style: italic; padding: 0.5rem 0;">No active items logged in current sweep</div>`;
      return;
    }

    el.innerHTML = items.map(item => {
      const isResolved = item.resolved || item.status === 'RESOLVED' || (item.title && item.title.includes('[RECONCILED:'));
      const badge = isResolved ? `<span class="status-badge live" style="font-size:0.6rem; padding:0.1rem 0.4rem; margin-left:0.5rem; vertical-align:middle;">● RESOLVED</span>` : '';
      return `
        <div class="synth-item${isResolved ? ' resolved' : ''}" style="${isResolved ? 'border-left: 2px solid #5a9e6f; padding-left: 0.6rem;' : ''}">
          <div class="synth-item-title">${escapeHtml(item.title)}${badge}</div>
          <div class="synth-item-desc">${escapeHtml(item.desc || item.excerpt || item.text || '')}</div>
        </div>
      `;
    }).join('');
  }

  function selectTrmNotebook(notebookId) {
    updateTrmNotebookView(notebookId);
    const panel = document.getElementById('trmSelectedNotebookTitle');
    if (panel) {
      panel.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }

  async function loadTrmHistory(dateStr) {
    if (!dateStr || dateStr === 'today' || (currentTrmHistoryDates[0] && dateStr === currentTrmHistoryDates[0])) {
      await loadDailyStatus();
      if (currentTrmHistoryDates[0]) {
        const historySelect = document.getElementById('trmHistoryDateSelector');
        if (historySelect) historySelect.value = currentTrmHistoryDates[0];
      }
      showToast('Loaded latest TRM snapshot');
      return;
    }

    const candidateUrls = [
      `/api/reporting/trm/history?date=${dateStr}`,
      `trm_history/${dateStr}.json`,
      `/trm_history/${dateStr}.json`,
      `_status-feed/trm_history/${dateStr}.json`,
      `/_status-feed/trm_history/${dateStr}.json`,
      `/modules/wiki/trm_history/${dateStr}.json`,
      `../../_status-feed/trm_history/${dateStr}.json`,
      `../_status-feed/trm_history/${dateStr}.json`
    ];

    for (const url of candidateUrls) {
      try {
        const res = await fetch(url, { cache: 'no-store' });
        if (res.ok) {
          const histData = await res.json();
          const trmData = histData.trm_intelligence || histData;
          currentTrmData = trmData;
          renderTrmIntelligence(trmData, currentPipelineData, dateStr);
          showToast(`Loaded TRM snapshot: ${dateStr}`);
          return;
        }
      } catch {}
    }
    showToast(`Snapshot not found: ${dateStr}`);
  }

  function stepTrmHistory(delta) {
    if (!currentTrmHistoryDates || currentTrmHistoryDates.length === 0) return;
    const historySelect = document.getElementById('trmHistoryDateSelector');
    if (!historySelect) return;

    const currentVal = historySelect.value;
    let idx = currentTrmHistoryDates.indexOf(currentVal);
    if (idx === -1) idx = 0;

    let targetIdx = idx - delta; // reverse chronological: delta=-1 (prev day) moves to idx+1, delta=1 (next day) moves to idx-1
    if (targetIdx < 0) targetIdx = 0;
    if (targetIdx >= currentTrmHistoryDates.length) targetIdx = currentTrmHistoryDates.length - 1;

    const targetDate = currentTrmHistoryDates[targetIdx];
    historySelect.value = targetDate;
    loadTrmHistory(targetDate);
  }

  let currentValidationReport = null;

  async function loadValidationReport() {
    try {
      const res = await fetch('../../.validation-report.json', { cache: 'no-store' });
      if (res.ok) {
        currentValidationReport = await res.json();
        showToast('Validation report reloaded');
      } else {
        showToast(`Could not reload .validation-report.json (${res.status})`);
      }
    } catch (e) {
      showToast(`Could not reload .validation-report.json: ${e.message}`);
    }
  }

  async function exportReportJson() {
    try {
      let payload = currentValidationReport;
      if (!payload) {
        const res = await fetch('../../.validation-report.json', { cache: 'no-store' });
        if (!res.ok) throw new Error(`.validation-report.json unavailable (${res.status})`);
        payload = await res.json();
        currentValidationReport = payload;
      }
      const dataStr = "data:text/json;charset=utf-8," + encodeURIComponent(JSON.stringify(payload, null, 2));
      const downloadAnchor = document.createElement('a');
      downloadAnchor.setAttribute("href", dataStr);
      downloadAnchor.setAttribute("download", `icf-validation-report-${new Date().toISOString().slice(0, 10)}.json`);
      document.body.appendChild(downloadAnchor);
      downloadAnchor.click();
      downloadAnchor.remove();
      showToast('Validation report JSON exported');
    } catch (e) {
      showToast(`Could not export validation report: ${e.message}`);
    }
  }
  window.exportReportJson = exportReportJson;

  async function clearCache() {
    try {
      localStorage.clear();
      sessionStorage.clear();
      try {
        await fetch('/api/actions/clear-cache', { method: 'POST' });
      } catch {}
      await loadDailyStatus();
      await fetchCostRoutingMetrics();
      showToast('Local and server cache cleared; feeds reloaded');
    } catch (e) {
      showToast(`Could not clear cache: ${e.message}`);
    }
  }
  window.clearCache = clearCache;

  async function fetchCostRoutingMetrics(isManual = false) {
    try {
      let data = null;
      try {
        const res = await fetch('/api/reporting/cost-routing', { cache: 'no-store' });
        if (res.ok) data = await res.json();
      } catch {}
      if (!data) {
        try {
          const res = await fetch('cost_routing_status.json', { cache: 'no-store' });
          if (res.ok) data = await res.json();
        } catch {}
      }
      if (!data) {
        try {
          const res = await fetch('/cost_routing_status.json', { cache: 'no-store' });
          if (res.ok) data = await res.json();
        } catch {}
      }
      if (!data) throw new Error('Status feed unreachable');

      const metrics = data.metrics || {};
      const tiers = data.tiers || {};
      const baseline = data.frontierPricingBaseline || {};

      const totalReqs = metrics.totalRequests || 0;
      const totalSaved = Number(metrics.totalSavedVsFrontierUsd || 0).toFixed(4);
      const totalSpent = Number(metrics.totalSpentUsd || 0).toFixed(4);
      const escalations = metrics.qualityEscalations || 0;
      const avgLatency = Math.round(metrics.averageLatencyMs || 0);

      const qCost = document.getElementById('qDailyCostSavings');
      const qCostSub = document.getElementById('qDailyCostSavingsSub');
      if (qCost) qCost.textContent = `$${totalSaved}`;
      if (qCostSub) qCostSub.textContent = `${totalReqs} reqs · vs Claude 3.5`;

      const crSavedEl = document.getElementById('crDetailSavedUsd');
      const crSpentEl = document.getElementById('crDetailSpentUsd');
      const crReqsEl = document.getElementById('crDetailTotalRequests');
      const crEscalationsEl = document.getElementById('crDetailEscalations');
      const crAvgLatencyEl = document.getElementById('crDetailAvgLatency');
      const crStatusBadge = document.getElementById('costRoutingGatewayStatus');
      const crBaselineTag = document.getElementById('costRoutingBaselineTag');

      if (crSavedEl) crSavedEl.textContent = `$${totalSaved}`;
      if (crSpentEl) crSpentEl.textContent = `$${totalSpent}`;
      if (crReqsEl) crReqsEl.textContent = `${totalReqs}`;
      if (crEscalationsEl) crEscalationsEl.textContent = `${escalations}`;
      if (crAvgLatencyEl) crAvgLatencyEl.textContent = `Avg Latency: ${avgLatency} ms`;
      if (crBaselineTag && baseline.model) {
        crBaselineTag.textContent = `Baseline: ${baseline.model.replace('anthropic/', '')} ($${baseline.inputCostPer1M}/$${baseline.outputCostPer1M})`;
      }
      if (crStatusBadge) {
        crStatusBadge.className = 'status-badge live';
        crStatusBadge.innerHTML = '● GATEWAY ACTIVE';
      }

      const tbody = document.getElementById('crTiersTableBody');
      if (tbody) {
        const tierKeys = ['tier_0_local', 'tier_0_5_freellmapi', 'tier_1_muscle', 'tier_2_frontier'];
        tbody.innerHTML = tierKeys.map(k => {
          const t = tiers[k] || {};
          const hits = (metrics.tierHits && metrics.tierHits[k]) || 0;
          const trips = (metrics.circuitBreakerTrips && metrics.circuitBreakerTrips[k]) || 0;
          const cbState = t.circuitBreakerState || 'CLOSED';
          const isClosed = cbState === 'CLOSED';

          const cbBadge = isClosed
            ? '<span class="badge-pill sage">● CLOSED (HEALTHY)</span>'
            : '<span class="badge-pill terracotta">● OPEN (TRIPPED)</span>';

          const relBadge = t.reliability === 'offline_local'
            ? '<span class="tag date">OFFLINE LOCAL</span>'
            : t.reliability === 'best_effort'
              ? '<span class="tag date" style="background:rgba(184,146,42,0.15);color:var(--accent-brass);">BEST EFFORT (:3001)</span>'
              : t.reliability === 'commercial_sla'
                ? '<span class="tag date" style="background:rgba(61,107,79,0.15);color:var(--accent-sage);">COMMERCIAL SLA</span>'
                : '<span class="tag date" style="background:rgba(196,80,26,0.15);color:var(--accent-terracotta);">FRONTIER</span>';

          return `<tr>
            <td class="key" style="font-weight:700; font-family:'Barlow Condensed',sans-serif; font-size:0.95rem;">${t.displayName || k}</td>
            <td style="text-align:center;">${relBadge}</td>
            <td style="text-align:center;">${cbBadge}</td>
            <td class="val" style="text-align:right; font-family:'Geist Mono',monospace; font-weight:700;">${hits}</td>
            <td class="val" style="text-align:right; font-family:'Geist Mono',monospace; color:var(--ash);">${trips}</td>
          </tr>`;
        }).join('');
      }

      if (isManual) showToast('Cost-routing telemetry updated');
    } catch {
      const qCostSub = document.getElementById('qDailyCostSavingsSub');
      if (qCostSub) qCostSub.textContent = 'Standby (Offline)';
      const crStatusBadge = document.getElementById('costRoutingGatewayStatus');
      if (crStatusBadge) {
        crStatusBadge.className = 'status-badge soon';
        crStatusBadge.innerHTML = '● STANDBY';
      }
      if (isManual) showToast('Cost-routing feed unreachable');
    }
  }


  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    document.body.setAttribute('data-theme', theme);
    try {
      localStorage.setItem('icf-theme', theme);
    } catch (e) {}

    const btnP = document.getElementById('btnParchment');
    const btnF = document.getElementById('btnForge');
    const isParchment = (theme === 'parchment');
    const metaTheme = document.getElementById('metaThemeColor');
    if (metaTheme) metaTheme.setAttribute('content', isParchment ? '#f2ece2' : '#0d0a08');

    if (btnP) {
      btnP.classList.toggle('active', isParchment);
      btnP.setAttribute('aria-pressed', isParchment ? 'true' : 'false');
      const ind = btnP.querySelector('.indicator');
      if (ind) ind.style.display = isParchment ? 'inline' : 'none';
    }
    if (btnF) {
      btnF.classList.toggle('active', !isParchment);
      btnF.setAttribute('aria-pressed', !isParchment ? 'true' : 'false');
      const ind = btnF.querySelector('.indicator');
      if (ind) ind.style.display = !isParchment ? 'inline' : 'none';
    }
  }

  function toggleTheme() {
    const current = document.documentElement.getAttribute('data-theme') || 'parchment';
    applyTheme(current === 'parchment' ? 'forge' : 'parchment');
  }

  window.applyTheme = applyTheme;
  window.toggleTheme = toggleTheme;
  window.switchTab = switchTab;

  // Initialize Theme
  const savedTheme = (function() {
    try { return localStorage.getItem('icf-theme'); } catch(e) { return null; }
  })() || 'parchment';
  applyTheme(savedTheme);

  // Collapsible sections for TRM Cognitive tab (auto-collapsed on mobile except Action Backlog)
  function initTrmCollapsibleSections() {
    const trmTab = document.getElementById('tab-trm');
    if (!trmTab) return;
    const isMobile = window.matchMedia && window.matchMedia('(max-width: 768px)').matches;
    const panels = trmTab.querySelectorAll(':scope > .panel');

    panels.forEach((panel) => {
      if (panel.dataset.collapsibleReady === '1') return;
      const label = panel.querySelector(':scope > .section-label');
      const header = panel.querySelector(':scope > .panel-header');
      if (!label || !header) return;

      const body = document.createElement('div');
      body.className = 'panel-body';
      while (header.nextSibling) {
        body.appendChild(header.nextSibling);
      }
      panel.appendChild(body);

      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'panel-collapse-btn';

      const setCollapsed = (collapsed) => {
        panel.classList.toggle('is-collapsed', collapsed);
        toggleBtn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
        toggleBtn.textContent = collapsed ? 'SHOW ▸' : 'HIDE ▾';
      };

      const startCollapsed = isMobile && panel.id !== 'trmActionBacklogPanel';
      setCollapsed(startCollapsed);

      const onToggle = (e) => {
        e.stopPropagation();
        setCollapsed(!panel.classList.contains('is-collapsed'));
      };
      toggleBtn.addEventListener('click', onToggle);
      label.classList.add('is-collapsible-trigger');
      label.addEventListener('click', () => setCollapsed(!panel.classList.contains('is-collapsed')));
      label.appendChild(toggleBtn);
      panel.dataset.collapsibleReady = '1';
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initTrmCollapsibleSections);
  } else {
    initTrmCollapsibleSections();
  }

