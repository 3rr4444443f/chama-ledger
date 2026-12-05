import { useCallback, useEffect, useState } from 'react';

const API_URL = import.meta.env.VITE_API_URL || `http://${window.location.hostname}:4000`;
const GROUP_ID = 'grp_01';
const QUICK_AMOUNTS_KES = [200, 500, 1000, 2500];
const ENTRY_FILTERS = ['ALL', 'PENDING_VERIFICATION', 'CONFIRMED', 'FLAGGED'];
const RESOLUTION_STATE_OPTIONS = [
  { value: 'CONFIRMED', label: 'Restore to CONFIRMED' },
  { value: 'PENDING_VERIFICATION', label: 'Return to PENDING_VERIFICATION' },
  { value: 'VOIDED', label: 'Mark Entry VOIDED' },
  { value: 'KEEP_CURRENT', label: 'Keep Entry State As-Is' }
];
const RESOLVE_NOTE_CHIPS = [
  'Verified against M-Pesa statement',
  'Confirmed with member & treasurer',
  'Superseded by append-only reversal',
  'Receipt reference verified'
];
const FLAG_REASON_CHIPS = [
  'M-Pesa code mismatch',
  'Duplicate payment suspected',
  'Wrong member assigned',
  'Amount differs from receipt'
];
const REVERSE_REASON_CHIPS = [
  'Duplicate entry posted',
  'Incorrect member selected',
  'Amount entry typo',
  'Payment bounced / reversed'
];

const ACTORS = [
  { id: 'mem_01', label: 'Esther Nduku (Member)' },
  { id: 'mem_treas', label: 'David Kioko (Treasurer)' },
  { id: 'mem_chair', label: 'Grace Mutua (Chair/Secretary)' }
];

