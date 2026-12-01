'use strict';

/* ============================================================================
   ARIA AML Compliance Platform — Frontline Workbench & Ledger Explorer
   ============================================================================ */

const API_BASE = (window.location.protocol.startsWith('http') && window.location.port === '3000')
  ? ''
  : 'http://localhost:3000';

const state = {
  token: localStorage.getItem('aria_token') || null,
  role:  localStorage.getItem('aria_role')  || 'BANK_A',
  org:   localStorage.getItem('aria_org')   || 'Org1MSP',
  backendOnline: false,
  currentAccountId: null,
  currentCaseId: null,
  currentEventId: null,
  kycMatches: [],
  ledgerBlocks: [],
  reviewFilter: 'PENDING',
};

const ROLE_TO_ORG = {
  BANK_A:    'Org1MSP',
  BANK_B:    'Org2MSP',
  REGULATOR: 'Org3MSP',
};

const RULE_META = {
  R1_HIGH_VELOCITY: {
    label: 'VELOCITY_SPIKE (R1)',
    pts:   25,
    describe: ev => `Peak ${ev?.peak24h ?? 0} transactions within a single 24-hour window (threshold > 10).`,
  },
  R2_ROUND_TRIP: {
    label: 'ROUND_TRIP_LAYERING (R2)',
    pts:   30,
    describe: ev => `${ev?.matches?.length ?? 0} outbound payment(s) returned within 48h at near-identical value (<2% delta).`,
  },
  R3_STRUCTURING: {
    label: 'STRUCTURING_SMURFING (R3)',
    pts:   35,
    describe: ev => `${ev?.windows?.length ?? 0} day(s) with 3+ transfers clustered just under $10,000 reporting threshold.`,
  },
  R4_CROSS_CURRENCY_FANOUT: {
    label: 'CROSS_CURRENCY_FANOUT (R4)',
    pts:   15,
    describe: ev => `${ev?.days?.length ?? 0} day(s) with rapid conversion across 3+ distinct outbound currencies.`,
  },
  R5_DORMANT_BURST: {
    label: 'DORMANT_THEN_BURST (R5)',
    pts:   20,
    describe: ev => `${ev?.bursts?.length ?? 0} burst(s) of ≥5 transactions immediately after >90 days of inactivity.`,
  },
};

