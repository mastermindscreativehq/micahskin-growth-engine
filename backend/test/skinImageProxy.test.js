'use strict'

/**
 * Focused tests for the authenticated skin-photo proxy.
 * Run with: npm test  (node --test)
 *
 * - Uses the REAL leads router, real express-session and requireAuth.
 * - Prisma is replaced in require.cache with an in-memory fake (no database).
 * - Only api.telegram.org requests are faked; all other fetches go to the real local server.
 * - The bot token and any Telegram URL must never appear in responses.
 */

const { test, before, after, beforeEach } = require('node:test')
const assert = require('node:assert/strict')
const path = require('path')
const http = require('http')
const express = require('express')
const session = require('express-session')

const TOKEN = 'TEST_BOT_TOKEN_9999:SECRETSECRETSECRET'
process.env.TELEGRAM_LEAD_BOT_TOKEN = TOKEN

// ── Fake Prisma (in-memory) ───────────────────────────────────────────────────

let store = []

function pick(row, select) {
  if (!select) return { ...row }
  const out = {}
  for (const k of Object.keys(select)) {
    if (select[k]) out[k] = row[k]
  }
  return out
}

const fakePrisma = {
  adminUser: { count: async () => 0 }, // bootstrap (shared-password) session: no individual admin exists
  leadSkinImage: {
    async findFirst({ where, select }) {
      const r = store.find((x) => x.id === where.id && x.leadId === where.leadId)
      return r ? pick(r, select) : null
    },
    async findMany({ where, select }) {
      return store.filter((x) => x.leadId === where.leadId).map((r) => pick(r, select))
    },
    async update({ where, data, select }) {
      const r = store.find((x) => x.id === where.id)
      if (!r) throw new Error('Record not found')
      Object.assign(r, data)
      return pick(r, select)
    },
    async count({ where }) {
      return store.filter((x) => x.leadId === (where.leadId) && x.status !== where.status.not).length
    },
  },
  lead: {
    async update() { return {} },
  },
}

const prismaPath = path.resolve(__dirname, '../src/lib/prisma.js')
require.cache[prismaPath] = { id: prismaPath, filename: prismaPath, loaded: true, exports: fakePrisma }

// ── Telegram fetch fake ───────────────────────────────────────────────────────

const realFetch = globalThis.fetch
let telegramScenario = null   // function(url) => Response
let telegramCalls = []        // record of Telegram URLs requested (never sent to client)

function installFetchStub() {
  globalThis.fetch = async (url, opts) => {
    const u = String(url)
    if (u.startsWith('https://api.telegram.org/')) {
      telegramCalls.push(u)
      return telegramScenario(u)
    }
    return realFetch(url, opts)
  }
}

// ── Image fixtures (magic bytes + padding) ────────────────────────────────────

const JPEG_BYTES = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 0x11)])
const PNG_BYTES = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(64, 0x22)])
const GIF_BYTES = Buffer.concat([Buffer.from('GIF89a', 'ascii'), Buffer.alloc(64, 0x33)])
const WEBP_BYTES = Buffer.concat([Buffer.from('RIFF', 'ascii'), Buffer.from([0x10, 0, 0, 0]), Buffer.from('WEBPVP8 ', 'ascii'), Buffer.alloc(32, 0x44)])
const UNKNOWN_BYTES = Buffer.from('this is definitely not an image file at all', 'utf8')

function telegramOk(filePath, extra = {}) {
  return new Response(JSON.stringify({
    ok: true,
    result: { file_id: 'x', file_unique_id: 'y', file_size: 1234, file_path: filePath, ...extra },
  }), { status: 200, headers: { 'content-type': 'application/json' } })
}

function telegramDownload(bytes, status = 200) {
  return new Response(bytes, { status, headers: { 'content-type': 'application/octet-stream' } })
}

// Scenario helper: serves getFile with `gf` and download with `dl`.
function scenario({ gf, dl }) {
  return (url) => {
    if (url.includes('/getFile?')) {
      return typeof gf === 'function' ? gf(url) : gf
    }
    return typeof dl === 'function' ? dl(url) : dl
  }
}

