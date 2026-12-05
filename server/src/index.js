import crypto from 'node:crypto';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import { db } from './db.js';

const app = Fastify({ logger: true });
await app.register(cors, { origin: true });

const VALID_ENTRY_TYPES = new Set([
  'CONTRIBUTION',
  'PENALTY',
  'LOAN_DISBURSEMENT',
  'LOAN_REPAYMENT',
  'PAYOUT_DISBURSEMENT',
  'FEE_OR_EXPENSE',
  'REVERSAL'
]);

const VALID_PAYMENT_METHODS = new Set(['MPESA', 'CASH', 'BANK', 'ADJUSTMENT']);
const OFFICIAL_ROLES = new Set(['TREASURER', 'CHAIR_SECRETARY']);
const RESTORABLE_ENTRY_STATES = new Set(['CONFIRMED', 'PENDING_VERIFICATION']);

function writeAuditLog({ groupId, actorMemberId, action, targetTable, targetId, metadata = null }) {
  db.prepare(`
    INSERT INTO audit_logs (id, group_id, actor_member_id, action, target_table, target_id, metadata_json)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    `aud_${crypto.randomUUID().slice(0, 8)}`,
    groupId,
    actorMemberId,
    action,
    targetTable,
    targetId,
    metadata ? JSON.stringify(metadata) : null
  );
}

function getMemberInGroup(groupId, memberId) {
  return db.prepare(`
    SELECT id, group_id, full_name, role, status
    FROM group_members
    WHERE id = ? AND group_id = ?
  `).get(memberId, groupId);
}

app.get('/', async () => ({
  service: 'chama-ledger-api',
  status: 'running',
  endpoints: [
    'GET /health',
    'GET /groups/:groupId/summary',
    'GET /groups/:groupId/audit-logs',
    'POST /groups/:groupId/entries',
    'PATCH /groups/:groupId/entries/:entryId/confirm',
    'POST /groups/:groupId/entries/:entryId/flag',
    'POST /groups/:groupId/entries/:entryId/reverse',
    'PATCH /groups/:groupId/disputes/:disputeId/resolve'
  ]
}));

app.get('/health', async () => ({ status: 'ok' }));

// 1. Group summary, derived member balances, recent entries & open disputes
const __r_63 = async (req, reply) => {
  const { groupId } = req.params;
  const group = db.prepare('SELECT * FROM groups WHERE id = ?').get(groupId);
  if (!group) return reply.code(404).send({ error: 'Group not found.' });

  const balances = db.prepare(`
    SELECT
      m.id AS member_id,
      m.full_name,
      m.role,
      COALESCE(SUM(CASE
        WHEN le.state = 'CONFIRMED' AND le.entry_type IN ('CONTRIBUTION', 'REVERSAL')
        THEN le.amount_minor ELSE 0 END), 0) AS net_contributions_minor,
      COALESCE(SUM(CASE
        WHEN le.state = 'PENDING_VERIFICATION'
        THEN le.amount_minor ELSE 0 END), 0) AS pending_minor
    FROM group_members m
    LEFT JOIN ledger_entries le ON le.member_id = m.id AND le.group_id = m.group_id
    WHERE m.group_id = ?
    GROUP BY m.id
  `).all(groupId);

  const entries = db.prepare(`
    SELECT * FROM ledger_entries
    WHERE group_id = ?
    ORDER BY recorded_at DESC
    LIMIT 50
  `).all(groupId);

  const openDisputes = db.prepare(`
    SELECT * FROM disputes
    WHERE group_id = ? AND status != 'RESOLVED'
    ORDER BY created_at DESC
  `).all(groupId);

  return { group, balances, entries, openDisputes };
};
app.get('/groups/:groupId/summary', __r_63);
app.get('/api/groups/:groupId/summary', __r_63);

// 1b. Full audit trail for group members (optional ?limit=100)
const __r_102 = async (req, reply) => {
  const { groupId } = req.params;
  const rawLimit = Number(req.query?.limit ?? 100);
  const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 500) : 100;

  const group = db.prepare('SELECT id FROM groups WHERE id = ?').get(groupId);
  if (!group) return reply.code(404).send({ error: 'Group not found.' });

  const logs = db.prepare(`
    SELECT
      al.id,
      al.group_id,
      al.actor_member_id,
      gm.full_name AS actor_name,
      gm.role AS actor_role,
      al.action,
      al.target_table,
      al.target_id,
      al.metadata_json,
      al.created_at
    FROM audit_logs al
    LEFT JOIN group_members gm ON gm.id = al.actor_member_id AND gm.group_id = al.group_id
    WHERE al.group_id = ?
    ORDER BY al.created_at DESC, al.id DESC
    LIMIT ?
  `).all(groupId, limit);

  return {
    groupId,
    count: logs.length,
    logs: logs.map((row) => ({
      ...row,
      metadata: row.metadata_json ? JSON.parse(row.metadata_json) : null
    }))
  };
};
app.get('/groups/:groupId/audit-logs', __r_102);
app.get('/api/groups/:groupId/audit-logs', __r_102);

// 2. Submit a new ledger entry (starts as PENDING_VERIFICATION)
const __r_140 = async (req, reply) => {
  const { groupId } = req.params;
  const {
    cycle_id = null,
    member_id,
    entry_type,
    amount_minor,
    payment_method = null,
    external_ref = null,
    loan_id = null,
    note = null,
    recorded_by_member_id
  } = req.body ?? {};

  if (!member_id || !entry_type || !Number.isInteger(amount_minor) || amount_minor === 0 || !recorded_by_member_id) {
    return reply.code(400).send({
      error: 'Required: member_id, entry_type, non-zero integer amount_minor, and recorded_by_member_id.'
    });
  }

  if (!VALID_ENTRY_TYPES.has(entry_type)) {
    return reply.code(400).send({ error: `Invalid entry_type: ${entry_type}` });
  }

  if (payment_method !== null && !VALID_PAYMENT_METHODS.has(payment_method)) {
    return reply.code(400).send({ error: `Invalid payment_method: ${payment_method}` });
  }

  const group = db.prepare('SELECT id FROM groups WHERE id = ?').get(groupId);
  if (!group) return reply.code(404).send({ error: 'Group not found.' });

  const targetMember = getMemberInGroup(groupId, member_id);
  const recorder = getMemberInGroup(groupId, recorded_by_member_id);
  if (!targetMember || !recorder) {
    return reply.code(400).send({ error: 'member_id and recorded_by_member_id must belong to the group.' });
  }

  if (cycle_id) {
    const cycle = db.prepare('SELECT id FROM cycles WHERE id = ? AND group_id = ?').get(cycle_id, groupId);
    if (!cycle) return reply.code(400).send({ error: 'Invalid cycle_id for this group.' });
  }

  let duplicateWarning = null;
  if (external_ref) {
    const dup = db.prepare(`
      SELECT id FROM ledger_entries
      WHERE group_id = ? AND external_ref = ? AND state != 'VOIDED'
    `).get(groupId, external_ref);
    if (dup) {
      duplicateWarning = `Reference ${external_ref} already exists on entry ${dup.id}`;
    }
  }

  const id = `led_${crypto.randomUUID().slice(0, 8)}`;
  db.prepare(`
    INSERT INTO ledger_entries (
      id, group_id, cycle_id, member_id, loan_id, entry_type, amount_minor,
      payment_method, external_ref, state, note, recorded_by_member_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING_VERIFICATION', ?, ?)
  `).run(
    id, groupId, cycle_id, member_id, loan_id, entry_type, amount_minor,
    payment_method, external_ref, note, recorded_by_member_id
  );

  writeAuditLog({
    groupId,
    actorMemberId: recorded_by_member_id,
    action: 'SUBMIT_ENTRY',
    targetTable: 'ledger_entries',
    targetId: id,
    metadata: { entry_type, amount_minor, payment_method, external_ref }
  });

  const created = db.prepare('SELECT * FROM ledger_entries WHERE id = ?').get(id);
  return reply.code(201).send({ entry: created, duplicateWarning });
};
app.post('/groups/:groupId/entries', __r_140);
app.post('/api/groups/:groupId/entries', __r_140);

// 3. Confirm a pending entry (Treasurer or Chair/Secretary)
const __r_218 = async (req, reply) => {
  const { groupId, entryId } = req.params;
  const { confirmed_by_member_id } = req.body ?? {};

  const actor = getMemberInGroup(groupId, confirmed_by_member_id);
  if (!actor || !OFFICIAL_ROLES.has(actor.role)) {
    return reply.code(403).send({ error: 'Only Treasurer or Chair/Secretary can confirm entries.' });
  }

  const entry = db.prepare(`
    SELECT * FROM ledger_entries WHERE id = ? AND group_id = ?
  `).get(entryId, groupId);

  if (!entry) return reply.code(404).send({ error: 'Ledger entry not found.' });
  if (entry.state !== 'PENDING_VERIFICATION') {
    return reply.code(400).send({ error: `Cannot confirm entry in state ${entry.state}.` });
  }

  db.prepare(`
    UPDATE ledger_entries
    SET state = 'CONFIRMED', confirmed_by_member_id = ?, confirmed_at = datetime('now')
    WHERE id = ?
  `).run(confirmed_by_member_id, entryId);

  writeAuditLog({
    groupId,
    actorMemberId: confirmed_by_member_id,
    action: 'CONFIRM_ENTRY',
    targetTable: 'ledger_entries',
    targetId: entryId
  });

  return { entry: db.prepare('SELECT * FROM ledger_entries WHERE id = ?').get(entryId) };
};
app.patch('/groups/:groupId/entries/:entryId/confirm', __r_218);
app.patch('/api/groups/:groupId/entries/:entryId/confirm', __r_218);

// 4. Flag a ledger entry & open a dispute record
const __r_254 = async (req, reply) => {
  const { groupId, entryId } = req.params;
  const { raised_by_member_id, reason } = req.body ?? {};

  if (!raised_by_member_id || !reason || typeof reason !== 'string' || !reason.trim()) {
    return reply.code(400).send({ error: 'Required: raised_by_member_id and non-empty reason.' });
  }

  const actor = getMemberInGroup(groupId, raised_by_member_id);
  if (!actor) {
    return reply.code(403).send({ error: 'Actor must be an active member of this group.' });
  }

  const entry = db.prepare(`
    SELECT * FROM ledger_entries WHERE id = ? AND group_id = ?
  `).get(entryId, groupId);

  if (!entry) return reply.code(404).send({ error: 'Ledger entry not found.' });
  if (entry.state === 'VOIDED') {
    return reply.code(400).send({ error: 'Cannot flag a VOIDED entry.' });
  }

  const disputeId = `dsp_${crypto.randomUUID().slice(0, 8)}`;

  db.exec('BEGIN');
  try {
    db.prepare(`
      UPDATE ledger_entries SET state = 'FLAGGED' WHERE id = ?
    `).run(entryId);

    db.prepare(`
      INSERT INTO disputes (id, group_id, ledger_entry_id, raised_by_member_id, reason, status)
      VALUES (?, ?, ?, ?, ?, 'OPEN')
    `).run(disputeId, groupId, entryId, raised_by_member_id, reason.trim());

    writeAuditLog({
      groupId,
      actorMemberId: raised_by_member_id,
      action: 'FLAG_ENTRY_DISPUTE',
      targetTable: 'disputes',
      targetId: disputeId,
      metadata: { ledger_entry_id: entryId, reason: reason.trim() }
    });

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return reply.code(201).send({
    entry: db.prepare('SELECT * FROM ledger_entries WHERE id = ?').get(entryId),
    dispute: db.prepare('SELECT * FROM disputes WHERE id = ?').get(disputeId)
  });
};
app.post('/groups/:groupId/entries/:entryId/flag', __r_254);
app.post('/api/groups/:groupId/entries/:entryId/flag', __r_254);

// 5. Append-only reversal of an entry (never deletes or overwrites original amount)
const __r_311 = async (req, reply) => {
  const { groupId, entryId } = req.params;
  const { reversed_by_member_id, reason = null } = req.body ?? {};

  const actor = getMemberInGroup(groupId, reversed_by_member_id);
  if (!actor || !OFFICIAL_ROLES.has(actor.role)) {
    return reply.code(403).send({ error: 'Only Treasurer or Chair/Secretary can post reversals.' });
  }

  const original = db.prepare(`
    SELECT * FROM ledger_entries WHERE id = ? AND group_id = ?
  `).get(entryId, groupId);

  if (!original) return reply.code(404).send({ error: 'Original ledger entry not found.' });
  if (original.entry_type === 'REVERSAL') {
    return reply.code(400).send({ error: 'Cannot reverse a REVERSAL entry.' });
  }

  const existingReversal = db.prepare(`
    SELECT id FROM ledger_entries
    WHERE group_id = ? AND reversals_of_entry_id = ? AND state != 'VOIDED'
  `).get(groupId, entryId);

  if (existingReversal) {
    return reply.code(409).send({
      error: `Entry ${entryId} already has active reversal ${existingReversal.id}.`
    });
  }

  const reversalId = `led_${crypto.randomUUID().slice(0, 8)}`;
  const reversalAmountMinor = -original.amount_minor;
  const reversalNote = reason ? `Reversal of ${entryId}: ${reason.trim()}` : `Reversal of ${entryId}`;

  db.exec('BEGIN');
  try {
    db.prepare(`
      INSERT INTO ledger_entries (
        id, group_id, cycle_id, member_id, loan_id, entry_type, amount_minor,
        payment_method, external_ref, state, reversals_of_entry_id, note,
        recorded_by_member_id, confirmed_by_member_id, confirmed_at
      ) VALUES (?, ?, ?, ?, ?, 'REVERSAL', ?, 'ADJUSTMENT', ?, 'CONFIRMED', ?, ?, ?, ?, datetime('now'))
    `).run(
      reversalId,
      groupId,
      original.cycle_id,
      original.member_id,
      original.loan_id,
      reversalAmountMinor,
      original.external_ref,
      entryId,
      reversalNote,
      reversed_by_member_id,
      reversed_by_member_id
    );

    writeAuditLog({
      groupId,
      actorMemberId: reversed_by_member_id,
      action: 'REVERSE_ENTRY',
      targetTable: 'ledger_entries',
      targetId: reversalId,
      metadata: { reversals_of_entry_id: entryId, amount_minor: reversalAmountMinor, reason }
    });

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return reply.code(201).send({
    original_entry: original,
    reversal_entry: db.prepare('SELECT * FROM ledger_entries WHERE id = ?').get(reversalId)
  });
};
app.post('/groups/:groupId/entries/:entryId/reverse', __r_311);
app.post('/api/groups/:groupId/entries/:entryId/reverse', __r_311);

// 6. Resolve an open dispute (Treasurer or Chair/Secretary)
const __r_388 = async (req, reply) => {
  const { groupId, disputeId } = req.params;
  const { resolved_by_member_id, resolution_note, next_entry_state = null } = req.body ?? {};

  if (!resolved_by_member_id || !resolution_note || typeof resolution_note !== 'string' || !resolution_note.trim()) {
    return reply.code(400).send({ error: 'Required: resolved_by_member_id and non-empty resolution_note.' });
  }

  const actor = getMemberInGroup(groupId, resolved_by_member_id);
  if (!actor || !OFFICIAL_ROLES.has(actor.role)) {
    return reply.code(403).send({ error: 'Only Treasurer or Chair/Secretary can resolve disputes.' });
  }

  const dispute = db.prepare(`
    SELECT * FROM disputes WHERE id = ? AND group_id = ?
  `).get(disputeId, groupId);

  if (!dispute) return reply.code(404).send({ error: 'Dispute not found.' });
  if (dispute.status === 'RESOLVED') {
    return reply.code(400).send({ error: 'Dispute is already RESOLVED.' });
  }

  if (next_entry_state !== null && !RESTORABLE_ENTRY_STATES.has(next_entry_state)) {
    return reply.code(400).send({
      error: 'next_entry_state must be CONFIRMED or PENDING_VERIFICATION.'
    });
  }

  let updatedEntry = null;

  db.exec('BEGIN');
  try {
    db.prepare(`
      UPDATE disputes
      SET status = 'RESOLVED',
          resolution_note = ?,
          resolved_by_member_id = ?,
          resolved_at = datetime('now')
      WHERE id = ?
    `).run(resolution_note.trim(), resolved_by_member_id, disputeId);

    if (dispute.ledger_entry_id) {
      const linkedEntry = db.prepare(`
        SELECT * FROM ledger_entries WHERE id = ? AND group_id = ?
      `).get(dispute.ledger_entry_id, groupId);

      if (linkedEntry && linkedEntry.state === 'FLAGGED') {
        const targetState =
          next_entry_state ?? (linkedEntry.confirmed_at ? 'CONFIRMED' : 'PENDING_VERIFICATION');

        if (targetState === 'CONFIRMED') {
          db.prepare(`
            UPDATE ledger_entries
            SET state = 'CONFIRMED',
                confirmed_by_member_id = COALESCE(confirmed_by_member_id, ?),
                confirmed_at = COALESCE(confirmed_at, datetime('now'))
            WHERE id = ?
          `).run(resolved_by_member_id, linkedEntry.id);
        } else {
          db.prepare(`
            UPDATE ledger_entries
            SET state = 'PENDING_VERIFICATION'
            WHERE id = ?
          `).run(linkedEntry.id);
        }
      }

      if (linkedEntry) {
        updatedEntry = db.prepare('SELECT * FROM ledger_entries WHERE id = ?').get(linkedEntry.id);
      }
    }

    writeAuditLog({
      groupId,
      actorMemberId: resolved_by_member_id,
      action: 'RESOLVE_DISPUTE',
      targetTable: 'disputes',
      targetId: disputeId,
      metadata: {
        ledger_entry_id: dispute.ledger_entry_id,
        resolution_note: resolution_note.trim(),
        entry_state: updatedEntry?.state ?? null
      }
    });

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return {
    dispute: db.prepare('SELECT * FROM disputes WHERE id = ?').get(disputeId),
    entry: updatedEntry
  };
};
app.patch('/groups/:groupId/disputes/:disputeId/resolve', __r_388);
app.patch('/api/groups/:groupId/disputes/:disputeId/resolve', __r_388);

const port = Number(process.env.PORT) || 4000;
await app.listen({ port, host: '0.0.0.0' });

