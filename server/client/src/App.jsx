import { useEffect, useState } from 'react';

const API_URL = import.meta.env.VITE_API_URL || 'http://127.0.0.1:4000';
const GROUP_ID = 'grp_01';

const ACTORS = [
  { id: 'mem_01', label: 'Esther Nduku (Member)' },
  { id: 'mem_treas', label: 'David Kioko (Treasurer)' },
  { id: 'mem_chair', label: 'Grace Mutua (Chair/Secretary)' }
];

function formatKes(minorUnits = 0) {
  const kes = (Number(minorUnits) || 0) / 100;
  return `KES ${kes.toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function stateBadgeClass(state) {
  if (state === 'CONFIRMED') return 'badge badge-confirmed';
  if (state === 'FLAGGED') return 'badge badge-flagged';
  return 'badge badge-pending';
}

export default function App() {
  const [tab, setTab] = useState('ledger');
  const [actorId, setActorId] = useState('mem_treas');
  const [summary, setSummary] = useState(null);
  const [auditLogs, setAuditLogs] = useState([]);
  const [statusMsg, setStatusMsg] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const [busy, setBusy] = useState(false);

  const [form, setForm] = useState({
    member_id: 'mem_01',
    cycle_id: 'cyc_01',
    entry_type: 'CONTRIBUTION',
    amount_kes: '1000',
    payment_method: 'MPESA',
    external_ref: '',
    note: ''
  });

  const isOfficial = actorId === 'mem_treas' || actorId === 'mem_chair';

  async function loadAll() {
    setErrorMsg('');
    const [sumRes, audRes] = await Promise.all([
      fetch(`${API_URL}/groups/${GROUP_ID}/summary`),
      fetch(`${API_URL}/groups/${GROUP_ID}/audit-logs?limit=50`)
    ]);
    if (!sumRes.ok) throw new Error('Failed to load group summary');
    if (!audRes.ok) throw new Error('Failed to load audit logs');
    const sumData = await sumRes.json();
    const audData = await audRes.json();
    setSummary(sumData);
    setAuditLogs(audData.logs || []);
  }

  useEffect(() => {
    loadAll().catch((err) => setErrorMsg(err.message));
  }, []);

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

  async function handleSubmitEntry(e) {
    e.preventDefault();
    const amountMinor = Math.round(Number(form.amount_kes) * 100);
    if (!Number.isInteger(amountMinor) || amountMinor === 0) {
      setErrorMsg('Enter a valid non-zero KES amount.');
      return;
    }

    await runAction(async () => {
      const res = await fetch(`${API_URL}/groups/${GROUP_ID}/entries`, {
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
      const res = await fetch(`${API_URL}/groups/${GROUP_ID}/entries/${entryId}/confirm`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmed_by_member_id: actorId })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Confirm failed');
      return data;
    }, `Entry ${entryId} confirmed`);
  }

  async function handleFlag(entryId) {
    const reason = window.prompt('Reason for flagging this entry:');
    if (!reason || !reason.trim()) return;
    await runAction(async () => {
      const res = await fetch(`${API_URL}/groups/${GROUP_ID}/entries/${entryId}/flag`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ raised_by_member_id: actorId, reason: reason.trim() })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Flag failed');
      return data;
    }, `Entry ${entryId} flagged for dispute review`);
  }

  async function handleReverse(entryId) {
    const reason = window.prompt('Reason for posting an append-only reversal:');
    if (reason === null) return;
    await runAction(async () => {
      const res = await fetch(`${API_URL}/groups/${GROUP_ID}/entries/${entryId}/reverse`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reversed_by_member_id: actorId, reason: reason.trim() || null })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Reversal failed');
      return data;
    }, `Reversal posted for ${entryId}`);
  }

  async function handleResolveDispute(disputeId) {
    const resolutionNote = window.prompt('Resolution note:');
    if (!resolutionNote || !resolutionNote.trim()) return;
    await runAction(async () => {
      const res = await fetch(`${API_URL}/groups/${GROUP_ID}/disputes/${disputeId}/resolve`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          resolved_by_member_id: actorId,
          resolution_note: resolutionNote.trim()
        })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Resolution failed');
      return data;
    }, `Dispute ${disputeId} resolved`);
  }

  return (
    <main className="app-shell">
      <header className="header">
        <h1>{summary?.group?.name || 'Chama Ledger'}</h1>
        <div className="sub">{summary?.group?.location_label || 'Makueni'} • Immutable Member Ledger</div>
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
        <button className="btn btn-secondary" onClick={() => loadAll()} disabled={busy}>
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
          Disputes ({summary?.openDisputes?.length || 0})
        </button>
        <button className={`tab-btn ${tab === 'audit' ? 'active' : ''}`} onClick={() => setTab('audit')}>
          Audit
        </button>
      </nav>

      {tab === 'ledger' && (
        <>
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
            <h2>Recent Ledger Entries</h2>
            {(summary?.entries || []).map((item) => (
              <div className="list-item" key={item.id}>
                <div className="row-between">
                  <div>
                    <strong>{formatKes(item.amount_minor)}</strong> • <span>{item.entry_type}</span>
                    <div className="sub">
                      Member: {item.member_id} • {item.payment_method || 'N/A'}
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
                  {item.state !== 'VOIDED' && (
                    <button className="btn btn-secondary" disabled={busy} onClick={() => handleFlag(item.id)}>
                      Flag Dispute
                    </button>
                  )}
                  {isOfficial && item.entry_type !== 'REVERSAL' && (
                    <button className="btn btn-danger" disabled={busy} onClick={() => handleReverse(item.id)}>
                      Reverse
                    </button>
                  )}
                </div>
              </div>
            ))}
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

            <label>
              Note (optional)
              <textarea
                rows="2"
                placeholder="Cycle 1 weekly contribution"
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
          {(summary?.openDisputes || []).length === 0 && (
            <p className="sub">No open disputes right now.</p>
          )}
          {(summary?.openDisputes || []).map((d) => (
            <div className="list-item" key={d.id}>
              <div className="row-between">
                <strong>{d.id}</strong>
                <span className="badge badge-flagged">{d.status}</span>
              </div>
              <div className="sub">Entry: {d.ledger_entry_id || 'None'} • Raised by: {d.raised_by_member_id}</div>
              <p style={{ margin: '6px 0' }}>{d.reason}</p>
              {isOfficial && (
                <button className="btn btn-primary" disabled={busy} onClick={() => handleResolveDispute(d.id)}>
                  Resolve Dispute
                </button>
              )}
            </div>
          ))}
        </section>
      )}

      {tab === 'audit' && (
        <section className="card">
          <h2>Audit Trail</h2>
          {auditLogs.map((log) => (
            <div className="list-item" key={log.id}>
              <div className="row-between">
                <strong>{log.action}</strong>
                <span className="sub">{log.created_at}</span>
              </div>
              <div className="sub">
                Actor: {log.actor_name || log.actor_member_id} ({log.actor_role || 'MEMBER'}) • Target: {log.target_table}/{log.target_id}
              </div>
            </div>
          ))}
        </section>
      )}
    </main>
  );
}
