import { Router } from 'express';
import crypto from 'node:crypto';
import { pool } from '../db.js';

function mapPgError(err) {
  if (!err || !err.code) return null;
  switch (err.code) {
    case '22P02': return { status: 400, message: 'Invalid input syntax' };
    case '23503': return { status: 400, message: 'Referenced record does not exist' };
    case '23505': return { status: 409, message: 'Duplicate record conflict' };
    default: return null;
  }
}

const router = Router();

const VALID_ENTRY_TYPES = new Set([
  'CONTRIBUTION',
  'LOAN_REPAYMENT',
  'PENALTY',
  'LOAN_DISBURSEMENT',
  'PAYOUT_DISBURSEMENT',
  'FEE_OR_EXPENSE',
  'REVERSAL',
]);

const VALID_PAYMENT_METHODS = new Set(['MPESA', 'CASH', 'BANK', 'ADJUSTMENT']);
const VALID_STATES = new Set(['PENDING_VERIFICATION', 'CONFIRMED', 'FLAGGED', 'VOIDED']);

function makeId(prefix) {
  return `${prefix}_${crypto.randomBytes(4).toString('hex')}`;
}

async function writeAuditLog(client, { groupId, actorMemberId, action, targetTable, targetId, metadata = {} }) {
  await client.query(
    `INSERT INTO audit_logs (id, group_id, actor_member_id, action, target_table, target_id, metadata)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
    [makeId('aud'), groupId, actorMemberId ?? null, action, targetTable, targetId, JSON.stringify(metadata)]
  );
}

router.get('/groups/:groupId/summary', async (req, res, next) => {
  try {
    const { groupId } = req.params;

    const groupRes = await pool.query(
      `SELECT id, name, location_label, currency_code, created_at
       FROM groups
       WHERE id = $1`,
      [groupId]
    );

    if (groupRes.rowCount === 0) {
      return res.status(404).json({ error: 'Group not found' });
    }

    const totalsRes = await pool.query(
      `SELECT
         COALESCE(SUM(amount_minor) FILTER (WHERE state = 'CONFIRMED'), 0)::bigint AS confirmed_balance_minor,
         COALESCE(SUM(amount_minor) FILTER (WHERE state = 'PENDING_VERIFICATION'), 0)::bigint AS pending_amount_minor,
         COALESCE(SUM(amount_minor) FILTER (WHERE state = 'FLAGGED'), 0)::bigint AS flagged_amount_minor,
         COUNT(*) FILTER (WHERE state = 'CONFIRMED')::int AS confirmed_entries_count,
         COUNT(*) FILTER (WHERE state = 'PENDING_VERIFICATION')::int AS pending_entries_count,
         COUNT(*) FILTER (WHERE state = 'FLAGGED')::int AS flagged_entries_count
       FROM ledger_entries
       WHERE group_id = $1`,
      [groupId]
    );

    const disputesRes = await pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'OPEN')::int AS open_disputes_count,
         COUNT(*) FILTER (WHERE status = 'RESOLVED')::int AS resolved_disputes_count
       FROM disputes
       WHERE group_id = $1`,
      [groupId]
    );

    const membersRes = await pool.query(
      `SELECT
         m.id,
         m.full_name,
         m.phone,
         m.role,
         COALESCE(SUM(le.amount_minor) FILTER (WHERE le.state = 'CONFIRMED'), 0)::bigint AS confirmed_net_minor,
         COALESCE(SUM(le.amount_minor) FILTER (WHERE le.state = 'PENDING_VERIFICATION'), 0)::bigint AS pending_net_minor
       FROM members m
       LEFT JOIN ledger_entries le
         ON le.member_id = m.id AND le.group_id = m.group_id
       WHERE m.group_id = $1
       GROUP BY m.id, m.full_name, m.phone, m.role
       ORDER BY m.created_at ASC`,
      [groupId]
    );

    return res.json({
      group: groupRes.rows[0],
      totals: {
        ...totalsRes.rows[0],
        ...disputesRes.rows[0],
      },
      members: membersRes.rows,
    });
  } catch (err) {
    return next(err);
  }
});