function formatKes(minorUnits = 0) {
  const kes = (Number(minorUnits) || 0) / 100;
  return `KES ${kes.toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function parseAuditMetadata(log) {
  if (log?.metadata && typeof log.metadata === 'object' && !Array.isArray(log.metadata)) {
    return log.metadata;
  }
  if (typeof log?.metadata_json === 'string' && log.metadata_json.trim()) {
    try {
      const parsed = JSON.parse(log.metadata_json);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed;
      }
      return { value: parsed };
    } catch {
      return { raw: log.metadata_json };
    }
  }
  return null;
}

function collectReferencedIds(value, validIds, excludeId, found = new Set()) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed && trimmed !== excludeId && validIds.has(trimmed)) {
      found.add(trimmed);
    }
    return found;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectReferencedIds(item, validIds, excludeId, found);
    }
    return found;
  }
  if (value && typeof value === 'object') {
    for (const val of Object.values(value)) {
      collectReferencedIds(val, validIds, excludeId, found);
    }
  }
  return found;
}

function formatMetaValue(key, val) {
  if (val === null || val === undefined || val === '') return 'none';
  if (key === 'amount_minor' && typeof val === 'number' && Number.isFinite(val)) {
    return `${formatKes(val)} (${val})`;
  }
  if (typeof val === 'object') {
    return JSON.stringify(val);
  }
  return String(val);
}

function escapeCsvCell(value) {
  const str = String(value ?? '');
  const safeStr = /^[=+\-@]/.test(str) ? `'${str}` : str;
  if (/[",\r\n]/.test(safeStr)) {
    return `"${safeStr.replace(/"/g, '""')}"`;
  }
  return safeStr;
}

function downloadCsv(filename, headers, rows) {
  const csvContent = [
    headers.map(escapeCsvCell).join(','),
    ...rows.map((r) => r.map(escapeCsvCell).join(','))
  ].join('\r\n');

  const blob = new Blob([`\uFEFF${csvContent}`], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

function stateBadgeClass(state) {
  if (state === 'CONFIRMED') return 'badge badge-confirmed';
  if (state === 'FLAGGED') return 'badge badge-flagged';
  return 'badge badge-pending';
}

export default function App() {
  const [tab, setTab] = useState('ledger');
  const [stateFilter, setStateFilter] = useState('ALL');
  const [memberFilter, setMemberFilter] = useState('ALL');
  const [refQuery, setRefQuery] = useState('');
  const [highlightedEntryId, setHighlightedEntryId] = useState(null);
  const [highlightedDisputeId, setHighlightedDisputeId] = useState(null);
  const [highlightedAuditTargetId, setHighlightedAuditTargetId] = useState(null);
  const [auditActionFilter, setAuditActionFilter] = useState('ALL');
  const [auditActorFilter, setAuditActorFilter] = useState('ALL');
  const [auditQuery, setAuditQuery] = useState('');
  const [actorId, setActorId] = useState('mem_treas');
  const [summary, setSummary] = useState(null);
  const [auditLogs, setAuditLogs] = useState([]);
  const [apiStatus, setApiStatus] = useState('checking');
  const [lastChecked, setLastChecked] = useState('');
  const [statusMsg, setStatusMsg] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const [busy, setBusy] = useState(false);

  // Inline form state on Ledger tab: { entryId, mode: 'flag' | 'reverse', reason }
  const [inlineAction, setInlineAction] = useState(null);

  // Inline form state on Disputes tab: { disputeId, resolutionNote, targetEntryState }
  const [resolveForm, setResolveForm] = useState(null);

  const [form, setForm] = useState({
    member_id: 'mem_01',
    cycle_id: 'cyc_01',
    entry_type: 'CONTRIBUTION',
    amount_kes: '500',
    payment_method: 'MPESA',
    external_ref: '',
    note: ''
  });

  const isOfficial = actorId === 'mem_treas' || actorId === 'mem_chair';

  const checkHealth = useCallback(async () => {
    setApiStatus((prev) => (prev === 'online' ? 'online' : 'checking'));
    try {
      const res = await fetch(`${API_URL}/health`, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setApiStatus(data?.status === 'ok' ? 'online' : 'offline');
    } catch {
      setApiStatus('offline');
    } finally {
      setLastChecked(new Date().toLocaleTimeString('en-KE', { hour: '2-digit', minute: '2-digit', second: '2-digit' }));
    }
  }, []);

  const loadAll = useCallback(async () => {
    setErrorMsg('');
    try {
      const [sumRes, audRes] = await Promise.all([
        fetch(`${API_URL}/api/groups/${GROUP_ID}/summary`, { cache: 'no-store' }),
        fetch(`${API_URL}/api/groups/${GROUP_ID}/audit-logs?limit=50`, { cache: 'no-store' })
      ]);
      if (!sumRes.ok) throw new Error('Failed to load group summary');
      if (!audRes.ok) throw new Error('Failed to load audit logs');
      const [sumData, audData] = await Promise.all([sumRes.json(), audRes.json()]);
      setSummary(sumData);
      setAuditLogs(audData.logs || []);
      setApiStatus('online');
    } catch (err) {
      setApiStatus('offline');
      throw err;
    } finally {
      setLastChecked(new Date().toLocaleTimeString('en-KE', { hour: '2-digit', minute: '2-digit', second: '2-digit' }));
    }
  }, []);

  useEffect(() => {
    loadAll().catch((err) => setErrorMsg(err.message));
    const timer = window.setInterval(() => {
      checkHealth();
    }, 10000);
    return () => window.clearInterval(timer);
  }, [loadAll, checkHealth]);

  useEffect(() => {
    if (!highlightedEntryId || tab !== 'ledger') return;
    const frame = window.requestAnimationFrame(() => {
      const el = document.getElementById(`ledger-entry-${highlightedEntryId}`);
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    });
    const clearTimer = window.setTimeout(() => {
      setHighlightedEntryId(null);
    }, 2500);
    return () => {
      window.cancelAnimationFrame(frame);
      window.clearTimeout(clearTimer);
    };
  }, [highlightedEntryId, tab]);

  useEffect(() => {
    if (!highlightedDisputeId || tab !== 'disputes') return;
    const frame = window.requestAnimationFrame(() => {
      const el = document.getElementById(`dispute-${highlightedDisputeId}`);
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    });
    const clearTimer = window.setTimeout(() => {
      setHighlightedDisputeId(null);
    }, 2500);
    return () => {
      window.cancelAnimationFrame(frame);
      window.clearTimeout(clearTimer);
    };
  }, [highlightedDisputeId, tab]);

  useEffect(() => {
    if (!highlightedAuditTargetId || tab !== 'audit') return;
    const frame = window.requestAnimationFrame(() => {
      const el = document.querySelector(`[data-audit-highlight="true"]`);
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    });
    const clearTimer = window.setTimeout(() => {
      setHighlightedAuditTargetId(null);
    }, 2500);
    return () => {
      window.cancelAnimationFrame(frame);
      window.clearTimeout(clearTimer);
    };
  }, [highlightedAuditTargetId, tab]);

  const openDisputes = summary?.openDisputes || [];
  const allEntries = summary?.entries || [];

  function canOpenEntryAction(entry, mode) {
    if (!entry || (mode !== 'flag' && mode !== 'reverse')) return false;
    if (mode === 'flag') return entry.state !== 'VOIDED';
    return isOfficial && entry.entry_type !== 'REVERSAL';
  }

  function jumpToLedgerEntry(entryId, mode = null) {
    setErrorMsg('');
    setStateFilter('ALL');
    setMemberFilter('ALL');
    setRefQuery('');
    setTab('ledger');
    setHighlightedEntryId(entryId);
    const targetEntry = allEntries.find((e) => e.id === entryId);
    if (canOpenEntryAction(targetEntry, mode)) {
      setInlineAction({ entryId, mode, reason: '' });
    } else {
      setInlineAction(null);
    }
  }

  function jumpToDispute(disputeId) {
    setErrorMsg('');
    setTab('disputes');
    setHighlightedDisputeId(disputeId);
    const targetDispute = openDisputes.find((d) => d.id === disputeId);
    if (isOfficial && targetDispute) {
      setResolveForm({
        disputeId: targetDispute.id,
        resolutionNote: '',
        targetEntryState: targetDispute.ledger_entry_id ? 'CONFIRMED' : 'KEEP_CURRENT'
      });
    }
  }

  function jumpToAuditQuery(queryText) {
    const trimmed = (queryText || '').trim();
    setErrorMsg('');
    setAuditActionFilter('ALL');
    setAuditActorFilter('ALL');
    setAuditQuery(trimmed);
    setHighlightedAuditTargetId(trimmed || null);
    setTab('audit');
  }

  function jumpToAuditForEntry(entryId) {
    if (!entryId) return;
    jumpToAuditQuery(entryId);
  }

  async function runAction(fn, successText) {
    setBusy(true);
    setStatusMsg('');
    setErrorMsg('');
    try {
      const result = await fn();
      await loadAll();
      setStatusMsg(result?.duplicateWarning ? `${successText} (${result.duplicateWarning})` : successText);
    } catch (err) {
      setErrorMsg(err.message || 'Action failed');
    } finally {
      setBusy(false);
    }
  }

  function openInlineForm(entryId, mode) {
    setErrorMsg('');
    setInlineAction((prev) =>
      prev && prev.entryId === entryId && prev.mode === mode
        ? null
        : { entryId, mode, reason: '' }
    );
  }

  function toggleResolveForm(dispute) {
    setErrorMsg('');
    setResolveForm((prev) =>
      prev && prev.disputeId === dispute.id
        ? null
        : {
            disputeId: dispute.id,
            resolutionNote: '',
            targetEntryState: dispute.ledger_entry_id ? 'CONFIRMED' : 'KEEP_CURRENT'
          }
    );
  }

  async function handleSubmitEntry(e) {
    e.preventDefault();
    const amountMinor = Math.round(Number(form.amount_kes) * 100);
    if (!Number.isInteger(amountMinor) || amountMinor === 0) {
      setErrorMsg('Enter a valid non-zero KES amount.');
      return;
    }

    await runAction(async () => {
      const res = await fetch(`${API_URL}/api/groups/${GROUP_ID}/entries`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          cycle_id: form.cycle_id || null,
          member_id: form.member_id,
          entry_type: form.entry_type,
          amount_minor: amountMinor,
          payment_method: form.payment_method,
          external_ref: form.external_ref.trim() || null,
          note: form.note.trim() || null,
          recorded_by_member_id: actorId
        })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not submit entry');
      setForm((prev) => ({ ...prev, external_ref: '', note: '' }));
      setTab('ledger');
      return data;
    }, 'Entry submitted for verification');
  }

  async function handleConfirm(entryId) {
    await runAction(async () => {
      const res = await fetch(`${API_URL}/api/groups/${GROUP_ID}/entries/${entryId}/confirm`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmed_by_member_id: actorId })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Confirm failed');
      return data;
    }, `Entry ${entryId} confirmed`);
  }

  async function handleFlagSubmit(e, entryId) {
    e.preventDefault();
    const trimmed = (inlineAction?.reason || '').trim();
    if (!trimmed) {
      setErrorMsg('Enter a reason before flagging this entry.');
      return;
    }

    await runAction(async () => {
      const res = await fetch(`${API_URL}/api/groups/${GROUP_ID}/entries/${entryId}/flag`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ raised_by_member_id: actorId, reason: trimmed })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Flag failed');
      setInlineAction(null);
      return data;
    }, `Entry ${entryId} flagged for dispute review`);
  }

  async function handleReverseSubmit(e, entryId) {
    e.preventDefault();
    const trimmed = (inlineAction?.reason || '').trim();

    await runAction(async () => {
      const res = await fetch(`${API_URL}/api/groups/${GROUP_ID}/entries/${entryId}/reverse`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ recordedByMemberId: actorId, note: trimmed || null })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Reversal failed');
      setInlineAction(null);
      return data;
    }, `Reversal posted for ${entryId}`);
  }

  async function handleResolveDisputeSubmit(e, dispute) {
    e.preventDefault();
    const trimmedNote = (resolveForm?.resolutionNote || '').trim();
    if (!trimmedNote) {
      setErrorMsg('Enter a resolution note before resolving this dispute.');
      return;
    }

    const payload = {
      resolvedByMemberId: actorId,
      resolutionNote: trimmedNote
    };
    if (
      dispute.ledger_entry_id &&
      resolveForm?.targetEntryState &&
      resolveForm.targetEntryState !== 'KEEP_CURRENT'
    ) {
      payload.nextEntryState = resolveForm.targetEntryState;
    }

    await runAction(async () => {
      const res = await fetch(`${API_URL}/api/groups/${GROUP_ID}/disputes/${dispute.id}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Resolution failed');
      setResolveForm(null);
      return data;
    }, `Dispute ${dispute.id} resolved`);
  }

  function handleResetFilters() {
    setStateFilter('ALL');
    setMemberFilter('ALL');
    setRefQuery('');
  }

  function handleResetAuditFilters() {
    setAuditActionFilter('ALL');
    setAuditActorFilter('ALL');
    setAuditQuery('');
    setHighlightedAuditTargetId(null);
  }

  const memberOptions = summary?.balances || ACTORS.map((a) => ({
    member_id: a.id,
    full_name: a.label.replace(/\s*\([^)]*\)$/, ''),
    role: a.label.includes('Treasurer') ? 'TREASURER' : a.label.includes('Chair') ? 'CHAIR_SECRETARY' : 'MEMBER'
  }));

  const totalConfirmedMinor = memberOptions.reduce(
    (sum, m) => sum + (Number(m.net_contributions_minor) || 0),
    0
  );
  const totalPendingMinor = memberOptions.reduce(
    (sum, m) => sum + (Number(m.pending_minor) || 0),
    0
  );
  const openDisputesCount = openDisputes.length;
  const openDisputeIds = new Set(openDisputes.map((d) => d.id));
  const openDisputeByEntryId = Object.fromEntries(
    openDisputes.filter((d) => d.ledger_entry_id).map((d) => [d.ledger_entry_id, d])
  );

  const memberNameById = Object.fromEntries(memberOptions.map((m) => [m.member_id, m.full_name]));
  const entryById = Object.fromEntries(allEntries.map((e) => [e.id, e]));
  const normalizedRef = refQuery.trim().toLowerCase();

  const entryIds = new Set(allEntries.map((e) => e.id));
  const trimmedInputRef = form.external_ref.trim().toLowerCase();
  const duplicateRefEntries = trimmedInputRef
    ? allEntries.filter(
        (entry) =>
          typeof entry.external_ref === 'string' &&
          entry.external_ref.trim().toLowerCase() === trimmedInputRef
      )
    : [];

  const memberAndRefEntries = allEntries.filter((entry) => {
    const matchesMember = memberFilter === 'ALL' || entry.member_id === memberFilter;
    const matchesRef =
      !normalizedRef ||
      (entry.external_ref && entry.external_ref.toLowerCase().includes(normalizedRef));
    return matchesMember && matchesRef;
  });

  const filteredEntries =
    stateFilter === 'ALL'
      ? memberAndRefEntries
      : memberAndRefEntries.filter((entry) => entry.state === stateFilter);

  const auditActionOptions = Array.from(
    new Set(auditLogs.map((log) => log.action).filter(Boolean))
  ).sort();

  const auditActorOptions = Array.from(
    new Map(
      auditLogs
        .filter((log) => log.actor_member_id)
        .map((log) => [
          log.actor_member_id,
          {
            id: log.actor_member_id,
            label: log.actor_name
              ? `${log.actor_name} (${log.actor_role || 'MEMBER'})`
              : log.actor_member_id
          }
        ])
    ).values()
  );

  const normalizedAuditQuery = auditQuery.trim().toLowerCase();

  const filteredAuditLogs = auditLogs.filter((log) => {
    const matchesAction = auditActionFilter === 'ALL' || log.action === auditActionFilter;
    const matchesActor = auditActorFilter === 'ALL' || log.actor_member_id === auditActorFilter;
    if (!matchesAction || !matchesActor) return false;
    if (!normalizedAuditQuery) return true;

    const meta = parseAuditMetadata(log);
    const metaText = meta
      ? `${JSON.stringify(meta)} ${Object.entries(meta)
          .map(([k, v]) => `${k} ${formatMetaValue(k, v)}`)
          .join(' ')}`
      : log.metadata_json || '';

    const haystack = [
      log.id,
      log.action,
      log.actor_member_id,
      log.actor_name,
      log.actor_role,
      log.target_table,
      log.target_id,
      metaText
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();

    return haystack.includes(normalizedAuditQuery);
  });

  const highlightNeedle = highlightedAuditTargetId?.toLowerCase() || '';
  const linkedDisputeForNeedle = highlightNeedle
    ? openDisputes.find((d) => d.id.toLowerCase() === highlightNeedle)
    : null;
  const resolvedEntryIdForBanner =
    linkedDisputeForNeedle?.ledger_entry_id ||
    (highlightNeedle && entryById[highlightedAuditTargetId] ? highlightedAuditTargetId : null) ||
    (highlightNeedle
      ? Object.keys(entryById).find((eid) => eid.toLowerCase() === highlightNeedle) || null
      : null);
  const bannerLinkedEntry = resolvedEntryIdForBanner ? entryById[resolvedEntryIdForBanner] || null : null;
  const bannerLinkedMemberLabel = bannerLinkedEntry
    ? memberNameById[bannerLinkedEntry.member_id] || bannerLinkedEntry.member_id
    : null;

  const targetIdsToMatch = new Set(
    [
      highlightNeedle,
      linkedDisputeForNeedle?.ledger_entry_id?.toLowerCase()
    ].filter(Boolean)
  );

  function isAuditLogHighlighted(log) {
    if (!highlightNeedle || targetIdsToMatch.size === 0) return false;
    const meta = parseAuditMetadata(log);
    const referencedIdsInLog = collectReferencedIds(
      meta,
      new Set(
        [
          log.target_id,
          ...Object.values(meta && typeof meta === 'object' ? meta : {}).flatMap((v) =>
            typeof v === 'string' ? [v] : Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []
          )
        ].filter(Boolean)
      ),
      null
    );
    return (
      targetIdsToMatch.has(String(log.target_id || '').toLowerCase()) ||
      Array.from(referencedIdsInLog).some((id) => targetIdsToMatch.has(id.toLowerCase())) ||
      (meta && JSON.stringify(meta).toLowerCase().includes(highlightNeedle))
    );
  }

  const highlightedAuditCount = highlightedAuditTargetId
    ? filteredAuditLogs.filter(isAuditLogHighlighted).length
    : 0;

  const hasActiveAuditFilters =
    auditActionFilter !== 'ALL' || auditActorFilter !== 'ALL' || auditQuery.trim().length > 0;

  function getRecentRelatedAuditLogs(dispute, limit = 3) {
    const relatedIds = new Set([dispute.id, dispute.ledger_entry_id].filter(Boolean));
    if (relatedIds.size === 0) return [];
    const matches = [];
    for (const log of auditLogs) {
      const meta = parseAuditMetadata(log);
      const refs = collectReferencedIds(meta, relatedIds, null);
      if ((log.target_id && relatedIds.has(log.target_id)) || refs.size > 0) {
        matches.push(log);
        if (matches.length >= limit) break;
      }
    }
    return matches;
  }

  function handleExportCsv() {
    setErrorMsg('');
    if (filteredEntries.length === 0) {
      setErrorMsg('No ledger entries to export under the current filter.');
      return;
    }

    const headers = [
      'entry_id',
      'recorded_at',
      'member_id',
      'member_name',
      'entry_type',
      'state',
      'amount_kes',
      'amount_minor',
      'payment_method',
      'external_ref',
      'reversals_of_entry_id',
      'note'
    ];

    const rows = filteredEntries.map((item) => [
      item.id,
      item.recorded_at ?? '',
      item.member_id ?? '',
      memberNameById[item.member_id] || item.member_id || '',
      item.entry_type ?? '',
      item.state ?? '',
      ((Number(item.amount_minor) || 0) / 100).toFixed(2),
      item.amount_minor ?? 0,
      item.payment_method ?? '',
      item.external_ref ?? '',
      item.reversals_of_entry_id ?? '',
      item.note ?? ''
    ]);

    const stamp = new Date().toISOString().slice(0, 10);
    downloadCsv(`${GROUP_ID}-ledger-${stateFilter.toLowerCase()}-${stamp}.csv`, headers, rows);
    setStatusMsg(`Exported ${filteredEntries.length} ledger entr${filteredEntries.length === 1 ? 'y' : 'ies'} to CSV`);
  }

  function handleExportAuditCsv() {
    setErrorMsg('');
    if (filteredAuditLogs.length === 0) {
      setErrorMsg('No audit logs to export under the current filter.');
      return;
    }

    const headers = [
      'audit_id',
      'created_at',
      'action',
      'actor_member_id',
      'actor_name',
      'actor_role',
      'target_table',
      'target_id',
      'metadata'
    ];

    const rows = filteredAuditLogs.map((log) => {
      const parsedMeta = parseAuditMetadata(log);
      return [
        log.id ?? '',
        log.created_at ?? '',
        log.action ?? '',
        log.actor_member_id ?? '',
        log.actor_name ?? '',
        log.actor_role ?? '',
        log.target_table ?? '',
        log.target_id ?? '',
        parsedMeta ? JSON.stringify(parsedMeta) : log.metadata_json ?? ''
      ];
    });

    const stamp = new Date().toISOString().slice(0, 10);
    downloadCsv(`${GROUP_ID}-audit-logs-${stamp}.csv`, headers, rows);
    setStatusMsg(`Exported ${filteredAuditLogs.length} audit log${filteredAuditLogs.length === 1 ? '' : 's'} to CSV`);
  }

  const hasActiveFilters =
    stateFilter !== 'ALL' || memberFilter !== 'ALL' || refQuery.trim().length > 0;

  const badgeLabel =
    apiStatus === 'online' ? 'API Online' : apiStatus === 'offline' ? 'API Offline' : 'Checking API';
  const badgeClass =
    apiStatus === 'online'
      ? 'status-pill status-online'
      : apiStatus === 'offline'
        ? 'status-pill status-offline'
        : 'status-pill status-checking';

  return (
    <main className="app-shell">
      <header className="header">
        <div>
          <h1>{summary?.group?.name || 'Chama Ledger'}</h1>
          <div className="sub">
            {summary?.group?.location_label || 'Sultan Hamud, Makueni'} • Immutable Member Ledger
          </div>
        </div>
        <div style={{ textAlign: 'right' }}>
          <button
            type="button"
            className={badgeClass}
            onClick={() => checkHealth()}
            title={`Endpoint: ${API_URL}/health`}
          >
            <span className="status-dot" />
            <span>{badgeLabel}</span>
          </button>
          {lastChecked && <div className="sub" style={{ fontSize: '0.72rem', marginTop: 3 }}>{lastChecked}</div>}
        </div>
      </header>

      <section className="role-bar">
        <label style={{ flex: 1 }}>
          Viewing as
          <select value={actorId} onChange={(e) => setActorId(e.target.value)}>
            {ACTORS.map((a) => (
              <option key={a.id} value={a.id}>{a.label}</option>
            ))}
          </select>
        </label>
        <button className="btn btn-secondary" onClick={() => loadAll().catch((err) => setErrorMsg(err.message))} disabled={busy}>
          Refresh
        </button>
      </section>

      {errorMsg && <div className="msg msg-error">{errorMsg}</div>}
      {statusMsg && <div className="msg">{statusMsg}</div>}

      <nav className="tabs">
        <button className={`tab-btn ${tab === 'ledger' ? 'active' : ''}`} onClick={() => setTab('ledger')}>
          Ledger
        </button>
        <button className={`tab-btn ${tab === 'submit' ? 'active' : ''}`} onClick={() => setTab('submit')}>
          + Entry
        </button>
        <button className={`tab-btn ${tab === 'disputes' ? 'active' : ''}`} onClick={() => setTab('disputes')}>
          Disputes ({openDisputesCount})
        </button>
        <button className={`tab-btn ${tab === 'audit' ? 'active' : ''}`} onClick={() => setTab('audit')}>
          Audit
        </button>
      </nav>

      {tab === 'ledger' && (
        <>
          <section className="card" aria-label="Group Totals">
            <h2>Group Totals</h2>
            <div className="totals-grid">
              <div className="total-box">
                <div className="total-label">Confirmed</div>
                <div className="total-value total-value-confirmed">{formatKes(totalConfirmedMinor)}</div>
              </div>
              <div className="total-box">
                <div className="total-label">Pending</div>
                <div className="total-value total-value-pending">{formatKes(totalPendingMinor)}</div>
              </div>
              <div className="total-box">
                <div className="total-label">Open Disputes</div>
                <div className="total-value total-value-disputes">{openDisputesCount}</div>
              </div>
            </div>
          </section>

          <section className="card">
            <h2>Member Balances (Confirmed)</h2>
            {(summary?.balances || []).map((b) => (
              <div className="list-item" key={b.member_id}>
                <div className="row-between">
                  <div>
                    <strong>{b.full_name}</strong>
                    <div className="sub">{b.role}</div>
                  </div>
                  <div style={{ textAlign: 'right' }}>
                    <strong>{formatKes(b.net_contributions_minor)}</strong>
                    <div className="sub">Pending: {formatKes(b.pending_minor)}</div>
                  </div>
                </div>
              </div>
            ))}
          </section>

          <section className="card">
            <div className="row-between" style={{ marginBottom: 8 }}>
              <h2 style={{ margin: 0 }}>Ledger Entries</h2>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                <span className="sub">{filteredEntries.length} shown</span>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={handleExportCsv}
                  disabled={busy || filteredEntries.length === 0}
                >
                  Export CSV
                </button>
                {hasActiveFilters && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={handleResetFilters}
                  >
                    Reset Filters
                  </button>
                )}
              </div>
            </div>

            <div className="filter-controls">
              <div className="filter-row" role="group" aria-label="Filter entries by state">
                {ENTRY_FILTERS.map((filterName) => {
                  const count =
                    filterName === 'ALL'
                      ? memberAndRefEntries.length
                      : memberAndRefEntries.filter((e) => e.state === filterName).length;
                  const shortLabel =
                    filterName === 'PENDING_VERIFICATION' ? 'PENDING' : filterName;
                  return (
                    <button
                      key={filterName}
                      type="button"
                      className={`filter-btn ${stateFilter === filterName ? 'active' : ''}`}
                      onClick={() => setStateFilter(filterName)}
                    >
                      {shortLabel} ({count})
                    </button>
                  );
                })}
              </div>

              <div className="filter-grid">
                <label style={{ fontSize: '0.78rem' }}>
                  Member
                  <select
                    className="member-filter-select"
                    aria-label="Filter entries by member"
                    value={memberFilter}
                    onChange={(e) => setMemberFilter(e.target.value)}
                  >
                    <option value="ALL">All Members ({allEntries.length})</option>
                    {memberOptions.map((m) => {
                      const count = allEntries.filter((e) => e.member_id === m.member_id).length;
                      return (
                        <option key={m.member_id} value={m.member_id}>
                          {m.full_name} ({count})
                        </option>
                      );
                    })}
                  </select>
                </label>

                <label style={{ fontSize: '0.78rem' }}>
                  M-Pesa / Receipt Ref
                  <input
                    type="search"
                    className="ref-search-input"
                    aria-label="Search entries by M-Pesa or receipt reference"
                    placeholder="e.g. SL38K9P2QX"
                    value={refQuery}
                    onChange={(e) => setRefQuery(e.target.value)}
                  />
                </label>
              </div>
            </div>

            {filteredEntries.length === 0 && (
              <p className="sub">
                No entries match
                {stateFilter !== 'ALL' ? ` state ${stateFilter}` : ''}
                {memberFilter !== 'ALL' ? ` for ${memberNameById[memberFilter] || memberFilter}` : ''}
                {refQuery.trim() ? ` with ref "${refQuery.trim()}"` : ''}.
              </p>
            )}

            {filteredEntries.map((item) => {
              const isFlagOpen = inlineAction?.entryId === item.id && inlineAction?.mode === 'flag';
              const isReverseOpen = inlineAction?.entryId === item.id && inlineAction?.mode === 'reverse';
              const isHighlighted = highlightedEntryId === item.id;
              const matchingDispute = openDisputeByEntryId[item.id] || null;
              const flaggedDispute = item.state === 'FLAGGED' ? matchingDispute : null;
              const memberLabel = memberNameById[item.member_id] || item.member_id;

              return (
                <div
                  id={`ledger-entry-${item.id}`}
                  className={`list-item ${isHighlighted ? 'list-item-highlight' : ''}`}
                  key={item.id}
                >
                  <div className="row-between">
                    <div>
                      <strong>{formatKes(item.amount_minor)}</strong> • <span>{item.entry_type}</span>
                      <div className="sub">
                        Member: {memberLabel} • {item.payment_method || 'N/A'}
                        {item.external_ref ? ` • Ref: ${item.external_ref}` : ''}
                      </div>
                      {item.reversals_of_entry_id && (
                        <div className="sub">Reverses: {item.reversals_of_entry_id}</div>
                      )}
                      {item.note && <div className="sub">{item.note}</div>}
                    </div>
                    <span className={stateBadgeClass(item.state)}>{item.state}</span>
                  </div>

                  <div className="btn-row">
                    {isOfficial && item.state === 'PENDING_VERIFICATION' && (
                      <button className="btn btn-primary" disabled={busy} onClick={() => handleConfirm(item.id)}>
                        Confirm
                      </button>
                    )}
                    {flaggedDispute && (
                      <button
                        type="button"
                        className="btn btn-secondary"
                        disabled={busy}
                        onClick={() => jumpToDispute(flaggedDispute.id)}
                      >
                        View Dispute ({flaggedDispute.id})
                      </button>
                    )}
                    {item.state !== 'VOIDED' && (
                      <button
                        type="button"
                        className="btn btn-secondary"
                        disabled={busy}
                        onClick={() => openInlineForm(item.id, 'flag')}
                      >
                        {isFlagOpen ? 'Close Flag Form' : 'Flag Dispute'}
                      </button>
                    )}
                    {isOfficial && item.entry_type !== 'REVERSAL' && (
                      <button
                        type="button"
                        className="btn btn-danger"
                        disabled={busy}
                        onClick={() => openInlineForm(item.id, 'reverse')}
                      >
                        {isReverseOpen ? 'Close Reversal Form' : 'Reverse'}
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-secondary"
                      disabled={busy}
                      onClick={() => jumpToAuditForEntry(item.id)}
                    >
                      Audit ({item.id})
                    </button>
                  </div>

                  {isFlagOpen && (
                    <form
                      className="inline-action-panel form-grid"
                      onSubmit={(e) => handleFlagSubmit(e, item.id)}
                    >
                      <div className="inline-action-title">
                        Flag Entry {item.id} for Dispute ({item.state} •{' '}
                        {memberLabel} • {formatKes(item.amount_minor)})
                      </div>
                      <div className="sub" style={{ marginTop: -4 }}>
                        {matchingDispute
                          ? `Open dispute ${matchingDispute.id} (raised by ${matchingDispute.raised_by_member_id}): "${matchingDispute.reason}"`
                          : `No open dispute yet for ${item.id}${item.external_ref ? ` • Ref: ${item.external_ref}` : ''}${item.note ? ` • Note: ${item.note}` : ''}`}
                      </div>
                      <div className="filter-row">
                        {FLAG_REASON_CHIPS.map((preset) => (
                          <button
                            key={preset}
                            type="button"
                            className={`filter-btn ${inlineAction.reason === preset ? 'active' : ''}`}
                            onClick={() => setInlineAction((prev) => ({ ...prev, reason: preset }))}
                          >
                            {preset}
                          </button>
                        ))}
                      </div>
                      <label style={{ fontSize: '0.78rem' }}>
                        Dispute Reason (required)
                        <input
                          type="text"
                          required
                          placeholder="Describe why this entry is disputed"
                          value={inlineAction.reason}
                          onChange={(e) => setInlineAction((prev) => ({ ...prev, reason: e.target.value }))}
                        />
                      </label>
                      <div className="btn-row" style={{ marginTop: 0 }}>
                        <button type="submit" className="btn btn-primary btn-sm" disabled={busy}>
                          Open Dispute
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={busy}
                          onClick={() => setInlineAction(null)}
                        >
                          Cancel
                        </button>
                      </div>
                    </form>
                  )}

                  {isReverseOpen && (
                    <form
                      className="inline-action-panel inline-action-panel-danger form-grid"
                      onSubmit={(e) => handleReverseSubmit(e, item.id)}
                    >
                      <div className="inline-action-title">
                        Reverse Entry {item.id} ({formatKes(-item.amount_minor)} • {item.entry_type} •{' '}
                        {item.state} • {memberLabel})
                      </div>
                      <div className="sub" style={{ marginTop: -4 }}>
                        Original: {formatKes(item.amount_minor)} • {item.payment_method || 'N/A'}
                        {item.external_ref ? ` • Ref: ${item.external_ref}` : ''}
                        {matchingDispute
                          ? ` • Open dispute ${matchingDispute.id} (${matchingDispute.status}, raised by ${matchingDispute.raised_by_member_id}): "${matchingDispute.reason}"`
                          : ' • No open dispute linked'}
                      </div>
                      <div className="filter-row">
                        {REVERSE_REASON_CHIPS.map((preset) => (
                          <button
                            key={preset}
                            type="button"
                            className={`filter-btn ${inlineAction.reason === preset ? 'active' : ''}`}
                            onClick={() => setInlineAction((prev) => ({ ...prev, reason: preset }))}
                          >
                            {preset}
                          </button>
                        ))}
                      </div>
                      <label style={{ fontSize: '0.78rem' }}>
                        Reversal Note (optional)
                        <input
                          type="text"
                          placeholder="e.g. Duplicate M-Pesa receipt SL38K9P2QX"
                          value={inlineAction.reason}
                          onChange={(e) => setInlineAction((prev) => ({ ...prev, reason: e.target.value }))}
                        />
                      </label>
                      <div className="btn-row" style={{ marginTop: 0 }}>
                        <button type="submit" className="btn btn-danger btn-sm" disabled={busy}>
                          Post Reversal
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={busy}
                          onClick={() => setInlineAction(null)}
                        >
                          Cancel
                        </button>
                      </div>
                    </form>
                  )}
                </div>
              );
            })}
          </section>
        </>
      )}

      {tab === 'submit' && (
        <section className="card">
          <h2>Record Ledger Entry</h2>
          <form className="form-grid" onSubmit={handleSubmitEntry}>
            <label>
              Member
              <select value={form.member_id} onChange={(e) => setForm({ ...form, member_id: e.target.value })}>
                <option value="mem_01">Esther Nduku (mem_01)</option>
                <option value="mem_treas">David Kioko (mem_treas)</option>
                <option value="mem_chair">Grace Mutua (mem_chair)</option>
              </select>
            </label>

            <label>
              Entry Type
              <select value={form.entry_type} onChange={(e) => setForm({ ...form, entry_type: e.target.value })}>
                <option value="CONTRIBUTION">CONTRIBUTION</option>
                <option value="LOAN_REPAYMENT">LOAN_REPAYMENT</option>
                <option value="PENALTY">PENALTY</option>
                <option value="LOAN_DISBURSEMENT">LOAN_DISBURSEMENT</option>
                <option value="PAYOUT_DISBURSEMENT">PAYOUT_DISBURSEMENT</option>
                <option value="FEE_OR_EXPENSE">FEE_OR_EXPENSE</option>
              </select>
            </label>

            <label>
              Amount (KES)
              <input
                type="number"
                step="1"
                required
                value={form.amount_kes}
                onChange={(e) => setForm({ ...form, amount_kes: e.target.value })}
              />
            </label>

            <div className="quick-amounts" role="group" aria-label="Quick KES amounts">
              {QUICK_AMOUNTS_KES.map((preset) => {
                const isSelected = Number(form.amount_kes) === preset;
                return (
                  <button
                    key={preset}
                    type="button"
                    className={`chip-btn ${isSelected ? 'active' : ''}`}
                    onClick={() => setForm({ ...form, amount_kes: String(preset) })}
                  >
                    KES {preset.toLocaleString('en-KE')}
                  </button>
                );
              })}
            </div>

            <label>
              Payment Method
              <select value={form.payment_method} onChange={(e) => setForm({ ...form, payment_method: e.target.value })}>
                <option value="MPESA">MPESA</option>
                <option value="CASH">CASH</option>
                <option value="BANK">BANK</option>
                <option value="ADJUSTMENT">ADJUSTMENT</option>
              </select>
            </label>

            <label>
              M-Pesa / Receipt Ref (optional)
              <input
                type="text"
                placeholder="e.g. SL38K9P2QX"
                value={form.external_ref}
                onChange={(e) => setForm({ ...form, external_ref: e.target.value })}
              />
            </label>

            {duplicateRefEntries.length > 0 && (
              <div className="warn-box" role="alert" aria-label="Duplicate reference warning">
                <div>
                  <strong>Duplicate reference warning:</strong> {duplicateRefEntries.length} existing entr
                  {duplicateRefEntries.length === 1 ? 'y uses' : 'ies use'} reference{' '}
                  <strong>{form.external_ref.trim()}</strong>:{' '}
                  {duplicateRefEntries
                    .map(
                      (match) =>
                        `${match.id} (${memberNameById[match.member_id] || match.member_id}, ${formatKes(match.amount_minor)}, ${match.state})`
                    )
                    .join('; ')}.
                </div>
                <div className="warn-actions">
                  {duplicateRefEntries.map((match) => (
                    <button
                      key={match.id}
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => jumpToLedgerEntry(match.id)}
                    >
                      View {match.id}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <label>
              Note (optional)
              <textarea
                rows="2"
                placeholder="Sultan Hamud cycle contribution"
                value={form.note}
                onChange={(e) => setForm({ ...form, note: e.target.value })}
              />
            </label>

            <button className="btn btn-primary" type="submit" disabled={busy}>
              Submit Entry
            </button>
          </form>
        </section>
      )}

      {tab === 'disputes' && (
        <section className="card">
          <h2>Open Disputes</h2>
          {openDisputes.length === 0 && (
            <p className="sub">No open disputes right now.</p>
          )}
          {openDisputes.map((d) => {
            const isResolveOpen = resolveForm?.disputeId === d.id;
            const isHighlighted = highlightedDisputeId === d.id;
            const linkedEntry = d.ledger_entry_id ? entryById[d.ledger_entry_id] || null : null;
            const linkedMemberLabel = linkedEntry
              ? memberNameById[linkedEntry.member_id] || linkedEntry.member_id
              : null;
            const autoEntryMode =
              linkedEntry && linkedEntry.state !== 'VOIDED' ? 'flag' : null;
            const recentRelatedLogs = isOfficial && isResolveOpen ? getRecentRelatedAuditLogs(d, 3) : [];

            return (
              <div
                id={`dispute-${d.id}`}
                className={`list-item ${isHighlighted ? 'list-item-highlight' : ''}`}
                key={d.id}
              >
                <div className="row-between">
                  <strong>{d.id}</strong>
                  <span className="badge badge-flagged">{d.status}</span>
                </div>
                <div className="sub">Entry: {d.ledger_entry_id || 'None'} • Raised by: {d.raised_by_member_id}</div>
                <p style={{ margin: '6px 0' }}>{d.reason}</p>
                {(d.ledger_entry_id || isOfficial) && (
                  <div className="btn-row">
                    {d.ledger_entry_id && (
                      <button
                        type="button"
                        className="btn btn-secondary"
                        disabled={busy}
                        onClick={() => jumpToLedgerEntry(d.ledger_entry_id, autoEntryMode)}
                      >
                        View Entry ({d.ledger_entry_id})
                      </button>
                    )}
                    {isOfficial && (
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={busy}
                        onClick={() => toggleResolveForm(d)}
                      >
                        {isResolveOpen ? 'Close Resolution Form' : 'Resolve Dispute'}
                      </button>
                    )}
                  </div>
                )}

                {isOfficial && isResolveOpen && (
                  <form
                    className="inline-action-panel form-grid"
                    onSubmit={(e) => handleResolveDisputeSubmit(e, d)}
                  >
                    <div className="row-between" style={{ gap: 8, flexWrap: 'wrap' }}>
                      <div className="inline-action-title">
                        Resolve Dispute {d.id} ({d.status} • Raised by {d.raised_by_member_id})
                      </div>
                      <div className="btn-row" style={{ marginTop: 0 }}>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={busy}
                          onClick={() => jumpToAuditQuery(d.id)}
                        >
                          Audit ({d.id})
                        </button>
                        {d.ledger_entry_id && (
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            disabled={busy}
                            onClick={() => jumpToAuditQuery(d.ledger_entry_id)}
                          >
                            Audit ({d.ledger_entry_id})
                          </button>
                        )}
                      </div>
                    </div>
                    <div className="sub" style={{ marginTop: -4 }}>
                      Dispute reason: &ldquo;{d.reason}&rdquo;
                      {d.ledger_entry_id
                        ? linkedEntry
                          ? ` • Linked Entry ${linkedEntry.id}: ${formatKes(linkedEntry.amount_minor)} (${linkedEntry.entry_type}, ${linkedEntry.state}, ${linkedMemberLabel}${linkedEntry.payment_method ? `, ${linkedEntry.payment_method}` : ''}${linkedEntry.external_ref ? `, Ref: ${linkedEntry.external_ref}` : ''})`
                          : ` • Linked Entry: ${d.ledger_entry_id}`
                        : ' • No linked ledger entry'}
                    </div>
                    {recentRelatedLogs.length > 0 && (
                      <div className="sub" style={{ marginTop: -2 }}>
                        Recent audit:{' '}
                        {recentRelatedLogs
                          .map(
                            (l) =>
                              `${l.action} by ${l.actor_name || l.actor_member_id} (${l.target_table}/${l.target_id}${l.created_at ? ` @ ${l.created_at}` : ''})`
                          )
                          .join(' • ')}
                      </div>
                    )}
                    <div className="filter-row">
                      {RESOLVE_NOTE_CHIPS.map((preset) => (
                        <button
                          key={preset}
                          type="button"
                          className={`filter-btn ${resolveForm.resolutionNote === preset ? 'active' : ''}`}
                          onClick={() =>
                            setResolveForm((prev) => ({ ...prev, resolutionNote: preset }))
                          }
                        >
                          {preset}
                        </button>
                      ))}
                    </div>

                    {d.ledger_entry_id && (
                      <label style={{ fontSize: '0.78rem' }}>
                        Target Entry State ({d.ledger_entry_id})
                        <select
                          className="member-filter-select"
                          aria-label={`Target entry state for dispute ${d.id}`}
                          value={resolveForm.targetEntryState}
                          onChange={(e) =>
                            setResolveForm((prev) => ({ ...prev, targetEntryState: e.target.value }))
                          }
                        >
                          {RESOLUTION_STATE_OPTIONS.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}

                    <label style={{ fontSize: '0.78rem' }}>
                      Resolution Note (required)
                      <input
                        type="text"
                        required
                        placeholder="Record how this dispute was verified or settled"
                        value={resolveForm.resolutionNote}
                        onChange={(e) =>
                          setResolveForm((prev) => ({ ...prev, resolutionNote: e.target.value }))
                        }
                      />
                    </label>

                    <div className="btn-row" style={{ marginTop: 0 }}>
                      <button type="submit" className="btn btn-primary btn-sm" disabled={busy}>
                        Confirm Resolution
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={busy}
                        onClick={() => setResolveForm(null)}
                      >
                        Cancel
                      </button>
                    </div>
                  </form>
                )}
              </div>
            );
          })}
        </section>
      )}

      {tab === 'audit' && (
        <section className="card">
          <div className="row-between" style={{ marginBottom: 8 }}>
            <h2 style={{ margin: 0 }}>Audit Trail</h2>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
              <span className="sub">{filteredAuditLogs.length} shown</span>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={handleExportAuditCsv}
                disabled={busy || filteredAuditLogs.length === 0}
              >
                Export CSV
              </button>
              {hasActiveAuditFilters && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={handleResetAuditFilters}
                >
                  Reset Filters
                </button>
              )}
            </div>
          </div>

          {highlightedAuditTargetId && (
            <div
              className="msg"
              role="status"
              aria-label="Highlighted audit trail summary"
              style={{ marginBottom: 10 }}
            >
              <div className="row-between" style={{ gap: 8, flexWrap: 'wrap' }}>
                <div>
                  <div>
                    <strong>Highlighted matches:</strong> {highlightedAuditCount} audit entr
                    {highlightedAuditCount === 1 ? 'y' : 'ies'} matching{' '}
                    <strong>{highlightedAuditTargetId}</strong>.
                  </div>
                  {resolvedEntryIdForBanner && (
                    <div className="sub" style={{ marginTop: 2 }}>
                      {bannerLinkedEntry
                        ? `Linked Entry ${bannerLinkedEntry.id}: ${formatKes(bannerLinkedEntry.amount_minor)} • ${bannerLinkedEntry.entry_type} • ${bannerLinkedEntry.state} • Member: ${bannerLinkedMemberLabel} • ${bannerLinkedEntry.payment_method || 'N/A'}${bannerLinkedEntry.external_ref ? ` • Ref: ${bannerLinkedEntry.external_ref}` : ''}`
                        : `Linked Entry: ${resolvedEntryIdForBanner}`}
                    </div>
                  )}
                </div>
                <div className="btn-row" style={{ marginTop: 0 }}>
                  {resolvedEntryIdForBanner && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={busy}
                      onClick={() => jumpToLedgerEntry(resolvedEntryIdForBanner)}
                    >
                      View Entry ({resolvedEntryIdForBanner})
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => setHighlightedAuditTargetId(null)}
                  >
                    Clear Highlight
                  </button>
                </div>
              </div>
            </div>
          )}

          <div className="filter-controls">
            <div className="filter-grid">
              <label style={{ fontSize: '0.78rem' }}>
                Action Type
                <select
                  className="member-filter-select"
                  aria-label="Filter audit logs by action type"
                  value={auditActionFilter}
                  onChange={(e) => setAuditActionFilter(e.target.value)}
                >
                  <option value="ALL">All Actions ({auditLogs.length})</option>
                  {auditActionOptions.map((act) => {
                    const count = auditLogs.filter((l) => l.action === act).length;
                    return (
                      <option key={act} value={act}>
                        {act} ({count})
                      </option>
                    );
                  })}
                </select>
              </label>

              <label style={{ fontSize: '0.78rem' }}>
                Actor
                <select
                  className="member-filter-select"
                  aria-label="Filter audit logs by member actor"
                  value={auditActorFilter}
                  onChange={(e) => setAuditActorFilter(e.target.value)}
                >
                  <option value="ALL">All Actors ({auditLogs.length})</option>
                  {auditActorOptions.map((actor) => {
                    const count = auditLogs.filter((l) => l.actor_member_id === actor.id).length;
                    return (
                      <option key={actor.id} value={actor.id}>
                        {actor.label} ({count})
                      </option>
                    );
                  })}
                </select>
              </label>
            </div>

            <label style={{ fontSize: '0.78rem' }}>
              Search Target ID, Action, or Metadata
              <input
                type="search"
                className="ref-search-input"
                aria-label="Search audit logs by target ID, action, or metadata"
                placeholder="e.g. led_ or dsp_, MPESA, reason..."
                value={auditQuery}
                onChange={(e) => setAuditQuery(e.target.value)}
              />
            </label>
          </div>

          {filteredAuditLogs.length === 0 && (
            <p className="sub">No audit logs match the selected filters.</p>
          )}

          {filteredAuditLogs.map((log) => {
            const meta = parseAuditMetadata(log);
            const metaEntries = meta ? Object.entries(meta) : [];
            const hasMatchingEntry = Boolean(log.target_id && entryIds.has(log.target_id));
            const hasMatchingOpenDispute = Boolean(log.target_id && openDisputeIds.has(log.target_id));
            const metadataEntryIds = Array.from(
              collectReferencedIds(meta, entryIds, hasMatchingEntry ? log.target_id : null)
            );
            const metadataDisputeIds = Array.from(
              collectReferencedIds(meta, openDisputeIds, hasMatchingOpenDispute ? log.target_id : null)
            );
            const referencedEntryIds = [
              ...(hasMatchingEntry ? [log.target_id] : []),
              ...metadataEntryIds
            ];
            const relatedOpenDisputeIds = Array.from(
              new Set([
                ...(hasMatchingOpenDispute ? [log.target_id] : []),
                ...metadataDisputeIds,
                ...referencedEntryIds
                  .map((eid) => openDisputeByEntryId[eid]?.id)
                  .filter(Boolean)
              ])
            );
            const isAuditHighlighted = isAuditLogHighlighted(log);

            const actionUpper = String(log.action || '').toUpperCase();
            const impliedEntryMode = actionUpper.includes('REVERSE')
              ? 'reverse'
              : actionUpper.includes('FLAG') || actionUpper.includes('DISPUTE')
                ? 'flag'
                : null;

            return (
              <div
                className={`list-item ${isAuditHighlighted ? 'list-item-highlight' : ''}`}
                data-audit-highlight={isAuditHighlighted ? 'true' : 'false'}
                key={log.id}
              >
                <div className="row-between">
                  <strong>{log.action}</strong>
                  <span className="sub">{log.created_at}</span>
                </div>
                <div className="sub">
                  Actor: {log.actor_name || log.actor_member_id} ({log.actor_role || 'MEMBER'}) • Target: {log.target_table}/{log.target_id}
                </div>
                {metaEntries.length > 0 && (
                  <div className="meta-box" aria-label="Audit metadata details">
                    {metaEntries.map(([k, v]) => (
                      <span className="meta-kv" key={k}>
                        <span className="meta-key">{k}:</span>
                        <span>{formatMetaValue(k, v)}</span>
                      </span>
                    ))}
                  </div>
                )}
                {(hasMatchingEntry ||
                  metadataEntryIds.length > 0 ||
                  relatedOpenDisputeIds.length > 0) && (
                  <div className="btn-row">
                    {hasMatchingEntry && (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={busy}
                        onClick={() => jumpToLedgerEntry(log.target_id, impliedEntryMode)}
                      >
                        View Entry ({log.target_id})
                      </button>
                    )}
                    {metadataEntryIds.map((entryId) => (
                      <button
                        key={entryId}
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={busy}
                        onClick={() => jumpToLedgerEntry(entryId, impliedEntryMode)}
                      >
                        View Entry ({entryId})
                      </button>
                    ))}
                    {relatedOpenDisputeIds.map((disputeId) => (
                      <button
                        key={disputeId}
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={busy}
                        onClick={() => jumpToDispute(disputeId)}
                      >
                        View Dispute ({disputeId})
                      </button>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </section>
      )}
    </main>
  );
}