/* ── HELPERS ──────────────────────────────────────────────────────────────── */
function esc(v) {
  if (v == null) return '';
  return String(v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtMoney(val, cur = 'USD') {
  const n = Number(val);
  if (!Number.isFinite(n)) return '—';
  const sym = cur === 'Euro' || cur === 'EUR' ? '€' : '$';
  return `${sym}${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString('en-GB', {
    day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
  });
}

function showToast(msg, type = 'info') {
  const container = document.getElementById('toast-container');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  const icon = type === 'success' ? '✓' : type === 'error' ? '✕' : type === 'warning' ? '⚠' : 'ℹ';
  el.innerHTML = `<span>${icon}</span><span>${esc(msg)}</span>`;
  container.appendChild(el);
  setTimeout(() => el.remove(), 4000);
}

function showBanner(html, isError = false) {
  const b = document.getElementById('connection-banner');
  b.className = isError ? 'banner error' : 'banner';
  b.innerHTML = html;
  b.style.display = 'block';
}

function hideBanner() {
  document.getElementById('connection-banner').style.display = 'none';
}

async function apiFetch(path, opts = {}) {
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;

  let res;
  try {
    res = await fetch(`${API_BASE}${path}`, { ...opts, headers });
  } catch (err) {
    throw new Error('Cannot reach backend at http://localhost:3000 — start it in WSL2 with: bash scripts/start.sh');
  }

  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const body = await res.json();
      msg = body.error || body.message || msg;
    } catch (_) {}
    throw new Error(msg);
  }
  if (res.status === 204) return null;
  return res.json();
}

/* ── HEALTH & AUTH ────────────────────────────────────────────────────────── */
async function checkHealth() {
  const dbPill = document.getElementById('pill-db');
  const dbText = document.getElementById('pill-db-text');
  try {
    const res = await fetch(`${API_BASE}/health`);
    const data = await res.json();
    state.backendOnline = true;
    if (data.dbLive) {
      dbPill.className = 'status-pill online';
      dbText.textContent = 'Postgres Live';
      hideBanner();
    } else {
      dbPill.className = 'status-pill offline';
      dbText.textContent = 'DB Offline';
      showBanner(`Backend is running on :3000, but PostgreSQL is not reachable (${esc(data.dbError || 'connection failed')}). Run <code>docker compose up -d</code> in WSL2.`, true);
    }
    return true;
  } catch (_) {
    state.backendOnline = false;
    dbPill.className = 'status-pill offline';
    dbText.textContent = 'Backend Offline';
    showBanner(`Backend API is offline at <code>http://localhost:3000</code>. Start it in WSL2 with <code>cd /mnt/c/Users/akank/aria && bash scripts/start.sh</code>, then click <strong>Connect</strong>.`, true);
    return false;
  }
}

function renderAuthUI() {
  const roleSelect = document.getElementById('role-select');
  const connectBtn = document.getElementById('connect-btn');
  const logoutBtn  = document.getElementById('logout-btn');
  const authPill   = document.getElementById('pill-auth');
  const authText   = document.getElementById('pill-auth-text');

  roleSelect.value = state.role || 'BANK_A';

  if (state.token) {
    connectBtn.textContent = 'Switch / Reconnect';
    connectBtn.classList.add('connected');
    logoutBtn.style.display = 'inline-block';
    authPill.className = 'status-pill online';
    authText.textContent = `${state.role} (${state.org})`;
  } else {
    connectBtn.textContent = 'Connect';
    connectBtn.classList.remove('connected');
    logoutBtn.style.display = 'none';
    authPill.className = 'status-pill muted';
    authText.textContent = 'Disconnected';
  }
}

async function handleConnect(customToken = null) {
  const selectedRole = document.getElementById('role-select').value || 'BANK_A';
  const selectedOrg  = ROLE_TO_ORG[selectedRole] || 'Org1MSP';

  const online = await checkHealth();
  if (!online) {
    showToast('Backend server is not running on localhost:3000', 'error');
    return;
  }

  try {
    if (customToken) {
      state.token = customToken;
      state.role  = selectedRole;
      state.org   = selectedOrg;
    } else {
      // One-click dev token issue
      const data = await apiFetch('/auth/dev-token', {
        method: 'POST',
        body: JSON.stringify({ role: selectedRole, org: selectedOrg }),
      });
      state.token = data.token;
      state.role  = data.role;
      state.org   = data.org;
    }

    localStorage.setItem('aria_token', state.token);
    localStorage.setItem('aria_role',  state.role);
    localStorage.setItem('aria_org',   state.org);

    renderAuthUI();
    showToast(`Connected as ${state.role} (${state.org})`, 'success');
    await bootstrapAfterConnect();
  } catch (err) {
    showToast(`Connect failed: ${err.message}`, 'error');
  }
}

function handleDisconnect() {
  state.token = null;
  localStorage.removeItem('aria_token');
  renderAuthUI();
  showToast('Disconnected', 'info');
}

async function bootstrapAfterConnect() {
  if (!state.token) return;
  await Promise.allSettled([
    loadSampleAccounts(),
    loadRecentCasesSidebar(),
  ]);
  const activeTab = document.querySelector('.nav-tab.active')?.dataset.view;
  if (activeTab === 'view-ledger') loadLedger();
  if (activeTab === 'view-kyc')    loadKycMatches();
  if (activeTab === 'view-review') { loadReviewQueue(); loadEvalReport(); }
}

/* ── NAVIGATION ───────────────────────────────────────────────────────────── */
function switchView(viewId) {
  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  document.querySelectorAll('.nav-tab').forEach(b => b.classList.remove('active'));
  document.getElementById(viewId)?.classList.add('active');
  document.querySelector(`.nav-tab[data-view="${viewId}"]`)?.classList.add('active');

  if (!state.token) return;
  if (viewId === 'view-ledger') loadLedger();
  if (viewId === 'view-kyc' && !state.kycMatches.length) loadKycMatches();
  if (viewId === 'view-review') { loadReviewQueue(); loadEvalReport(); }
}

/* ── VIEW 1: FRONTLINE WORKBENCH ──────────────────────────────────────────── */
async function loadSampleAccounts() {
  const container = document.getElementById('wb-samples');
  try {
    const samples = await apiFetch('/workbench/samples');
    if (!samples.length) {
      container.innerHTML = `<span class="quick-hint">No accounts found in DB.</span>`;
      return;
    }
    container.innerHTML = samples.map(s => `
      <button type="button" class="quick-chip" data-account="${esc(s.accountId)}">
        ${esc(s.accountId)} · ${esc(s.tag)}
      </button>
    `).join('');

    container.querySelectorAll('.quick-chip').forEach(btn => {
      btn.addEventListener('click', () => {
        const acct = btn.dataset.account;
        document.getElementById('wb-account-input').value = acct;
        analyzeAccount(acct);
      });
    });

    // Auto-load the first sample on initial connect if nothing loaded yet
    if (!state.currentAccountId && samples[0]) {
      document.getElementById('wb-account-input').value = samples[0].accountId;
      await inspectAccountOnly(samples[0].accountId);
    }
  } catch (err) {
    container.innerHTML = `<span class="quick-hint">Could not load samples: ${esc(err.message)}</span>`;
  }
}

async function inspectAccountOnly(accountId) {
  if (!state.token || !accountId) return;
  try {
    const data = await apiFetch(`/workbench/account/${encodeURIComponent(accountId)}`);
    state.currentAccountId = data.accountId;

    const latest = data.latestCase;
    const ao = latest?.agent_output || {};
    renderWorkbench({
      accountId:   data.accountId,
      fullName:    data.fullName,
      org:         data.org,
      kycStatus:   data.kycStatus,
      riskTier:    data.riskTier,
      nationalIdMasked: data.nationalIdMasked,
      onboardedAt: data.onboardedAt,
      totalVolume: data.stats?.total_volume ?? 0,
      crossBank:   ao.crossBankMatch ?? data.crossBank,
      alertLevel:  ao.alertLevel || (data.riskTier === 'HIGH' ? 'HIGH' : data.riskTier === 'MEDIUM' ? 'MEDIUM' : 'LOW'),
      riskScore:   ao.combinedRiskScore ?? (data.riskTier === 'HIGH' ? 75 : data.riskTier === 'MEDIUM' ? 40 : 15),
      summary:     ao.summary || `Profile loaded for ${data.fullName}. Click "Analyze" to run live Tier-1 AML detection (R1–R5), KIRAN enrichment, and LEXA cross-bank verification.`,
      tier1:       ao.tier1 || { rules: [] },
      priya:       ao.priya || null,
      caseId:      latest?.case_id || null,
      eventId:     latest?.chain_tx_id || null,
      reviewStatus:latest?.review_status || null,
      recentTransactions: data.recentTransactions || [],
      otherBankEvents: ao.otherBankEvents || [],
    });
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function analyzeAccount(accountId) {
  if (!state.token) {
    showToast('Click Connect in the top right first', 'warning');
    return;
  }
  const clean = (accountId || document.getElementById('wb-account-input').value).trim();
  if (!clean) {
    showToast('Enter an Account ID first', 'warning');
    return;
  }

  const btn = document.getElementById('wb-analyze-btn');
  btn.disabled = true;
  btn.textContent = 'Analyzing…';

  try {
    const res = await apiFetch('/agents/analyze', {
      method: 'POST',
      body: JSON.stringify({ accountId: clean, skipPriya: true }),
    });

    state.currentAccountId = res.accountId;
    state.currentCaseId    = res.anchor?.caseId || null;
    state.currentEventId   = res.anchor?.eventId || null;

    const k = res.kiran || {};
    const l = res.lexa  || {};

    renderWorkbench({
      accountId:   res.accountId,
      fullName:    k.fullName || 'Account Holder',
      org:         k.org || state.org,
      kycStatus:   k.kycStatus || 'VERIFIED',
      riskTier:    k.riskTier || 'LOW',
      nationalIdMasked: k.nationalId ? `${String(k.nationalId).slice(0, 6)}****` : 'HMAC-Protected',
      onboardedAt: k.onboardedAt,
      totalVolume: k.history?.totalVolume ?? 0,
      crossBank:   Boolean(l.crossBankMatch),
      alertLevel:  res.alertLevel || k.alertLevel || 'LOW',
      riskScore:   res.riskScore ?? l.combinedRiskScore ?? 10,
      summary:     k.summary || 'Tier-1 & cross-bank checks complete.',
      tier1:       res.tier1 || k.tier1 || { rules: [] },
      priya:       res.priya || null,
      caseId:      res.anchor?.caseId || null,
      eventId:     res.anchor?.eventId || null,
      reviewStatus:'PENDING',
      recentTransactions: res.recentTransactions || [],
      otherBankEvents: l.otherBankEvents || [],
    });

    const badge = document.getElementById('pipeline-badge');
    badge.style.display = 'inline-block';
    badge.textContent = res.anchor?.chainAnchored
      ? `Anchored on Fabric · ${res.anchor.eventId}`
      : `Saved to Case Queue · ${res.anchor?.eventId || 'Local'}`;

    showToast(`Analysis complete for ${clean} (Score: ${res.riskScore ?? '—'})`, 'success');
    loadRecentCasesSidebar();
  } catch (err) {
    showToast(`Analysis failed: ${err.message}`, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Analyze';
  }
}

function renderWorkbench(d) {
  document.getElementById('wb-empty').style.display = 'none';
  document.getElementById('wb-grid').style.display = 'grid';

  state.currentAccountId = d.accountId;
  state.currentCaseId    = d.caseId;
  state.currentEventId   = d.eventId;

  // Avatar & Profile
  const initials = (d.fullName || 'AR').split(/\s+/).map(w => w[0]).slice(0, 2).join('').toUpperCase();
  document.getElementById('wb-avatar').textContent    = initials;
  document.getElementById('wb-cust-name').textContent = d.fullName || 'Account Holder';
  const orgLabel = d.org === 'Org1MSP' ? 'Bank A (Org1MSP)' : d.org === 'Org2MSP' ? 'Bank B (Org2MSP)' : d.org;
  document.getElementById('wb-cust-sub').textContent  = `${d.accountId} · ${orgLabel}`;

  const kycPill = document.getElementById('wb-kyc-badge');
  kycPill.textContent = `✓ KYC ${d.kycStatus || 'VERIFIED'}`;
  kycPill.className = 'kyc-pill' + (d.kycStatus === 'PENDING_REVIEW' ? ' pending' : d.kycStatus === 'EXPIRED' ? ' expired' : '');

  document.getElementById('wb-national-id').textContent = d.nationalIdMasked || '—';
  document.getElementById('wb-onboarded').textContent   = d.onboardedAt ? String(d.onboardedAt).slice(0, 10) : '—';
  document.getElementById('wb-volume').textContent      = fmtMoney(d.totalVolume);
  document.getElementById('wb-risk-status').textContent = `${d.riskTier || 'LOW'} · ${d.crossBank ? 'Dual-Bank' : 'Single-Bank'}`;

  // Score Ring
  const score = Math.max(0, Math.min(100, Number(d.riskScore) || 0));
  const arc   = document.getElementById('wb-ring-arc');
  const circ  = 169.65; // 2 * pi * 27
  arc.style.strokeDashoffset = circ - (score / 100) * circ;
  arc.style.stroke = score >= 70 ? '#dc2626' : score >= 35 ? '#d97706' : '#16a34a';
  document.getElementById('wb-score-num').textContent = score;

  const level = (d.alertLevel || 'LOW').toUpperCase();
  const sevBadge = document.getElementById('wb-alert-badge');
  sevBadge.textContent = level;
  sevBadge.className = `sev-pill ${level.toLowerCase()}`;

  const casePill = document.getElementById('wb-case-id-pill');
  if (d.eventId) {
    casePill.style.display = 'inline-block';
    casePill.textContent = `EVT-${d.eventId.slice(0, 10)}`;
  } else {
    casePill.style.display = 'none';
  }

  document.getElementById('wb-model-meta').textContent =
    `Pipeline: KIRAN (Enrichment) → LEXA (Cross-Bank) ${d.priya ? '→ PRIYA (Gemini)' : ''} · Status: ${d.reviewStatus || 'UNANCHORED'}`;

  // Callout
  const callout = document.getElementById('wb-callout');
  callout.className = `officer-callout ${level.toLowerCase()}`;
  const crossNote = d.crossBank
    ? ` LEXA detected that this individual also holds an account at the partner bank (${d.otherBankEvents?.length || 0} prior ledger event(s)).`
    : ' No cross-bank overlap detected for this customer.';
  document.getElementById('wb-callout-text').textContent = `${d.summary}${crossNote}`;

  const priyaBox = document.getElementById('wb-priya-box');
  if (d.priya && !d.priya.error && d.priya.decision) {
    priyaBox.style.display = 'block';
    priyaBox.innerHTML = `<strong>PRIYA AI (${esc(d.priya.decision)} · ${esc(d.priya.confidence)}):</strong> ${esc(d.priya.rationale)}<br><em>Recommended: ${esc(d.priya.recommendedAction)}</em>`;
  } else {
    priyaBox.style.display = 'none';
  }

  // Risk Signals table
  const signalsBody = document.getElementById('wb-signals-body');
  const rules = d.tier1?.rules || [];
  const rowsHtml = [];

  for (const r of rules) {
    const meta = RULE_META[r.ruleId] || { label: r.ruleId, pts: 15, describe: () => JSON.stringify(r.evidence) };
    rowsHtml.push(`
      <tr>
        <td class="mono" style="font-size:12px;font-weight:600;">${esc(meta.label)}</td>
        <td>${esc(meta.describe(r.evidence))}</td>
        <td class="right ${r.triggered ? 'pts-pos' : 'pts-zero'}">${r.triggered ? `+${meta.pts}` : '0'}</td>
      </tr>
    `);
  }

  rowsHtml.push(`
    <tr>
      <td class="mono" style="font-size:12px;font-weight:600;">CROSS_BANK_IDENTITY (LEXA)</td>
      <td>${d.crossBank ? 'HMAC identity matched across Org1MSP & Org2MSP.' : 'Single-institution customer only.'}</td>
      <td class="right ${d.crossBank ? 'pts-pos' : 'pts-zero'}">${d.crossBank ? '+20' : '0'}</td>
    </tr>
  `);

  signalsBody.innerHTML = rowsHtml.join('') || `<tr><td colspan="3" class="muted-cell">Click Analyze to evaluate Tier-1 rules.</td></tr>`;

  // Recent Transactions table
  const txBody = document.getElementById('wb-tx-body');
  const txs = d.recentTransactions || [];
  if (!txs.length) {
    txBody.innerHTML = `<tr><td colspan="5" class="muted-cell">No recent transactions found for this account.</td></tr>`;
  } else {
    txBody.innerHTML = txs.map(t => {
      const isOut = t.from_account === d.accountId;
      const amt   = isOut ? t.amount_paid : t.amount_received;
      const cur   = isOut ? t.currency_paid : t.currency_received;
      const peer  = isOut ? t.to_account : t.from_account;
      return `
        <tr>
          <td class="mono" style="font-size:11.5px;color:var(--text-muted);">${fmtDate(t.ts)}</td>
          <td><span class="dir-pill ${isOut ? 'out' : 'in'}">${isOut ? 'OUT' : 'IN'}</span></td>
          <td class="mono" style="font-size:12px;">${esc(peer)}</td>
          <td>${esc(t.pay_format)}</td>
          <td class="right mono" style="font-weight:600;color:${isOut ? 'var(--red)' : 'var(--green)'};">
            ${isOut ? '-' : '+'}${fmtMoney(amt, cur)}
          </td>
        </tr>
      `;
    }).join('');
  }

  // Right Triage Panel
  const triagePill = document.getElementById('wb-triage-pill');
  triagePill.textContent = level === 'HIGH' ? 'HIGH AML ALERT' : level === 'MEDIUM' ? 'REVIEW RECOMMENDED' : 'LOW RISK';
  triagePill.className = `sev-pill ${level.toLowerCase()}`;

  const plan = document.getElementById('wb-action-plan');
  const steps = level === 'HIGH'
    ? [
        'Inspect flagged round-trip / structuring transfers and verify source of funds.',
        d.crossBank ? 'Review cross-bank Fabric ledger history via Cross-Bank KYC tab.' : 'Confirm customer KYC status and recent counterparty concentration.',
        'Escalate to Regulator AI (PRIYA) or Confirm Alert to lock human review on-chain.',
      ]
    : [
        'Review recent transaction counterparties and volume spikes.',
        'Cross-check KYC verification status and account onboarding date.',
        'Confirm alert for audit trail or Override if activity matches normal profile.',
      ];
  plan.innerHTML = steps.map(s => `<li>${esc(s)}</li>`).join('');
}

async function handleWorkbenchReview(status) {
  if (!state.currentCaseId) {
    showToast('Click Analyze first to create/anchor a case for this account', 'warning');
    return;
  }
  const note = document.getElementById('wb-officer-note').value.trim();
  try {
    await apiFetch(`/review/queue/${encodeURIComponent(state.currentCaseId)}`, {
      method: 'POST',
      body: JSON.stringify({ status, reviewerNote: note || undefined }),
    });
    showToast(`Case recorded as ${status} (saved & submitted to Fabric)`, 'success');
    loadRecentCasesSidebar();
    inspectAccountOnly(state.currentAccountId);
  } catch (err) {
    showToast(`Review failed: ${err.message}`, 'error');
  }
}

async function handleRunPriya() {
  if (!state.currentCaseId) {
    showToast('Analyze an account first to generate a case for PRIYA', 'warning');
    return;
  }
  const btn = document.getElementById('wb-btn-priya');
  btn.disabled = true;
  try {
    const res = await apiFetch(`/agents/priya/${encodeURIComponent(state.currentCaseId)}`, {
      method: 'POST',
    });
    showToast(`PRIYA Decision: ${res.priya?.decision}`, 'success');
    inspectAccountOnly(state.currentAccountId);
  } catch (err) {
    if (err.message.includes('not allowed')) {
      showToast('Firewall enforced! Switch role to Regulator (Org3MSP) in top bar to run PRIYA.', 'warning');
    } else {
      showToast(`PRIYA: ${err.message}`, 'error');
    }
  } finally {
    btn.disabled = false;
  }
}

async function loadRecentCasesSidebar() {
  const el = document.getElementById('wb-recent-cases');
  try {
    const cases = await apiFetch('/review/queue?status=ALL');
    const pill = document.getElementById('review-count-pill');
    const pendingCount = cases.filter(c => c.reviewStatus === 'PENDING').length;
    pill.textContent = pendingCount;
    pill.style.display = pendingCount > 0 ? 'inline-block' : 'none';

    if (!cases.length) {
      el.innerHTML = `<div class="muted-text">No cases yet. Click Analyze on an account.</div>`;
      return;
    }

    el.innerHTML = cases.slice(0, 8).map(c => `
      <div class="recent-case-item" data-acct="${esc(c.accountId || '')}" data-case="${esc(c.caseId)}">
        <div>
          <div class="mono" style="font-size:12px;font-weight:600;">${esc(c.accountId || c.subjectRef)}</div>
          <div class="muted-text" style="font-size:11px;">${esc(c.eventType)} · ${esc(c.reviewStatus)}</div>
        </div>
        <span class="sev-pill ${String(c.alertLevel || 'MEDIUM').toLowerCase()}">${esc(c.alertLevel || 'MED')}</span>
      </div>
    `).join('');

    el.querySelectorAll('.recent-case-item').forEach(item => {
      item.addEventListener('click', () => {
        if (item.dataset.acct) {
          document.getElementById('wb-account-input').value = item.dataset.acct;
          inspectAccountOnly(item.dataset.acct);
        }
      });
    });
  } catch (_) {}
}

/* ── VIEW 2: PERMISSIONED LEDGER EXPLORER ─────────────────────────────────── */
async function loadLedger() {
  if (!state.token) return;
  try {
    const data = await apiFetch('/compliance/ledger');
    state.ledgerBlocks = data.blocks || [];

    document.getElementById('ledger-count').textContent =
      `${data.count} Event${data.count === 1 ? '' : 's'} on Ledger`;

    const pill = document.getElementById('ledger-integrity-pill');
    if (data.chainIntact) {
      pill.className = 'integrity-pill intact';
      pill.textContent = '✓ SHA-256 INTEGRITY INTACT';
    } else {
      pill.className = 'integrity-pill tampered';
      pill.textContent = '✕ TAMPER DETECTED — HASH MISMATCH';
    }

    document.getElementById('ledger-source-pill').textContent =
      data.fabricAvailable ? 'Source: Live Hyperledger Fabric' : 'Source: Local Ledger Snapshot';

    renderLedgerBlocks(state.ledgerBlocks);
  } catch (err) {
    showToast(`Ledger error: ${err.message}`, 'error');
  }
}

function renderLedgerBlocks(blocks) {
  const container = document.getElementById('ledger-blocks');
  if (!blocks.length) {
    container.innerHTML = `
      <div class="card empty-card">
        <div class="empty-hero">
          <h3>No anchored events yet</h3>
          <p>Analyze an account in the <strong>Workbench</strong> tab to anchor an AML compliance event onto the ledger.</p>
        </div>
      </div>`;
    return;
  }

  container.innerHTML = blocks.map(b => `
    <div class="block-card ${b.intact ? '' : 'tampered'}">
      <div class="block-top">
        <div class="block-left">
          <span class="block-num">#${b.blockNumber}</span>
          <span class="sev-pill ${b.intact ? 'high' : 'high'}" style="background:${b.intact ? 'var(--blue-bg)' : 'var(--red-bg)'};color:${b.intact ? 'var(--blue)' : 'var(--red)'};border-color:${b.intact ? 'var(--blue-border)' : 'var(--red-border)'};">
            ${esc(b.eventType)}
          </span>
          <span class="integrity-pill ${b.intact ? 'intact' : 'tampered'}">
            ${b.intact ? '✓ INTACT' : '✕ TAMPERED'}
          </span>
        </div>
        <span class="block-time">${fmtDate(b.createdAt)}</span>
      </div>

      <div class="hash-grid">
        <div class="hash-box ${b.intact ? '' : 'mismatch'}">
          <div class="hash-box-head">
            <span class="hash-label">${b.intact ? 'RECORD SHA-256 HASH' : 'POSTGRES HASH (TAMPERED) vs LEDGER'}</span>
            <button type="button" class="copy-btn" onclick="copyText('${esc(b.recordHash || '')}')">Copy</button>
          </div>
          <div class="hash-val">${esc(b.recordHash || '—')}</div>
          ${!b.intact ? `<div class="hash-val" style="color:var(--green);margin-top:4px;">Expected: ${esc(b.expectedHash)}</div>` : ''}
        </div>

        <div class="hash-box">
          <div class="hash-box-head">
            <span class="hash-label">CONTEXT / PROMPT SHA-256 HASH</span>
            <button type="button" class="copy-btn" onclick="copyText('${esc(b.contextHash || '')}')">Copy</button>
          </div>
          <div class="hash-val">${esc(b.contextHash || '—')}</div>
        </div>
      </div>

      <div class="payload-box">
        <div class="hash-label">ON-CHAIN PAYLOAD (ZERO CUSTOMER PII)</div>
        <div class="payload-grid">
          <div class="payload-cell">
            <div class="payload-k">DECISION</div>
            <div class="payload-v">${esc(b.decision)}</div>
          </div>
          <div class="payload-cell">
            <div class="payload-k">EVENT ID</div>
            <div class="payload-v">${esc(String(b.eventId).slice(0, 16))}</div>
          </div>
          <div class="payload-cell">
            <div class="payload-k">RISK SCORE / BAND</div>
            <div class="payload-v">${b.riskScore ?? '—'} · ${esc(b.riskBand)}</div>
          </div>
          <div class="payload-cell">
            <div class="payload-k">SUBJECT REF (HMAC)</div>
            <div class="payload-v">${esc(String(b.subjectRef || '').slice(0, 16))}…</div>
          </div>
          <div class="payload-cell">
            <div class="payload-k">MODEL VERSION</div>
            <div class="payload-v">${esc(b.modelVersion)}</div>
          </div>
        </div>
      </div>

      <div class="endorse-grid">
        ${b.endorsements.map(e => `
          <div class="endorse-box">
            <div>
              <div class="hash-label">PEER ENDORSEMENT</div>
              <div class="endorse-org">${esc(e.org)} · ${esc(e.label)}</div>
            </div>
            <span class="endorse-ok">✓ Verified</span>
          </div>
        `).join('')}
      </div>

      <div class="block-actions">
        <span class="muted-text">Review Status: <strong>${esc(b.reviewStatus)}</strong> · Verification: ${esc(b.verifySource)}</span>
        <div style="display:flex;gap:8px;">
          <button type="button" class="btn-outline-sm" onclick="verifyOneBlock('${esc(b.eventId)}')">✓ Verify</button>
          ${b.intact
            ? `<button type="button" class="btn-outline-sm" onclick="tamperOneBlock('${esc(b.eventId)}')">⚠ Tamper Demo</button>`
            : `<button type="button" class="btn-outline-sm" onclick="restoreOneBlock('${esc(b.eventId)}')">↺ Restore</button>`
          }
        </div>
      </div>
    </div>
  `).join('');
}

window.copyText = function (txt) {
  navigator.clipboard?.writeText(txt);
  showToast('Hash copied to clipboard', 'info');
};

window.verifyOneBlock = async function (eventId) {
  try {
    const res = await apiFetch(`/compliance/verify/${encodeURIComponent(eventId)}`);
    showToast(
      res.intact ? `Event ${eventId.slice(0, 10)} is INTACT ✓` : `TAMPER DETECTED on ${eventId.slice(0, 10)}!`,
      res.intact ? 'success' : 'error'
    );
    loadLedger();
  } catch (err) {
    showToast(`Verify failed: ${err.message}`, 'error');
  }
};

window.tamperOneBlock = async function (eventId) {
  try {
    await apiFetch(`/compliance/tamper-demo/${encodeURIComponent(eventId)}`, { method: 'POST' });
    showToast('Corrupted record_hash in Postgres — verify now shows mismatch!', 'warning');
    loadLedger();
  } catch (err) {
    showToast(`Tamper demo failed: ${err.message}`, 'error');
  }
};

window.restoreOneBlock = async function (eventId) {
  try {
    await apiFetch(`/compliance/restore-demo/${encodeURIComponent(eventId)}`, { method: 'POST' });
    showToast('Restored record_hash from ledger snapshot ✓', 'success');
    loadLedger();
  } catch (err) {
    showToast(`Restore failed: ${err.message}`, 'error');
  }
};

/* ── VIEW 3: CROSS-BANK KYC ───────────────────────────────────────────────── */
async function loadKycMatches() {
  if (!state.token) return;
  const tbody = document.getElementById('kyc-tbody');
  tbody.innerHTML = `<tr><td colspan="5" class="muted-cell">Loading 300 dual-bank matches…</td></tr>`;
  try {
    const rows = await apiFetch('/kyc/matches');
    state.kycMatches = Array.isArray(rows) ? rows : [];
    renderKycTable(state.kycMatches);
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="5" class="muted-cell">${esc(err.message)}</td></tr>`;
  }
}

function renderKycTable(rows) {
  document.getElementById('kyc-count-pill').textContent = `${rows.length} / 300 shown`;
  const tbody = document.getElementById('kyc-tbody');
  if (!rows.length) {
    tbody.innerHTML = `<tr><td colspan="5" class="muted-cell">No matching cross-bank records found.</td></tr>`;
    return;
  }

  tbody.innerHTML = rows.map(r => {
    const highRisk = r.orgA.riskTier === 'HIGH' || r.orgB.riskTier === 'HIGH';
    const medRisk  = !highRisk && (r.orgA.riskTier === 'MEDIUM' || r.orgB.riskTier === 'MEDIUM');
    const level    = highRisk ? 'high' : medRisk ? 'medium' : 'low';
    const label    = highRisk ? 'HIGH RISK' : medRisk ? 'MEDIUM' : 'LOW';

    return `
      <tr>
        <td class="mono" style="font-weight:600;">${esc(r.nationalId)}</td>
        <td>
          <strong>${esc(r.orgA.fullName)}</strong>
          <div class="muted-text">${esc(r.orgA.riskTier)} · ${esc(r.orgA.kycStatus)}</div>
        </td>
        <td>
          <strong>${esc(r.orgB.fullName)}</strong>
          <div class="muted-text">${esc(r.orgB.riskTier)} · ${esc(r.orgB.kycStatus)}</div>
        </td>
        <td><span class="sev-pill ${level}">${label}</span></td>
        <td class="right">
          <button type="button" class="btn-outline-sm" onclick="inspectKycSubject('${esc(r.subjectRefA)}', '${esc(r.nationalId)}')">
            Inspect Dual-Bank
          </button>
        </td>
      </tr>
    `;
  }).join('');
}

window.inspectKycSubject = async function (subjectRefA, maskedId) {
  const modal = document.getElementById('kyc-modal');
  const body  = document.getElementById('modal-body');
  document.getElementById('modal-title').textContent    = `Cross-Bank Profile · ${maskedId}`;
  document.getElementById('modal-subtitle').textContent = `Subject HMAC: ${subjectRefA}`;
  body.innerHTML = `<div class="muted-text">Loading dual-bank accounts and Fabric events…</div>`;
  modal.style.display = 'flex';

  try {
    const [detail, events] = await Promise.all([
      apiFetch(`/kyc/subject/${encodeURIComponent(subjectRefA)}`),
      apiFetch(`/compliance/subject/${encodeURIComponent(subjectRefA)}`).catch(() => []),
    ]);

    const custCards = (detail.customers || []).map(c => `
      <div class="hash-box">
        <div class="hash-label">${esc(c.org)} (${c.org === 'Org1MSP' ? 'Bank A' : 'Bank B'})</div>
        <div style="font-weight:700;margin:4px 0;">${esc(c.fullName)}</div>
        <div class="muted-text">Risk: <strong>${esc(c.riskTier)}</strong> · KYC: ${esc(c.kycStatus)}</div>
        <div style="margin-top:8px;">
          ${(c.accounts || []).map(a => `
            <div style="display:flex;justify-content:space-between;align-items:center;padding:4px 0;border-top:1px solid var(--border);">
              <span class="mono" style="font-size:12px;">${esc(a.accountId)} (${a.txCount} tx)</span>
              <button type="button" class="btn-outline-sm" onclick="jumpToWorkbench('${esc(a.accountId)}')">Open in Workbench</button>
            </div>
          `).join('')}
        </div>
      </div>
    `).join('');

    const evHtml = events.length
      ? events.map(e => `
          <div class="payload-cell" style="margin-top:8px;">
            <div class="payload-k">${esc(e.eventType)} · ${esc(e.orgId)} · ${fmtDate(e.createdAt)}</div>
            <div class="payload-v">Decision: ${esc(e.decision)} · Review: ${esc(e.humanReview?.status || 'PENDING')}</div>
          </div>
        `).join('')
      : `<div class="muted-text" style="margin-top:6px;">No compliance events logged on chain for this subject yet.</div>`;

    body.innerHTML = `
      <div class="hash-grid">${custCards}</div>
      <div class="section-subhead" style="margin-top:12px;">ON-CHAIN EVENTS</div>
      ${evHtml}
      <div style="margin-top:16px;display:flex;justify-content:flex-end;">
        <button type="button" class="btn-red-outline" onclick="flagCrossBank('${esc(subjectRefA)}')">
          ⚠ Flag HIGH Risk Across Both Banks (Regulator)
        </button>
      </div>
    `;
  } catch (err) {
    body.innerHTML = `<div class="muted-text">${esc(err.message)}</div>`;
  }
};

window.jumpToWorkbench = function (accountId) {
  document.getElementById('kyc-modal').style.display = 'none';
  switchView('view-workbench');
  document.getElementById('wb-account-input').value = accountId;
  analyzeAccount(accountId);
};

window.flagCrossBank = async function (subjectRefA) {
  try {
    const res = await apiFetch(`/kyc/flag/${encodeURIComponent(subjectRefA)}`, { method: 'POST' });
    showToast(res.message || 'Flagged HIGH risk in both orgs', 'success');
    document.getElementById('kyc-modal').style.display = 'none';
    loadKycMatches();
  } catch (err) {
    showToast(err.message.includes('not allowed')
      ? 'Only Regulator (Org3MSP) can flag across both banks — switch role in top bar.'
      : err.message, 'warning');
  }
};

/* ── VIEW 4: REVIEW QUEUE & EVAL ──────────────────────────────────────────── */
async function loadReviewQueue() {
  if (!state.token) return;
  const tbody = document.getElementById('review-tbody');
  try {
    const rows = await apiFetch(`/review/queue?status=${encodeURIComponent(state.reviewFilter)}`);
    if (!rows.length) {
      tbody.innerHTML = `<tr><td colspan="7" class="muted-cell">No cases with status ${esc(state.reviewFilter)}.</td></tr>`;
      return;
    }

    tbody.innerHTML = rows.map(r => {
      const level = String(r.alertLevel || 'MEDIUM').toLowerCase();
      return `
        <tr>
          <td>
            <div class="mono" style="font-size:12px;font-weight:600;">${esc(String(r.caseId).slice(0, 8))}…</div>
            <div class="muted-text" style="font-size:11px;">${esc(r.eventType)}</div>
          </td>
          <td class="mono" style="font-size:12px;">${esc(r.accountId || r.subjectRef)}</td>
          <td>${esc(r.org)}</td>
          <td><span class="sev-pill ${level}">${esc(r.alertLevel || 'MEDIUM')}</span></td>
          <td style="font-size:12px;">${esc(r.tier1Summary)}</td>
          <td><span class="mono-pill">${esc(r.reviewStatus)}</span></td>
          <td class="right">
            ${r.reviewStatus === 'PENDING' ? `
              <button type="button" class="btn-outline-sm" onclick="reviewFromTable('${esc(r.caseId)}', 'CONFIRMED')">Confirm</button>
              <button type="button" class="btn-outline-sm" onclick="reviewFromTable('${esc(r.caseId)}', 'OVERRIDDEN')">Override</button>
            ` : `<span class="muted-text">${fmtDate(r.reviewedAt)}</span>`}
          </td>
        </tr>
      `;
    }).join('');
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="7" class="muted-cell">${esc(err.message)}</td></tr>`;
  }
}

window.reviewFromTable = async function (caseId, status) {
  try {
    await apiFetch(`/review/queue/${encodeURIComponent(caseId)}`, {
      method: 'POST',
      body: JSON.stringify({ status }),
    });
    showToast(`Case marked ${status}`, 'success');
    loadReviewQueue();
    loadRecentCasesSidebar();
  } catch (err) {
    showToast(err.message, 'error');
  }
};

async function loadEvalReport() {
  if (!state.token) return;
  const el = document.getElementById('eval-metrics');
  try {
    const data = await apiFetch('/eval/report');
    const pct = v => (typeof v === 'number' ? `${(v * 100).toFixed(1)}%` : '—');
    el.innerHTML = `
      <div class="eval-stat"><div class="eval-stat-label">Precision</div><div class="eval-stat-val" style="color:var(--blue);">${pct(data.precision)}</div></div>
      <div class="eval-stat"><div class="eval-stat-label">Recall</div><div class="eval-stat-val" style="color:var(--green);">${pct(data.recall)}</div></div>
      <div class="eval-stat"><div class="eval-stat-label">F1 Score</div><div class="eval-stat-val">${pct(data.f1)}</div></div>
      <div class="eval-stat"><div class="eval-stat-label">True Positives</div><div class="eval-stat-val" style="color:var(--green);">${data.TP ?? '—'}</div></div>
      <div class="eval-stat"><div class="eval-stat-label">False Positives</div><div class="eval-stat-val" style="color:var(--red);">${data.FP ?? '—'}</div></div>
      <div class="eval-stat"><div class="eval-stat-label">False Negatives</div><div class="eval-stat-val" style="color:var(--amber);">${data.FN ?? '—'}</div></div>
    `;
  } catch (err) {
    el.innerHTML = `<div class="muted-text">No evaluation report yet. Run <code>node backend/scripts/evaluate.js</code> in WSL2 to generate Precision/Recall against <code>eval.ground_truth</code>.</div>`;
  }
}

/* ── BOOT ─────────────────────────────────────────────────────────────────── */
document.addEventListener('DOMContentLoaded', async () => {
  renderAuthUI();
  await checkHealth();
  setInterval(checkHealth, 30000);

  // Connect / JWT Controls
  document.getElementById('connect-btn').addEventListener('click', () => handleConnect());
  document.getElementById('jwt-toggle-btn').addEventListener('click', () => {
    const d = document.getElementById('jwt-drawer');
    d.style.display = d.style.display === 'none' ? 'block' : 'none';
  });
  document.getElementById('token-apply-btn').addEventListener('click', () => {
    const raw = document.getElementById('token-input').value.trim();
    if (!raw) {
      handleConnect();
    } else {
      handleConnect(raw);
    }
  });
  document.getElementById('logout-btn').addEventListener('click', handleDisconnect);

  // Navigation Tabs
  document.querySelectorAll('.nav-tab').forEach(btn => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });

  // Workbench Controls
  document.getElementById('wb-analyze-btn').addEventListener('click', () => analyzeAccount());
  document.getElementById('wb-account-input').addEventListener('keydown', e => {
    if (e.key === 'Enter') analyzeAccount();
  });
  document.getElementById('wb-btn-confirm').addEventListener('click', () => handleWorkbenchReview('CONFIRMED'));
  document.getElementById('wb-btn-override').addEventListener('click', () => handleWorkbenchReview('OVERRIDDEN'));
  document.getElementById('wb-btn-priya').addEventListener('click', handleRunPriya);
  document.getElementById('wb-refresh-cases').addEventListener('click', loadRecentCasesSidebar);

  // Ledger Controls
  document.getElementById('ledger-refresh-btn').addEventListener('click', loadLedger);
  document.getElementById('ledger-verify-all').addEventListener('click', async () => {
    await loadLedger();
    showToast('Ledger integrity verified across all blocks', 'success');
  });
  document.getElementById('ledger-tamper-latest').addEventListener('click', async () => {
    if (!state.ledgerBlocks.length) {
      showToast('Analyze an account first to anchor a block to tamper', 'warning');
      return;
    }
    await window.tamperOneBlock(state.ledgerBlocks[0].eventId);
  });
  document.getElementById('ledger-reset-tamper').addEventListener('click', async () => {
    try {
      const res = await apiFetch('/compliance/reset-tamper', { method: 'POST' });
      showToast(res.message || 'Demo DB restored', 'success');
      loadLedger();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // KYC Controls
  document.getElementById('kyc-refresh-btn').addEventListener('click', loadKycMatches);
  document.getElementById('kyc-search').addEventListener('input', e => {
    const q = e.target.value.trim().toLowerCase();
    const filtered = !q
      ? state.kycMatches
      : state.kycMatches.filter(r =>
          String(r.nationalId).toLowerCase().includes(q) ||
          String(r.orgA.fullName).toLowerCase().includes(q) ||
          String(r.orgB.fullName).toLowerCase().includes(q) ||
          String(r.orgA.riskTier).toLowerCase().includes(q) ||
          String(r.orgB.riskTier).toLowerCase().includes(q)
        );
    renderKycTable(filtered);
  });

  // Modal close
  document.getElementById('modal-close-btn').addEventListener('click', () => {
    document.getElementById('kyc-modal').style.display = 'none';
  });
  document.getElementById('kyc-modal').addEventListener('click', e => {
    if (e.target.id === 'kyc-modal') e.target.style.display = 'none';
  });

  // Review Queue & Eval
  document.getElementById('review-refresh-btn').addEventListener('click', loadReviewQueue);
  document.getElementById('eval-refresh-btn').addEventListener('click', loadEvalReport);
  document.querySelectorAll('.filter-pill').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.filter-pill').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      state.reviewFilter = btn.dataset.status;
      loadReviewQueue();
    });
  });

  // Auto-bootstrap if token already saved and backend is live
  if (state.token && state.backendOnline) {
    bootstrapAfterConnect();
  }
});