router.get('/groups/:groupId/entries', async (req, res, next) => {
  try {
    const { groupId } = req.params;
    const { state, memberId, entryType } = req.query;

    const conditions = ['le.group_id = $1'];
    const params = [groupId];

    if (state) {
      if (!VALID_STATES.has(state)) {
        return res.status(400).json({ error: 'Invalid entry state filter' });
      }
      params.push(state);
      conditions.push(`le.state = $${params.length}`);
    }

    if (memberId) {
      params.push(memberId);
      conditions.push(`le.member_id = $${params.length}`);
    }

    if (entryType) {
      if (!VALID_ENTRY_TYPES.has(entryType)) {
        return res.status(400).json({ error: 'Invalid entry_type filter' });
      }
      params.push(entryType);
      conditions.push(`le.entry_type = $${params.length}`);
    }

    const { rows } = await pool.query(
      `SELECT
         le.*,
         m.full_name AS member_name,
         rec.full_name AS recorded_by_name,
         conf.full_name AS confirmed_by_name
       FROM ledger_entries le
       JOIN members m ON m.id = le.member_id
       JOIN members rec ON rec.id = le.recorded_by_member_id
       LEFT JOIN members conf ON conf.id = le.confirmed_by_member_id
       WHERE ${conditions.join(' AND ')}
       ORDER BY le.recorded_at DESC`,
      params
    );

    return res.json({ entries: rows });
  } catch (err) {
    return next(err);
  }
});

router.post('/groups/:groupId/entries', async (req, res, next) => {
  const client = await pool.connect();
  try {
    const { groupId } = req.params;
    const {
      id,
      cycleId = null,
      memberId,
      recordedByMemberId,
      entryType,
      amountMinor,
      paymentMethod = 'MPESA',
      externalRef = null,
      reversalsOfEntryId = null,
      note = null,
      autoConfirm = false,
      confirmedByMemberId = null,
    } = req.body;

    const parsedAmount = Number(amountMinor);
    if (!memberId || !recordedByMemberId || !VALID_ENTRY_TYPES.has(entryType)) {
      return res.status(400).json({ error: 'memberId, recordedByMemberId, and valid entryType are required' });
    }
    if (!Number.isInteger(parsedAmount) || parsedAmount === 0) {
      return res.status(400).json({ error: 'amountMinor must be a non-zero integer' });
    }
    if (paymentMethod && !VALID_PAYMENT_METHODS.has(paymentMethod)) {
      return res.status(400).json({ error: 'Invalid paymentMethod' });
    }

    await client.query('BEGIN');

    const groupCheck = await client.query('SELECT id FROM groups WHERE id = $1', [groupId]);
    if (groupCheck.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Group not found' });
    }

    const state = autoConfirm && confirmedByMemberId ? 'CONFIRMED' : 'PENDING_VERIFICATION';
    const entryId = id || makeId('led');

    const insertRes = await client.query(
      `INSERT INTO ledger_entries (
         id, group_id, cycle_id, member_id, recorded_by_member_id, confirmed_by_member_id,
         entry_type, state, amount_minor, payment_method, external_ref, reversals_of_entry_id, note
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       RETURNING *`,
      [
        entryId,
        groupId,
        cycleId,
        memberId,
        recordedByMemberId,
        state === 'CONFIRMED' ? confirmedByMemberId : null,
        entryType,
        state,
        parsedAmount,
        paymentMethod,
        externalRef,
        reversalsOfEntryId,
        note,
      ]
    );

    await writeAuditLog(client, {
      groupId,
      actorMemberId: recordedByMemberId,
      action: 'ENTRY_CREATED',
      targetTable: 'ledger_entries',
      targetId: entryId,
      metadata: {
        entry_type: entryType,
        state,
        amount_minor: parsedAmount,
        payment_method: paymentMethod,
        external_ref: externalRef,
        reversals_of_entry_id: reversalsOfEntryId,
      },
    });

    await client.query('COMMIT');
    return res.status(201).json({ entry: insertRes.rows[0] });
  } catch (err) {
    await client.query('ROLLBACK');
    return next(err);
  } finally {
    client.release();
  }
});