// ── App under test ────────────────────────────────────────────────────────────

let server
let baseUrl
let sessionCookie

const LEAD_A = 'lead_a'
const LEAD_B = 'lead_b'
const IMG_A1 = 'img_a1'
const IMG_B1 = 'img_b1'

before(async () => {
  installFetchStub()

  const app = express()
  app.use(express.json())
  app.use(session({
    secret: 'test-secret',
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, sameSite: 'lax' },
  }))
  // Test-only login: sets the same session flag the real /api/auth/login sets.
  app.post('/test-login', (req, res) => {
    req.session.authenticated = true
    req.session.save(() => res.json({ ok: true }))
  })
  app.use('/api/leads', require('../src/routes/leads'))

  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      baseUrl = 'http://127.0.0.1:' + server.address().port
      resolve()
    })
  })

  const login = await realFetch(baseUrl + '/test-login', { method: 'POST' })
  sessionCookie = login.headers.get('set-cookie').split(';')[0]
})

after(async () => {
  globalThis.fetch = realFetch
  await new Promise((resolve) => server.close(resolve))
})

beforeEach(() => {
  telegramCalls = []
  telegramScenario = () => { throw new Error('no Telegram scenario set for this test') }
  process.env.TELEGRAM_LEAD_BOT_TOKEN = TOKEN
  store = [
    {
      id: IMG_A1, leadId: LEAD_A, telegramFileId: 'FILE_A1', telegramFileUniqueId: 'U_A1',
      fileUrl: 'https://api.telegram.org/file/bot' + TOKEN + '/photos/file_1.jpg',
      mimeType: 'image/jpeg', uploadedAt: new Date('2026-01-01T00:00:00Z'), status: 'uploaded', notes: null,
    },
    {
      id: IMG_B1, leadId: LEAD_B, telegramFileId: 'FILE_B1', telegramFileUniqueId: 'U_B1',
      fileUrl: 'https://api.telegram.org/file/bot' + TOKEN + '/photos/file_2.jpg',
      mimeType: 'image/jpeg', uploadedAt: new Date('2026-01-01T00:00:00Z'), status: 'uploaded', notes: null,
    },
  ]
})

function fileUrlFor(leadId, imageId) {
  return baseUrl + '/api/leads/' + leadId + '/skin-images/' + imageId + '/file'
}

async function getAuthed(url) {
  return realFetch(url, { headers: { cookie: sessionCookie } })
}

// Assertions that no secret-bearing data reached the client.
async function assertNoSecrets(res) {
  const headerText = JSON.stringify([...res.headers.entries()])
  assert.ok(!headerText.includes(TOKEN), 'token leaked in headers')
  assert.ok(!headerText.includes('api.telegram.org'), 'Telegram URL leaked in headers')
  const body = Buffer.from(await res.arrayBuffer())
  assert.ok(!body.toString('latin1').includes(TOKEN), 'token leaked in body')
  assert.ok(!body.toString('latin1').includes('api.telegram.org'), 'Telegram URL leaked in body')
  return body
}

// ── Authentication ────────────────────────────────────────────────────────────

test('unauthenticated photo request returns 401 and never calls Telegram', async () => {
  telegramScenario = scenario({ gf: telegramOk('photos/file_1.jpg'), dl: telegramDownload(JPEG_BYTES) })
  const res = await realFetch(fileUrlFor(LEAD_A, IMG_A1))
  assert.equal(res.status, 401)
  assert.equal(telegramCalls.length, 0)
  await assertNoSecrets(res)
})

test('unauthenticated list request still returns 401 (existing auth intact)', async () => {
  const res = await realFetch(baseUrl + '/api/leads/' + LEAD_A + '/skin-images')
  assert.equal(res.status, 401)
})

test('unauthenticated PATCH still returns 401 (existing auth intact)', async () => {
  const res = await realFetch(baseUrl + '/api/leads/' + LEAD_A + '/skin-images/' + IMG_A1, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ notes: 'x' }),
  })
  assert.equal(res.status, 401)
})

// ── Ownership / missing records ───────────────────────────────────────────────

