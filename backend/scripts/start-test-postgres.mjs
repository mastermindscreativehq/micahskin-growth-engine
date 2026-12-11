// Starts a THROWAWAY local PostgreSQL for the integration tests (never touches Supabase).
//
//   EMBEDDED_PG_DIR=<dir where `npm i embedded-postgres` was run>  node scripts/start-test-postgres.mjs
//
// Prints TEST_DATABASE_URL=... when ready and keeps running until killed (Ctrl+C / SIGTERM).
// The data directory is created fresh under the OS temp dir and deleted on exit.
// The package is intentionally NOT a repo dependency: install it anywhere outside the repo.
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'

const dir = process.env.EMBEDDED_PG_DIR || process.cwd()
const req = createRequire(path.join(dir, 'noop.js'))
const { default: EmbeddedPostgres } = await import(pathToFileURL(req.resolve('embedded-postgres')).href)

const port = Number(process.env.TEST_PG_PORT || 54329)
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-pg-data-'))
const pg = new EmbeddedPostgres({ databaseDir: dataDir, user: 'postgres', password: 'postgres', port, persistent: false })

const stop = async () => {
  try { await pg.stop() } catch { /* already stopped */ }
  fs.rmSync(dataDir, { recursive: true, force: true })
  process.exit(0)
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)

await pg.initialise()
await pg.start()
await pg.createDatabase('mk_test')
console.log(`TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:${port}/mk_test`)
setInterval(() => {}, 1 << 30) // keep alive