router.post('/groups/:groupId/entries/:entryId/confirm', async (req, res, next) => {
  const client = await pool.connect();
  try {
    const { groupId, entryId } = req.params;
    const { confirmedByMemberId } = req.body;

    if (!confirmedByMemberId) {
      return res.status(400).json({ error: 'confirmedByMemberId is required' });
    }

    await client.query('BEGIN');

    const existingRes = await client.query(
      `SELECT * FROM ledger_entries WHERE id = $1 AND group_id = $2 FOR UPDATE`,
      [entryId, groupId]
    );

    if (existingRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Ledger entry not found' });
    }

    const current = existingRes.rows[0];
    if (current.state !== 'PENDING_VERIFICATION') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: `Cannot confirm entry in state ${current.state}` });
    }

    const updatedRes = await client.query(
      `UPDATE ledger_entries
       SET state = 'CONFIRMED', confirmed_by_member_id = $1
       WHERE id = $2 AND group_id = $3
       RETURNING *`,
      [confirmedByMemberId, entryId, groupId]
    );

    await writeAuditLog(client, {
      groupId,
      actorMemberId: confirmedByMemberId,
      action: 'ENTRY_CONFIRMED',
      targetTable: 'ledger_entries',
      targetId: entryId,
      metadata: {
        previous_state: current.state,
        new_state: 'CONFIRMED',
      },
    });

    await client.query('COMMIT');
    return res.json({ entry: updatedRes.rows[0] });
  } catch (err) {
    await client.query('ROLLBACK');
    return next(err);
  } finally {
    client.release();
  }
});

router.post('/groups/:groupId/entries/:entryId/reverse', async (req, res, next) => {
  const client = await pool.connect();
  try {
    const { groupId, entryId } = req.params;
    const { recordedByMemberId, confirmedByMemberId = null, note = null } = req.body;

    if (!recordedByMemberId) {
      return res.status(400).json({ error: 'recordedByMemberId is required' });
    }

    await client.query('BEGIN');

    const origRes = await client.query(
      `SELECT * FROM ledger_entries WHERE id = $1 AND group_id = $2 FOR UPDATE`,
      [entryId, groupId]
    );

    if (origRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Original ledger entry not found' });
    }

    const orig = origRes.rows[0];
    const reversalAmount = -Number(orig.amount_minor);
    const reversalId = makeId('led');
    const reversalState = confirmedByMemberId ? 'CONFIRMED' : 'PENDING_VERIFICATION';

    const revRes = await client.query(
      `INSERT INTO ledger_entries (
         id, group_id, cycle_id, member_id, recorded_by_member_id, confirmed_by_member_id,
         entry_type, state, amount_minor, payment_method, external_ref, reversals_of_entry_id, note
       )
       VALUES ($1, $2, $3, $4, $5, $6, 'REVERSAL', $7, $8, 'ADJUSTMENT', $9, $10, $11)
       RETURNING *`,
      [
        reversalId,
        groupId,
        orig.cycle_id,
        orig.member_id,
        recordedByMemberId,
        confirmedByMemberId,
        reversalState,
        reversalAmount,
        orig.external_ref,
        orig.id,
        note || `Append-only reversal for ${orig.id}`,
      ]
    );

    await writeAuditLog(client, {
      groupId,
      actorMemberId: recordedByMemberId,
      action: 'ENTRY_REVERSED',
      targetTable: 'ledger_entries',
      targetId: orig.id,
      metadata: {
        reversal_entry_id: reversalId,
        amount_minor: reversalAmount,
      },
    });

    await client.query('COMMIT');
    return res.status(201).json({ reversal_entry: revRes.rows[0] });
  } catch (err) {
    await client.query('ROLLBACK');
    return next(err);
  } finally {
    client.release();
  }
});

