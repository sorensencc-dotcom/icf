// Toolforge skills inventory helpers, execution runs, and Meridian reporting

  // ============================================================
  // TOOLFORGE SKILLS & EXECUTION HISTORY LOGIC (TABS 07 & 08)
  // ============================================================
  let allSkills = [];
  let currentSkillCategory = 'all';
  let skillSearchTerm = '';
  let currentExecutionFilter = 'all';

  const SAMPLE_EXECUTION_RUNS = [
    { timestamp: '2026-09-12 17:40:12', tool: 'kb-sync-nightly', duration: '142 ms', status: 'success', version: '1.0.2', info: 'Sync completed: 0 stale docs' },
    { timestamp: '2026-09-12 17:20:19', tool: 'graft-graph-indexer', duration: '312 ms', status: 'success', version: '1.4.0', info: 'AST nodes verified: 94.8% token savings' },
    { timestamp: '2026-09-12 16:55:40', tool: 'permission-governor', duration: '64 ms', status: 'success', version: '1.0.0', info: 'Governance gate: PREFLIGHT_PASS' },
    { timestamp: '2026-09-12 16:10:11', tool: 'analyze-token-burn', duration: '198 ms', status: 'success', version: '1.0.0', info: 'Burn rate projected: within target tier' },
    { timestamp: '2026-09-12 15:42:08', tool: 'run-adapter-diagnostic', duration: '280 ms', status: 'success', version: '1.0.0', info: '11 MCP adapters responding' }
  ];


  function renderCategoryPills() {
    const container = document.getElementById('skillCategoryFilters');
    if (!container) return;

    const categories = ['all', ...new Set(allSkills.map(s => s.category || 'general'))];
    container.innerHTML = categories.map(cat => {
      const isActive = currentSkillCategory === cat;
      const bg = isActive ? 'rgba(196,80,26,0.15)' : 'rgba(34,27,23,0.6)';
      const border = isActive ? 'var(--ember)' : 'rgba(154,144,136,0.15)';
      const color = isActive ? 'var(--ember)' : 'var(--ash)';
      return `<button type="button" class="tag" style="background:${bg}; border-color:${border}; color:${color}; cursor:pointer; font-size:0.65rem; padding:0.35rem 0.75rem;" onclick="setSkillCategory('${cat}')">${cat.toUpperCase()}</button>`;
    }).join('');
  }

  function setSkillCategory(cat) {
    currentSkillCategory = cat;
    renderCategoryPills();
    renderSkillsGrid();
  }

  function handleSkillSearch(val) {
    skillSearchTerm = (val || '').toLowerCase().trim();
    renderSkillsGrid();
  }

  function reloadSkillsInventory() {
    loadSkillsInventory();
    showToast('Toolforge skills reloaded');
  }


  function renderExecutionRuns() {
    const tbody = document.getElementById('executionRunsTableBody');
    if (!tbody) return;

    const filtered = SAMPLE_EXECUTION_RUNS.filter(r => {
      if (currentExecutionFilter === 'success') return r.status === 'success';
      if (currentExecutionFilter === 'fail') return r.status === 'fail';
      return true;
    });

    tbody.innerHTML = filtered.map(r => `
      <tr>
        <td style="font-family: monospace; font-size: 0.75rem; color: var(--ash);">${r.timestamp}</td>
        <td><code style="font-family: var(--font-ui); color: var(--white); font-weight: 700;">${r.tool}</code></td>
        <td style="text-align: right; color: var(--bone); font-family: var(--font-ui);">${r.duration}</td>
        <td><span class="status-badge live" style="font-size: 0.6rem; padding: 0.2rem 0.6rem;">● ${r.status.toUpperCase()}</span></td>
        <td style="font-family: var(--font-ui); color: var(--ash); font-size: 0.8rem;">v${r.version}</td>
        <td style="color: var(--bone); font-size: 0.8rem;">${r.info}</td>
      </tr>
    `).join('');
  }

  function filterExecutionRuns(filter) {
    currentExecutionFilter = filter;
    renderExecutionRuns();
  }


  function formatMinutes(total) {
    const h = Math.floor(total / 60);
    return h ? `${h}h${String(total % 60).padStart(2, '0')}m` : `${total}m`;
  }

  async function loadMeridianFocus() {
    const numberEl = document.getElementById('qDailyFocus');
    const subEl = document.getElementById('qDailyFocusSub');
    if (!numberEl || !subEl) return;
    let data = null;
    try {
      const res = await fetch('/api/reporting/meridian', { cache: 'no-store' });
      if (res.ok) data = (await res.json()).data;
    } catch {}

    if (!data || !data.available) {
      numberEl.textContent = '—';
      numberEl.style.color = 'var(--ash)';
      subEl.textContent = `OFFLINE${data && data.reason ? ` (${data.reason})` : ''}`;
      return;
    }

    numberEl.textContent = formatMinutes(data.today.total_minutes);
    const breakdown = Object.entries(data.today.minutes_by_category)
      .sort((x, y) => y[1] - x[1])
      .map(([category, minutes]) => `${category} ${formatMinutes(minutes)}`)
      .join(' · ');
    subEl.parentElement.title = `Meridian · ${data.today.session_count} sessions today${breakdown ? `\n${breakdown}` : ''}`;

    if (data.daemon_fresh && data.active) {
      const app = data.active.app_name.replace(/\.exe$/i, '');
      numberEl.style.color = 'var(--color-status-live)';
      subEl.textContent = `● ${app} · ${data.active.category} ${formatMinutes(data.active.elapsed_minutes)}`;
    } else {
      numberEl.style.color = 'var(--brass)';
      subEl.textContent = 'IDLE';
    }
  }

  // ---- Tab 05 Reporting: Meridian daily / weekly views ----
  const INSIGHT_ACCENTS = ['var(--ember)', 'var(--brass)', '#5eead4'];
  let reportMode = 'daily';
  let reportDay = null;
  let reportWeekEnd = null;
  let reportStandupText = '';
  let lastFleetSummary = null;

  function localDayString(date) {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  }

  function shiftDayString(day, delta) {
    const [y, m, d] = day.split('-').map(Number);
    return localDayString(new Date(y, m - 1, d + delta));
  }

  function formatDayLabel(day) {
    const [y, m, d] = day.split('-').map(Number);
    return new Date(y, m - 1, d).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  }

  function safeHttpsUrl(url) {
    return typeof url === 'string' && /^https:\/\//i.test(url) ? url : null;
  }

  function categoryRows(minutesByCategory, idleMinutes) {
    const entries = Object.entries(minutesByCategory).filter(([, m]) => m > 0).sort((a, b) => b[1] - a[1]);
    const max = Math.max(1, ...entries.map(([, m]) => m));
    const rows = entries.map(([category, minutes]) => `
      <div class="report-row" style="display:block;">
        <div style="display:flex; justify-content:space-between;"><span>${escapeHtml(category)}</span><span class="report-row-meta">${formatMinutes(minutes)}</span></div>
        <div class="report-bar"><span style="width:${Math.round((minutes / max) * 100)}%"></span></div>
      </div>`).join('');
    const idle = idleMinutes ? `<div class="report-row"><span style="color:var(--ash);">idle (excluded)</span><span class="report-row-meta">${formatMinutes(idleMinutes)}</span></div>` : '';
    return rows || idle ? rows + idle : '<div class="report-empty">No tracked time.</div>';
  }

  function adherenceRing(adherence, loggedMinutes) {
    const planned = adherence.planned || 0;
    const done = adherence.done || 0;
    const pct = planned ? Math.round((done / planned) * 100) : 0;
    const r = 52;
    const circumference = 2 * Math.PI * r;
    const extra = adherence.unplanned_minutes ? ` · +${formatMinutes(adherence.unplanned_minutes)} unplanned` : '';
    return `
      <div class="report-ring">
        <svg width="140" height="140" viewBox="0 0 140 140" aria-label="Plan adherence ${pct}%">
          <circle cx="70" cy="70" r="${r}" fill="none" stroke="rgba(154,144,136,0.2)" stroke-width="10"/>
          <circle cx="70" cy="70" r="${r}" fill="none" stroke="var(--ember)" stroke-width="10"
            stroke-dasharray="${(circumference * pct) / 100} ${circumference}" transform="rotate(-90 70 70)"/>
          <text x="70" y="68" text-anchor="middle" fill="var(--white)" font-size="26" font-weight="800">${done}/${planned}</text>
          <text x="70" y="90" text-anchor="middle" fill="var(--ash)" font-size="11">PLAN DONE</text>
        </svg>
        <div>${formatMinutes(loggedMinutes || 0)} logged${escapeHtml(extra)}</div>
      </div>`;
  }

  function setReportMode(mode) {
    reportMode = mode;
    document.getElementById('reportModeDaily').classList.toggle('active', mode === 'daily');
    document.getElementById('reportModeWeekly').classList.toggle('active', mode === 'weekly');
    document.getElementById('reportDailyView').hidden = mode !== 'daily';
    document.getElementById('reportWeeklyView').hidden = mode !== 'weekly';
    if (mode === 'weekly') loadReportWeek();
    else loadReportDay();
  }

  function stepReportDay(delta) {
    const today = localDayString(new Date());
    const next = delta === 0 ? today : shiftDayString(reportDay || today, delta);
    if (next > today) return;
    reportDay = next;
    loadReportDay();
  }

  function stepReportWeek(delta) {
    const today = localDayString(new Date());
    const next = delta === 0 ? today : shiftDayString(reportWeekEnd || today, delta * 7);
    reportWeekEnd = next > today ? today : next;
    loadReportWeek();
  }

  async function fetchReport(path) {
    try {
      const res = await fetch(path, { cache: 'no-store' });
      if (res.ok) return (await res.json()).data;
    } catch {}
    return null;
  }

  async function loadReportDay() {
    const day = reportDay || localDayString(new Date());
    reportDay = day;
    document.getElementById('reportDayTitle').textContent = formatDayLabel(day);
    const data = await fetchReport(`/api/reporting/meridian/day?date=${day}`);
    if (day !== reportDay) return;

    const headlineEl = document.getElementById('reportDayHeadline');
    const metaEl = document.getElementById('reportDayMeta');
    const adherenceEl = document.getElementById('reportDayAdherence');
    const insightsEl = document.getElementById('reportDayInsights');
    const planEl = document.getElementById('reportDayPlan');
    const unplannedEl = document.getElementById('reportDayUnplanned');
    const standupEl = document.getElementById('reportDayStandup');
    const timeEl = document.getElementById('reportDayTime');
    const commitsEl = document.getElementById('reportDayCommits');
    const fleetEl = document.getElementById('reportDayFleet');

    const meridian = data && data.meridian;
    if (!meridian || !meridian.available) {
      headlineEl.textContent = `Meridian unavailable${meridian && meridian.reason ? ` (${meridian.reason})` : ''}.`;
      metaEl.textContent = '';
      [adherenceEl, insightsEl, planEl, unplannedEl, standupEl, timeEl].forEach((el) => { el.innerHTML = ''; });
    } else {
      const summary = meridian.summary;
      const today = localDayString(new Date());
      metaEl.textContent = summary && summary.generated_at ? `Generated ${new Date(summary.generated_at).toLocaleString()}` : '';
      if (summary) {
        headlineEl.textContent = summary.headline || '';
        adherenceEl.innerHTML = adherenceRing(summary.adherence || {}, summary.logged_minutes);
        insightsEl.innerHTML = summary.insights.map((insight, i) => `
          <div class="report-insight" style="--accent:${INSIGHT_ACCENTS[i % INSIGHT_ACCENTS.length]}">
            <h4>${escapeHtml(insight.title)}</h4><p>${escapeHtml(insight.text)}</p>
          </div>`).join('');
        planEl.innerHTML = summary.plan.length ? summary.plan.map((item) => {
          const url = safeHttpsUrl(item.url);
          const key = item.task_key ? (url ? `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(item.task_key)}</a> ` : `${escapeHtml(item.task_key)} `) : '';
          const mark = item.outcome === 'done' ? '✓' : (item.outcome === 'partial' ? '◐' : '○');
          return `<div class="report-row"><span>${mark} ${key}${escapeHtml(item.title)}</span><span class="report-row-meta">${formatMinutes(item.minutes || 0)}</span></div>`;
        }).join('') : '<div class="report-empty">No plan recorded.</div>';
        unplannedEl.innerHTML = summary.unplanned.length ? summary.unplanned.map((task) =>
          `<div class="report-row"><span>${escapeHtml(task.title)}</span><span class="report-row-meta">${formatMinutes(task.minutes || 0)}</span></div>`).join('')
          : '<div class="report-empty">None.</div>';
        reportStandupText = (summary.standup || []).map((line) => `- ${line}`).join('\n');
        standupEl.innerHTML = (summary.standup || []).map((line) => `<li>${escapeHtml(line)}</li>`).join('') || '<li class="report-empty">No standup.</li>';
      } else {
        headlineEl.textContent = day === today ? 'Summary after midnight — live time and commits below.' : 'No Meridian summary for this day.';
        adherenceEl.innerHTML = '';
        insightsEl.innerHTML = '';
        planEl.innerHTML = '<div class="report-empty">—</div>';
        unplannedEl.innerHTML = '<div class="report-empty">—</div>';
        standupEl.innerHTML = '<li class="report-empty">—</li>';
        reportStandupText = '';
      }
      timeEl.innerHTML = `<div class="report-row"><span>Tracked</span><span class="report-row-meta">${formatMinutes(meridian.time.tracked_minutes)}</span></div>`
        + categoryRows(meridian.time.minutes_by_category, meridian.time.idle_minutes);
    }

    const commits = (data && data.commits) || { count: 0, repos: {} };
    const repoList = Object.entries(commits.repos).sort((a, b) => b[1] - a[1])
      .map(([repo, count]) => `<div class="report-row"><span>${escapeHtml(repo)}</span><span class="report-row-meta">${count}</span></div>`).join('');
    commitsEl.innerHTML = `<div class="report-row"><span>Commits</span><span class="report-row-meta">${commits.count}</span></div>${repoList}`;
    const fleetText = lastFleetSummary ? `${lastFleetSummary.registered} bots · health ${lastFleetSummary.score ?? '—'}/100` : 'fleet status loading';
    fleetEl.innerHTML = `Ironbots: ${escapeHtml(fleetText)} · <a onclick="switchTab('tab-fleet')">open fleet →</a>`;
  }


  async function loadReportWeek() {
    const end = reportWeekEnd || localDayString(new Date());
    reportWeekEnd = end;
    document.getElementById('reportWeekTitle').textContent = `${formatDayLabel(shiftDayString(end, -6))} – ${formatDayLabel(end)}`;
    const data = await fetchReport(`/api/reporting/meridian/week?end=${end}`);
    if (end !== reportWeekEnd) return;

    const kpisEl = document.getElementById('reportWeekKpis');
    const barsEl = document.getElementById('reportWeekBars');
    const daysEl = document.getElementById('reportWeekDays');
    const meridian = data && data.meridian;
    if (!meridian || !meridian.available) {
      kpisEl.innerHTML = '';
      barsEl.innerHTML = '';
      daysEl.innerHTML = `<div class="report-empty">Meridian unavailable${meridian && meridian.reason ? ` (${escapeHtml(meridian.reason)})` : ''}.</div>`;
      return;
    }

    const totals = meridian.totals;
    const commitDays = (data.commits && data.commits.days) || {};
    const coding = totals.minutes_by_category.coding || 0;
    const kpi = (value, label, sub) => `<div><div class="stat-block"><div class="stat-number">${escapeHtml(value)}</div><div class="stat-label">${escapeHtml(label)}</div></div><div class="stat-sub">${escapeHtml(sub)}</div></div>`;
    kpisEl.innerHTML = [
      kpi(formatMinutes(totals.tracked_minutes), 'Tracked', `idle ${formatMinutes(totals.idle_minutes)} excluded`),
      kpi(formatMinutes(Math.round(totals.tracked_minutes / 7)), 'Avg / Day', '7-day rolling'),
      kpi(totals.tracked_minutes ? `${Math.round((coding / totals.tracked_minutes) * 100)}%` : '—', 'Coding', formatMinutes(coding)),
      kpi(`${totals.plan.done}/${totals.plan.planned}`, 'Plan Hit', `${(data.commits && data.commits.total) || 0} commits`),
    ].join('');

    const max = Math.max(1, ...meridian.days.map((d) => d.tracked_minutes));
    barsEl.innerHTML = meridian.days.map((d) => `
      <div title="${escapeHtml(formatMinutes(d.tracked_minutes))}">
        <span>${formatMinutes(d.tracked_minutes)}</span>
        <div class="report-col" style="height:${Math.round((d.tracked_minutes / max) * 100)}%"></div>
        <span>${escapeHtml(formatDayLabel(d.day).split(',')[0])}</span>
      </div>`).join('');

    daysEl.innerHTML = meridian.days.slice().reverse().map((d) => {
      const commits = commitDays[d.day] ? commitDays[d.day].count : 0;
      const plan = d.adherence && d.adherence.planned ? ` · plan ${d.adherence.done}/${d.adherence.planned}` : '';
      return `<div class="report-row" style="cursor:pointer;" onclick="reportDay='${d.day}'; setReportMode('daily');">
        <span><strong>${escapeHtml(formatDayLabel(d.day))}</strong> — ${d.headline ? escapeHtml(d.headline) : '<span class="report-empty">no summary</span>'}</span>
        <span class="report-row-meta">${formatMinutes(d.tracked_minutes)}${plan} · ${commits} commits</span>
      </div>`;
    }).join('');
  }