test('missing image id returns 404 without calling Telegram', async () => {
  telegramScenario = scenario({ gf: telegramOk('photos/file_1.jpg'), dl: telegramDownload(JPEG_BYTES) })
  const res = await getAuthed(fileUrlFor(LEAD_A, 'does_not_exist'))
  assert.equal(res.status, 404)
  assert.equal(telegramCalls.length, 0)
  await assertNoSecrets(res)
})

test('image belonging to another lead is inaccessible (404, no Telegram call)', async () => {
  telegramScenario = scenario({ gf: telegramOk('photos/file_2.jpg'), dl: telegramDownload(JPEG_BYTES) })
  // IMG_B1 belongs to LEAD_B; request it under LEAD_A.
  const res = await getAuthed(fileUrlFor(LEAD_A, IMG_B1))
  assert.equal(res.status, 404)
  assert.equal(telegramCalls.length, 0)
  await assertNoSecrets(res)
})

test('record with null telegramFileId returns 404 without calling Telegram', async () => {
  store[0].telegramFileId = null
  telegramScenario = scenario({ gf: telegramOk('photos/file_1.jpg'), dl: telegramDownload(JPEG_BYTES) })
  const res = await getAuthed(fileUrlFor(LEAD_A, IMG_A1))
  assert.equal(res.status, 404)
  assert.equal(telegramCalls.length, 0)
})

// ── Successful retrieval ──────────────────────────────────────────────────────

test('successful retrieval streams JPEG bytes with private no-store headers', async () => {
  telegramScenario = scenario({
    gf: telegramOk('photos/file_1.jpg'),
    dl: telegramDownload(JPEG_BYTES),
  })
  const res = await getAuthed(fileUrlFor(LEAD_A, IMG_A1))
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('content-type'), 'image/jpeg')
  assert.equal(res.headers.get('cache-control'), 'private, no-store')
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
  const body = await assertNoSecrets(res.clone())
  assert.ok(body.equals(JPEG_BYTES), 'streamed bytes must equal the downloaded image')
})

test('getFile is called freshly on every request (no cached Telegram URL)', async () => {
  telegramScenario = scenario({ gf: telegramOk('photos/file_1.jpg'), dl: telegramDownload(JPEG_BYTES) })
  await (await getAuthed(fileUrlFor(LEAD_A, IMG_A1))).arrayBuffer()
  await (await getAuthed(fileUrlFor(LEAD_A, IMG_A1))).arrayBuffer()
  const getFileCalls = telegramCalls.filter((u) => u.includes('/getFile?'))
  assert.equal(getFileCalls.length, 2)
})

test('getFile is called with the stored telegramFileId', async () => {
  telegramScenario = scenario({ gf: telegramOk('photos/file_1.jpg'), dl: telegramDownload(JPEG_BYTES) })
  await (await getAuthed(fileUrlFor(LEAD_A, IMG_A1))).arrayBuffer()
  assert.ok(telegramCalls[0].includes('file_id=FILE_A1'))
})

test('PNG bytes are labelled image/png (not blindly JPEG)', async () => {
  telegramScenario = scenario({ gf: telegramOk('photos/file_1.png'), dl: telegramDownload(PNG_BYTES) })
  const res = await getAuthed(fileUrlFor(LEAD_A, IMG_A1))
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('content-type'), 'image/png')
  await res.arrayBuffer()
})

test('GIF bytes are labelled image/gif', async () => {
  telegramScenario = scenario({ gf: telegramOk('photos/file_1.gif'), dl: telegramDownload(GIF_BYTES) })
  const res = await getAuthed(fileUrlFor(LEAD_A, IMG_A1))
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('content-type'), 'image/gif')
  await res.arrayBuffer()
})

test('WEBP bytes are labelled image/webp', async () => {
  telegramScenario = scenario({ gf: telegramOk('photos/file_1.webp'), dl: telegramDownload(WEBP_BYTES) })
  const res = await getAuthed(fileUrlFor(LEAD_A, IMG_A1))
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('content-type'), 'image/webp')
  await res.arrayBuffer()
})