router.get('/groups/:groupId/disputes', async (req, res, next) => {
  try {
    const { groupId } = req.params;
    const { status } = req.query;

    const conditions = ['d.group_id = $1'];
    const params = [groupId];

    if (status) {
      if (status !== 'OPEN' && status !== 'RESOLVED') {
        return res.status(400).json({ error: 'status must be OPEN or RESOLVED' });
      }
      params.push(status);
      conditions.push(`d.status = $${params.length}`);
    }

    const { rows } = await pool.query(
      `SELECT
         d.*,
         raiser.full_name AS raised_by_name,
         resolver.full_name AS resolved_by_name,
         le.amount_minor AS entry_amount_minor,
         le.entry_type AS entry_type,
         le.state AS entry_state,
         le.external_ref AS entry_external_ref
       FROM disputes d
       JOIN members raiser ON raiser.id = d.raised_by_member_id
       LEFT JOIN members resolver ON resolver.id = d.resolved_by_member_id
       LEFT JOIN ledger_entries le ON le.id = d.ledger_entry_id
       WHERE ${conditions.join(' AND ')}
       ORDER BY d.created_at DESC`,
      params
    );

    return res.json({ disputes: rows });
  } catch (err) {
    return next(err);
  }
});

router.post('/groups/:groupId/disputes', async (req, res, next) => {
  const client = await pool.connect();
  try {
    const { groupId } = req.params;
    const { id, ledgerEntryId = null, raisedByMemberId, reason } = req.body;

    if (!raisedByMemberId || !reason || !String(reason).trim()) {
      return res.status(400).json({ error: 'raisedByMemberId and reason are required' });
    }

    await client.query('BEGIN');

    const disputeId = id || makeId('dsp');
    let previousEntryState = null;

    if (ledgerEntryId) {
      const entryRes = await client.query(
        `SELECT id, state FROM ledger_entries WHERE id = $1 AND group_id = $2 FOR UPDATE`,
        [ledgerEntryId, groupId]
      );
      if (entryRes.rowCount === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Linked ledger entry not found' });
      }
      previousEntryState = entryRes.rows[0].state;

      await client.query(
        `UPDATE ledger_entries SET state = 'FLAGGED' WHERE id = $1 AND group_id = $2`,
        [ledgerEntryId, groupId]
      );
    }

    const disputeRes = await client.query(
      `INSERT INTO disputes (id, group_id, ledger_entry_id, raised_by_member_id, status, reason)
       VALUES ($1, $2, $3, $4, 'OPEN', $5)
       RETURNING *`,
      [disputeId, groupId, ledgerEntryId, raisedByMemberId, reason.trim()]
    );

    await writeAuditLog(client, {
      groupId,
      actorMemberId: raisedByMemberId,
      action: 'DISPUTE_OPENED',
      targetTable: 'disputes',
      targetId: disputeId,
      metadata: {
        ledger_entry_id: ledgerEntryId,
        reason: reason.trim(),
      },
    });

    if (ledgerEntryId) {
      await writeAuditLog(client, {
        groupId,
        actorMemberId: raisedByMemberId,
        action: 'ENTRY_FLAGGED',
        targetTable: 'ledger_entries',
        targetId: ledgerEntryId,
        metadata: {
          dispute_id: disputeId,
          previous_state: previousEntryState,
          new_state: 'FLAGGED',
        },
      });
    }

    await client.query('COMMIT');
    return res.status(201).json({ dispute: disputeRes.rows[0] });
  } catch (err) {
    await client.query('ROLLBACK');
    return next(err);
  } finally {
    client.release();
  }
});

