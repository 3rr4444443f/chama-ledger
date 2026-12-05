# Chama Ledger

Immutable, append-only group savings and ledger application for **Umoja Progress Chama** (Sultan Hamud, Makueni), built with **Fastify**, **Node SQLite (
ode:sqlite)**, and **React + Vite**.

## Key Features

- **Immutable Ledger & Reversals:** Entries start as PENDING_VERIFICATION and transition to CONFIRMED, FLAGGED, or offsetting REVERSAL entries without mutating original records.
- **Dispute Workflow:** Members flag entries (OPEN) and officials (TREASURER or CHAIR_SECRETARY) resolve disputes (RESOLVED) while restoring entry state.
- **Full Audit Trail:** Every state change logs an immutable record in udit_logs.

## Quick Start

1. `npm --prefix server run db:init`
2. `npm --prefix server run dev`
3. `npm --prefix client exec -- vite --host 0.0.0.0 --port 5173`
