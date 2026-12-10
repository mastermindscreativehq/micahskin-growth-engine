// Focused frontend tests for the skin-photo proxy change.
// Run with: npm test  (node --test)
//
// No DOM/jsdom is installed, so the real components and API module are loaded through
// Vite's SSR loader and rendered with react-dom/server. Effects do not run during SSR,
// so these tests cover markup and the API helper, not interactive behaviour.

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const here = path.dirname(fileURLToPath(import.meta.url))
const frontendDir = path.resolve(here, '..')
const require = createRequire(path.join(frontendDir, 'package.json'))

const TELEGRAM_TOKEN = '123456:SECRET_TOKEN_SHOULD_NEVER_RENDER'
const LEGACY_FILE_URL = 'https://api.telegram.org/file/bot' + TELEGRAM_TOKEN + '/photos/file_9.jpg'

let vite
let SkinImageCard
let api
let renderToStaticMarkup
let React

before(async () => {
  const { createServer } = await import('vite')
  vite = await createServer({
    root: frontendDir,
    configFile: path.join(frontendDir, 'vite.config.js'),
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
    logLevel: 'silent',
    optimizeDeps: { noDiscovery: true, include: [] },
  })
  const panel = await vite.ssrLoadModule('/src/components/SkinImagesPanel.jsx')
  SkinImageCard = panel.SkinImageCard
  api = await vite.ssrLoadModule('/src/api/index.js')
  renderToStaticMarkup = require('react-dom/server').renderToStaticMarkup
  React = require('react')
})

after(async () => {
  if (vite) await vite.close()
})

function renderCard(img) {
  return renderToStaticMarkup(
    React.createElement(SkinImageCard, {
      leadId: 'lead_1',
      img,
      index: 0,
      noteValue: '',
      isEditing: false,
      isSaving: false,
      onNoteChange: () => {},
      onMarkReviewed: () => {},
      onSaveNote: () => {},
    })
  )
}

const baseImg = {
  id: 'img_1',
  status: 'uploaded',
  notes: null,
  uploadedAt: '2026-01-01T00:00:00.000Z',
}

// ── Old token-bearing Telegram URL is never rendered ──────────────────────────

test('card does not render the legacy Telegram fileUrl even when the record carries one', () => {
  const html = renderCard({ ...baseImg, fileUrl: LEGACY_FILE_URL })
  assert.ok(!html.includes('api.telegram.org'), 'Telegram host must not appear in markup')
  assert.ok(!html.includes(TELEGRAM_TOKEN), 'bot token must not appear in markup')
  assert.ok(!html.includes('/file/bot'), 'Telegram download path must not appear in markup')
})

test('card renders no anchor/link that could navigate to a photo URL', () => {
  const html = renderCard({ ...baseImg, fileUrl: LEGACY_FILE_URL })
  assert.ok(!/<a\s/i.test(html), 'no <a> element should be rendered for the photo')
  assert.ok(!/href=/i.test(html), 'no href should be rendered for the photo')
})

test('View photo is a button (authenticated fetch), shown whether or not fileUrl exists', () => {
  const withUrl = renderCard({ ...baseImg, fileUrl: LEGACY_FILE_URL })
  const withoutUrl = renderCard({ ...baseImg, fileUrl: null })
  for (const html of [withUrl, withoutUrl]) {
    assert.ok(html.includes('View photo'), 'View photo control must be present')
    assert.ok(/<button[^>]*type="button"/.test(html), 'View photo must be a button')
    assert.ok(!html.includes('URL unavailable'), 'old "URL unavailable" branch must be gone')
  }
})

test('SkinImagesPanel source no longer references fileUrl', () => {
  const src = fs.readFileSync(path.join(frontendDir, 'src', 'components', 'SkinImagesPanel.jsx'), 'utf8')
  assert.ok(!src.includes('fileUrl'), 'fileUrl must not be used by the panel')
  assert.ok(src.includes('fetchSkinImageFile'), 'panel must fetch via the authenticated helper')
})

// ── API helper: authenticated, credentialed, error-safe ───────────────────────

test('fetchSkinImageFile calls the proxy endpoint with credentials and returns a Blob', async () => {
  const realFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, opts) => {
    calls.push({ url: String(url), opts })
    return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), { status: 200, headers: { 'content-type': 'image/jpeg' } })
  }
  try {
    const blob = await api.fetchSkinImageFile('lead 1', 'img/1')
    assert.equal(calls.length, 1)
    assert.ok(calls[0].url.endsWith('/api/leads/lead%201/skin-images/img%2F1/file'), 'encoded proxy path expected')
    assert.equal(calls[0].opts.credentials, 'include')
    assert.ok(!calls[0].url.includes('api.telegram.org'))
    assert.ok(blob instanceof Blob)
    assert.equal(blob.size, 4)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('fetchSkinImageFile uses the default CORS mode, so Cross-Origin-Resource-Policy does not block it', async () => {
  const realFetch = globalThis.fetch
  let seenOpts = null
  globalThis.fetch = async (_url, opts) => {
    seenOpts = opts
    return new Response(new Uint8Array([0xff, 0xd8, 0xff]), { status: 200, headers: { 'content-type': 'image/jpeg' } })
  }
  try {
    await api.fetchSkinImageFile('lead_1', 'img_1')
    // CORP is only enforced for no-cors requests. An explicit mode would change that.
    assert.equal(seenOpts.mode, undefined, 'must not override fetch mode')
    assert.equal(seenOpts.credentials, 'include')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('fetchSkinImageFile surfaces the server message on failure without exposing Telegram details', async () => {
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(
    JSON.stringify({ success: false, message: 'This photo is no longer available from Telegram' }),
    { status: 404, headers: { 'content-type': 'application/json' } }
  )
  try {
    await assert.rejects(
      () => api.fetchSkinImageFile('lead_1', 'img_1'),
      (err) => {
        assert.equal(err.message, 'This photo is no longer available from Telegram')
        assert.ok(!err.message.includes(TELEGRAM_TOKEN))
        return true
      }
    )
  } finally {
    globalThis.fetch = realFetch
  }
})

test('fetchSkinImageFile dispatches session:expired on 401', async () => {
  const realFetch = globalThis.fetch
  const realWindow = globalThis.window
  let expired = false
  globalThis.window = {
    dispatchEvent: (evt) => { if (evt.type === 'session:expired') expired = true; return true },
  }
  globalThis.CustomEvent = class { constructor(type) { this.type = type } }
  globalThis.fetch = async () => new Response(JSON.stringify({ success: false, message: 'Unauthorised' }), { status: 401 })
  try {
    await assert.rejects(() => api.fetchSkinImageFile('lead_1', 'img_1'))
    assert.equal(expired, true)
  } finally {
    globalThis.fetch = realFetch
    globalThis.window = realWindow
    delete globalThis.CustomEvent
  }
})