router.post('/groups/:groupId/disputes/:disputeId/resolve', async (req, res, next) => {
  const client = await pool.connect();
  try {
    const { groupId, disputeId } = req.params;
    const { resolvedByMemberId, resolutionNote, nextEntryState = null } = req.body;

    if (!resolvedByMemberId || !resolutionNote || !String(resolutionNote).trim()) {
      return res.status(400).json({ error: 'resolvedByMemberId and resolutionNote are required' });
    }

    if (nextEntryState && !VALID_STATES.has(nextEntryState)) {
      return res.status(400).json({ error: 'Invalid nextEntryState' });
    }

    await client.query('BEGIN');

    const disputeRes = await client.query(
      `SELECT * FROM disputes WHERE id = $1 AND group_id = $2 FOR UPDATE`,
      [disputeId, groupId]
    );

    if (disputeRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Dispute not found' });
    }

    const current = disputeRes.rows[0];
    if (current.status === 'RESOLVED') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Dispute is already resolved' });
    }

    const updatedDisputeRes = await client.query(
      `UPDATE disputes
       SET status = 'RESOLVED',
           resolved_by_member_id = $1,
           resolution_note = $2,
           resolved_at = NOW()
       WHERE id = $3 AND group_id = $4
       RETURNING *`,
      [resolvedByMemberId, resolutionNote.trim(), disputeId, groupId]
    );

    if (current.ledger_entry_id && nextEntryState) {
      await client.query(
        `UPDATE ledger_entries
         SET state = $1,
             confirmed_by_member_id = CASE WHEN $1 = 'CONFIRMED' THEN $2 ELSE confirmed_by_member_id END
         WHERE id = $3 AND group_id = $4`,
        [nextEntryState, resolvedByMemberId, current.ledger_entry_id, groupId]
      );
    }

    await writeAuditLog(client, {
      groupId,
      actorMemberId: resolvedByMemberId,
      action: 'DISPUTE_RESOLVED',
      targetTable: 'disputes',
      targetId: disputeId,
      metadata: {
        ledger_entry_id: current.ledger_entry_id,
        resolution_note: resolutionNote.trim(),
        next_entry_state: nextEntryState,
      },
    });

    await client.query('COMMIT');
    return res.json({ dispute: updatedDisputeRes.rows[0] });
  } catch (err) {
    await client.query('ROLLBACK');
    return next(err);
  } finally {
    client.release();
  }
});

router.get('/groups/:groupId/audit-logs', async (req, res, next) => {
  try {
    const { groupId } = req.params;
    const {
      action,
      targetTable,
      target_table,
      actorMemberId,
      actor_member_id,
      limit,
    } = req.query;

    const conditions = ['al.group_id = $1'];
    const params = [groupId];

    if (action !== undefined && String(action).trim() !== '') {
      params.push(String(action).trim().toUpperCase());
      conditions.push(`UPPER(al.action) = $${params.length}`);
    }

    const rawTable = targetTable ?? target_table;
    if (rawTable !== undefined && String(rawTable).trim() !== '') {
      params.push(String(rawTable).trim().toLowerCase());
      conditions.push(`LOWER(al.target_table) = $${params.length}`);
    }

    const rawActor = actorMemberId ?? actor_member_id;
    if (rawActor !== undefined && String(rawActor).trim() !== '') {
      params.push(String(rawActor).trim());
      conditions.push(`al.actor_member_id = $${params.length}`);
    }

    let parsedLimit = 50;
    if (limit !== undefined && String(limit).trim() !== '') {
      const num = Number(limit);
      if (!Number.isInteger(num) || num < 1 || num > 500) {
        return res.status(400).json({
          error: 'Invalid limit query parameter (must be an integer between 1 and 500)',
        });
      }
      parsedLimit = num;
    }

    params.push(parsedLimit);

    const sql = `
      SELECT al.*, m.full_name AS actor_name
      FROM audit_logs al
      LEFT JOIN members m ON m.id = al.actor_member_id
      WHERE ${conditions.join(' AND ')}
      ORDER BY al.created_at DESC, al.id DESC
      LIMIT $${params.length}
    `;

    const { rows } = await pool.query(sql, params);
    return res.json({ audit_logs: rows });
  } catch (err) {
    const mapped = mapPgError(err);
    if (mapped) {
      return res.status(mapped.status).json({ error: mapped.message });
    }
    return next(err);
  }
});

export default router;