test('unrecognised bytes are refused (502), not served as an image', async () => {
  telegramScenario = scenario({ gf: telegramOk('documents/file_1.bin'), dl: telegramDownload(UNKNOWN_BYTES) })
  const res = await getAuthed(fileUrlFor(LEAD_A, IMG_A1))
  assert.equal(res.status, 502)
  const body = await assertNoSecrets(res)
  assert.ok(!body.equals(UNKNOWN_BYTES))
  assert.equal(JSON.parse(body.toString('utf8')).success, false)
})

// ── Telegram failures ─────────────────────────────────────────────────────────

test('getFile reporting the file is gone returns clean 404', async () => {
  telegramScenario = scenario({
    gf: new Response(JSON.stringify({ ok: false, error_code: 400, description: 'Bad Request: wrong file_id' }), { status: 400 }),
    dl: telegramDownload(JPEG_BYTES),
  })
  const res = await getAuthed(fileUrlFor(LEAD_A, IMG_A1))
  assert.equal(res.status, 404)
  const body = JSON.parse((await assertNoSecrets(res)).toString('utf8'))
  assert.equal(body.success, false)
  assert.equal(body.message, 'This photo is no longer available from Telegram')
})

test('getFile 500 from Telegram returns 502 clean error', async () => {
  telegramScenario = scenario({ gf: new Response('oops', { status: 500 }), dl: telegramDownload(JPEG_BYTES) })
  const res = await getAuthed(fileUrlFor(LEAD_A, IMG_A1))
  assert.equal(res.status, 502)
  await assertNoSecrets(res)
})

test('getFile 401 (rejected bot token) returns 503 config error, not a fake 404', async () => {
  telegramScenario = scenario({
    gf: new Response(JSON.stringify({ ok: false, error_code: 401, description: 'Unauthorized' }), { status: 401 }),
    dl: telegramDownload(JPEG_BYTES),
  })
  const res = await getAuthed(fileUrlFor(LEAD_A, IMG_A1))
  assert.equal(res.status, 503)
  assert.equal(telegramCalls.filter((u) => u.includes('/file/bot')).length, 0)
  await assertNoSecrets(res)
})

test('getFile 429 rate limit returns 502 clean error', async () => {
  telegramScenario = scenario({
    gf: new Response(JSON.stringify({ ok: false, description: 'Too Many Requests' }), { status: 429 }),
    dl: telegramDownload(JPEG_BYTES),
  })
  const res = await getAuthed(fileUrlFor(LEAD_A, IMG_A1))
  assert.equal(res.status, 502)
  await assertNoSecrets(res)
})

test('network failure reaching Telegram returns 502 and does not leak the token', async () => {
  telegramScenario = () => { throw new Error('connect failed for ' + TOKEN) }
  const res = await getAuthed(fileUrlFor(LEAD_A, IMG_A1))
  assert.equal(res.status, 502)
  await assertNoSecrets(res)
})

test('download returning 404 returns clean 404', async () => {
  telegramScenario = scenario({ gf: telegramOk('photos/file_1.jpg'), dl: telegramDownload(Buffer.from('gone'), 404) })
  const res = await getAuthed(fileUrlFor(LEAD_A, IMG_A1))
  assert.equal(res.status, 404)
  await assertNoSecrets(res)
})

test('download returning 500 returns 502', async () => {
  telegramScenario = scenario({ gf: telegramOk('photos/file_1.jpg'), dl: telegramDownload(Buffer.from('err'), 500) })
  const res = await getAuthed(fileUrlFor(LEAD_A, IMG_A1))
  assert.equal(res.status, 502)
  await assertNoSecrets(res)
})

test('empty download body returns 502', async () => {
  telegramScenario = scenario({ gf: telegramOk('photos/file_1.jpg'), dl: telegramDownload(Buffer.alloc(0)) })
  const res = await getAuthed(fileUrlFor(LEAD_A, IMG_A1))
  assert.equal(res.status, 502)
  await assertNoSecrets(res)
})

