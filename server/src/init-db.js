import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db } from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const schemaPath = path.resolve(__dirname, '../../db/001_init.sql');
const sql = fs.readFileSync(schemaPath, 'utf8');

db.exec(sql);

// Seed sample group & officials if empty
const existing = db.prepare('SELECT COUNT(*) AS count FROM groups').get();
if (existing.count === 0) {
  db.prepare(`
    INSERT INTO groups (id, name, location_label, currency_code)
    VALUES ('grp_01', 'Umoja Progress Chama', 'Sultan Hamud, Makueni', 'KES')
  `).run();

  const insertMember = db.prepare(`
    INSERT INTO group_members (id, group_id, full_name, phone_e164, role, joined_on)
    VALUES (?, 'grp_01', ?, ?, ?, '2026-01-10')
  `);
  insertMember.run('mem_chair', 'Grace Mutua', '+254700111222', 'CHAIR_SECRETARY');
  insertMember.run('mem_treas', 'David Kioko', '+254700333444', 'TREASURER');
  insertMember.run('mem_01', 'Esther Nduku', '+254700555666', 'MEMBER');

  db.prepare(`
    INSERT INTO cycles (id, group_id, cycle_index, starts_on, due_on, status)
    VALUES ('cyc_01', 'grp_01', 1, '2026-12-01', '2026-12-07', 'OPEN')
  `).run();
}

console.log('Database initialized and seeded at server/data/chama.sqlite');
