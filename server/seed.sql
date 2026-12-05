INSERT INTO groups (id, name, location_label, currency_code)
VALUES ('grp_01', 'Sultan Hamud Umoja Chama', 'Sultan Hamud, Makueni', 'KES')
ON CONFLICT (id) DO NOTHING;

INSERT INTO members (id, group_id, full_name, phone, role)
VALUES
  ('mem_01', 'grp_01', 'Esther Nduku', '+254712000001', 'MEMBER'),
  ('mem_treas', 'grp_01', 'David Kioko', '+254712000002', 'TREASURER'),
  ('mem_chair', 'grp_01', 'Grace Mutua', '+254712000003', 'CHAIR_SECRETARY')
ON CONFLICT (id) DO NOTHING;

INSERT INTO ledger_entries (
  id,
  group_id,
  cycle_id,
  member_id,
  recorded_by_member_id,
  confirmed_by_member_id,
  entry_type,
  state,
  amount_minor,
  payment_method,
  external_ref,
  reversals_of_entry_id,
  note,
  recorded_at
)
VALUES
  (
    'led_01',
    'grp_01',
    'cyc_01',
    'mem_01',
    'mem_01',
    'mem_treas',
    'CONTRIBUTION',
    'CONFIRMED',
    100000,
    'MPESA',
    'SL38K9P2QX',
    NULL,
    'December cycle contribution',
    NOW() - INTERVAL '3 days'
  ),
  (
    'led_02',
    'grp_01',
    'cyc_01',
    'mem_treas',
    'mem_treas',
    'mem_chair',
    'CONTRIBUTION',
    'CONFIRMED',
    150000,
    'MPESA',
    'SL41M7R8TZ',
    NULL,
    'Treasurer cycle contribution',
    NOW() - INTERVAL '2 days'
  ),
  (
    'led_03',
    'grp_01',
    'cyc_01',
    'mem_chair',
    'mem_chair',
    NULL,
    'CONTRIBUTION',
    'PENDING_VERIFICATION',
    50000,
    'CASH',
    'RCP-104',
    NULL,
    'Cash handed over at Sultan Hamud meeting',
    NOW() - INTERVAL '1 day'
  ),
  (
    'led_04',
    'grp_01',
    'cyc_01',
    'mem_01',
    'mem_treas',
    NULL,
    'CONTRIBUTION',
    'FLAGGED',
    50000,
    'MPESA',
    'SL38K9P2QX',
    NULL,
    'Possible duplicate M-Pesa receipt reference',
    NOW() - INTERVAL '12 hours'
  ),
  (
    'led_05',
    'grp_01',
    'cyc_01',
    'mem_01',
    'mem_treas',
    'mem_chair',
    'REVERSAL',
    'CONFIRMED',
    -50000,
    'ADJUSTMENT',
    'SL38K9P2QX',
    'led_04',
    'Append-only reversal for flagged duplicate check',
    NOW() - INTERVAL '6 hours'
  )
ON CONFLICT (id) DO NOTHING;

INSERT INTO disputes (
  id,
  group_id,
  ledger_entry_id,
  raised_by_member_id,
  resolved_by_member_id,
  status,
  reason,
  resolution_note,
  created_at,
  resolved_at
)
VALUES (
  'dsp_01',
  'grp_01',
  'led_04',
  'mem_01',
  NULL,
  'OPEN',
  'Duplicate payment suspected',
  NULL,
  NOW() - INTERVAL '11 hours',
  NULL
)
ON CONFLICT (id) DO NOTHING;

INSERT INTO audit_logs (
  id,
  group_id,
  actor_member_id,
  action,
  target_table,
  target_id,
  metadata,
  created_at
)
VALUES
  (
    'aud_01',
    'grp_01',
    'mem_01',
    'ENTRY_CREATED',
    'ledger_entries',
    'led_01',
    '{"entry_type":"CONTRIBUTION","amount_minor":100000,"payment_method":"MPESA","external_ref":"SL38K9P2QX"}'::jsonb,
    NOW() - INTERVAL '3 days'
  ),
  (
    'aud_02',
    'grp_01',
    'mem_treas',
    'ENTRY_CONFIRMED',
    'ledger_entries',
    'led_01',
    '{"previous_state":"PENDING_VERIFICATION","new_state":"CONFIRMED"}'::jsonb,
    NOW() - INTERVAL '3 days' + INTERVAL '2 hours'
  ),
  (
    'aud_03',
    'grp_01',
    'mem_01',
    'DISPUTE_OPENED',
    'disputes',
    'dsp_01',
    '{"ledger_entry_id":"led_04","reason":"Duplicate payment suspected"}'::jsonb,
    NOW() - INTERVAL '11 hours'
  ),
  (
    'aud_04',
    'grp_01',
    'mem_treas',
    'ENTRY_FLAGGED',
    'ledger_entries',
    'led_04',
    '{"dispute_id":"dsp_01","previous_state":"PENDING_VERIFICATION","new_state":"FLAGGED"}'::jsonb,
    NOW() - INTERVAL '11 hours' + INTERVAL '5 minutes'
  ),
  (
    'aud_05',
    'grp_01',
    'mem_treas',
    'ENTRY_REVERSED',
    'ledger_entries',
    'led_04',
    '{"reversal_entry_id":"led_05","amount_minor":-50000}'::jsonb,
    NOW() - INTERVAL '6 hours'
  )
ON CONFLICT (id) DO NOTHING;