test('file larger than the Telegram 20MB cap is refused with 413', async () => {
  telegramScenario = scenario({
    gf: telegramOk('photos/file_1.jpg', { file_size: 21 * 1024 * 1024 }),
    dl: telegramDownload(JPEG_BYTES),
  })
  const res = await getAuthed(fileUrlFor(LEAD_A, IMG_A1))
  assert.equal(res.status, 413)
  assert.equal(telegramCalls.filter((u) => u.includes('/file/bot')).length, 0, 'must not download oversize file')
  await assertNoSecrets(res)
})

test('missing TELEGRAM_LEAD_BOT_TOKEN returns 503 without calling Telegram', async () => {
  const saved = process.env.TELEGRAM_LEAD_BOT_TOKEN
  delete process.env.TELEGRAM_LEAD_BOT_TOKEN
  try {
    const res = await getAuthed(fileUrlFor(LEAD_A, IMG_A1))
    assert.equal(res.status, 503)
    assert.equal(telegramCalls.length, 0)
    await assertNoSecrets(res)
  } finally {
    process.env.TELEGRAM_LEAD_BOT_TOKEN = saved
  }
})

// ── Admin list / PATCH responses no longer expose fileUrl ─────────────────────

test('list endpoint omits fileUrl and telegramFileId and leaks no token', async () => {
  const res = await getAuthed(baseUrl + '/api/leads/' + LEAD_A + '/skin-images')
  assert.equal(res.status, 200)
  const text = await res.text()
  const body = JSON.parse(text)
  assert.equal(body.images.length, 1)
  const img = body.images[0]
  assert.equal(img.id, IMG_A1)
  assert.ok(!('fileUrl' in img), 'fileUrl must not be returned')
  assert.ok(!('telegramFileId' in img), 'telegramFileId must not be returned')
  assert.ok(!text.includes(TOKEN))
  assert.ok(!text.includes('api.telegram.org'))
})

test('PATCH response omits fileUrl and telegramFileId and leaks no token', async () => {
  const res = await realFetch(baseUrl + '/api/leads/' + LEAD_A + '/skin-images/' + IMG_A1, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', cookie: sessionCookie },
    body: JSON.stringify({ notes: 'checked' }),
  })
  assert.equal(res.status, 200)
  const text = await res.text()
  const body = JSON.parse(text)
  assert.equal(body.image.notes, 'checked')
  assert.ok(!('fileUrl' in body.image))
  assert.ok(!('telegramFileId' in body.image))
  assert.ok(!text.includes(TOKEN))
  assert.ok(!text.includes('api.telegram.org'))
})

// ── Streaming size cap and response headers ───────────────────────────────────

const MB = 1024 * 1024
const CHUNK = 1 * MB
const LIMIT_CHUNKS = 20 // 20MB / 1MB

// Pull-based stream that yields `chunkBytes` per read. highWaterMark 0 means
// pull() runs only when the consumer reads, so `pulled` counts reads exactly.
// `totalChunks` ends the stream; Infinity models a hostile upstream.
// A runaway guard errors the stream instead of hanging if the cap is missing.
function countingStream({ chunkBytes = CHUNK, totalChunks = Infinity, firstChunk = null, errorAfter = null } = {}) {
  const stats = { pulled: 0, cancelled: false }
  const stream = new ReadableStream({
    pull(controller) {
      if (errorAfter !== null && stats.pulled === errorAfter) {
        controller.error(new Error('simulated upstream reset'))
        return
      }
      if (stats.pulled >= 200) {
        controller.error(new Error('runaway stream: size cap not enforced'))
        return
      }
      if (stats.pulled >= totalChunks) {
        controller.close()
        return
      }
      const chunk = Buffer.alloc(chunkBytes, 0x55)
      if (stats.pulled === 0 && firstChunk) firstChunk.copy(chunk)
      stats.pulled++
      controller.enqueue(new Uint8Array(chunk))
    },
    cancel() {
      stats.cancelled = true
    },
  }, { highWaterMark: 0 })
  return { stream, stats }
}

function streamingDownload(stream, headers = {}) {
  return new Response(stream, { status: 200, headers })
}

