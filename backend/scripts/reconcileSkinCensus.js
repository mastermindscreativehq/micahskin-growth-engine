'use strict'

// Maps existing CRM skin information into lead_skin_concerns. Safe to rerun.
//   node scripts/reconcileSkinCensus.js            -> PREVIEW (read-only, prints counts; no names, contact details or text)
//   node scripts/reconcileSkinCensus.js --apply    -> writes (needs scripts/migrate_skin_census.sql applied first)
// Targets whatever DATABASE_URL points at: check it before using --apply.
require('dotenv').config()
const { reconcile } = require('../src/services/skinCensusReconcileService')
const prisma = require('../src/lib/prisma')

const apply = process.argv.includes('--apply')
reconcile({ dryRun: !apply, actor: 'cli' })
  .then((r) => { console.log(JSON.stringify(r, null, 2)) })
  .catch((e) => { console.error('Reconciliation failed:', e.message); process.exitCode = 1 })
  .finally(() => prisma.$disconnect())