test('download with no Content-Length stops at 20MB, cancels upstream, and returns 413', async () => {
  const { stream, stats } = countingStream()
  telegramScenario = scenario({ gf: telegramOk('photos/file_1.jpg'), dl: streamingDownload(stream) })
  const res = await getAuthed(fileUrlFor(LEAD_A, IMG_A1))
  assert.equal(res.status, 413)
  assert.equal(stats.cancelled, true, 'upstream body must be cancelled')
  // 20 chunks fit within the limit; the 21st read is what exceeds it and stops the read.
  assert.equal(stats.pulled, LIMIT_CHUNKS + 1)
  await assertNoSecrets(res)
})

test('understated Content-Length does not bypass the 20MB cap', async () => {
  const { stream, stats } = countingStream()
  telegramScenario = scenario({
    gf: telegramOk('photos/file_1.jpg'),
    dl: streamingDownload(stream, { 'content-length': '1024' }),
  })
  const res = await getAuthed(fileUrlFor(LEAD_A, IMG_A1))
  assert.equal(res.status, 413)
  assert.equal(stats.cancelled, true)
  assert.equal(stats.pulled, LIMIT_CHUNKS + 1)
  await assertNoSecrets(res)
})

test('declared Content-Length above 20MB is rejected before any body is read', async () => {
  const { stream, stats } = countingStream()
  telegramScenario = scenario({
    gf: telegramOk('photos/file_1.jpg'),
    dl: streamingDownload(stream, { 'content-length': String(21 * MB) }),
  })
  const res = await getAuthed(fileUrlFor(LEAD_A, IMG_A1))
  assert.equal(res.status, 413)
  assert.equal(stats.pulled, 0, 'no body chunks should be read')
  assert.equal(stats.cancelled, true)
  await assertNoSecrets(res)
})

test('body of exactly 20MB is accepted and streamed intact', async () => {
  const { stream, stats } = countingStream({ totalChunks: LIMIT_CHUNKS, firstChunk: JPEG_BYTES })
  telegramScenario = scenario({ gf: telegramOk('photos/file_1.jpg'), dl: streamingDownload(stream) })
  const res = await getAuthed(fileUrlFor(LEAD_A, IMG_A1))
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('content-type'), 'image/jpeg')
  const body = Buffer.from(await res.arrayBuffer())
  assert.equal(body.length, LIMIT_CHUNKS * CHUNK)
  assert.ok(body.subarray(0, JPEG_BYTES.length).equals(JPEG_BYTES))
  assert.equal(stats.cancelled, false)
})

test('upstream stream error mid-download returns a clean 502', async () => {
  const { stream } = countingStream({ errorAfter: 2 })
  telegramScenario = scenario({ gf: telegramOk('photos/file_1.jpg'), dl: streamingDownload(stream) })
  const res = await getAuthed(fileUrlFor(LEAD_A, IMG_A1))
  assert.equal(res.status, 502)
  await assertNoSecrets(res)
})

test('successful proxy response carries CORP same-origin and a restrictive CSP', async () => {
  telegramScenario = scenario({ gf: telegramOk('photos/file_1.jpg'), dl: telegramDownload(JPEG_BYTES) })
  const res = await getAuthed(fileUrlFor(LEAD_A, IMG_A1))
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('cross-origin-resource-policy'), 'same-origin')
  const csp = res.headers.get('content-security-policy')
  assert.ok(csp && csp.includes("default-src 'none'"), 'CSP must default-deny')
  assert.ok(csp.includes("frame-ancestors 'none'"), 'CSP must forbid framing')
  await res.arrayBuffer()
})

// ── Unit: MIME sniffing ───────────────────────────────────────────────────────

test('sniffImageMime identifies supported formats and rejects others', () => {
  const { sniffImageMime } = require('../src/controllers/skinImageFileController')
  assert.equal(sniffImageMime(JPEG_BYTES), 'image/jpeg')
  assert.equal(sniffImageMime(PNG_BYTES), 'image/png')
  assert.equal(sniffImageMime(GIF_BYTES), 'image/gif')
  assert.equal(sniffImageMime(WEBP_BYTES), 'image/webp')
  assert.equal(sniffImageMime(UNKNOWN_BYTES), null)
  assert.equal(sniffImageMime(Buffer.from([0xff, 0xd8])), null, 'too short to trust')
  assert.equal(sniffImageMime(null), null)
})
