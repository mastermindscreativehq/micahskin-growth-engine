'use strict'

// Telegram skin intake with inline buttons. Real controller + session state machine + callback service +
// concern service; only Prisma (in-memory), Telegram delivery and the diagnosis builder are fake.
const { test, beforeEach } = require('node:test')
const assert = require('node:assert/strict')
const { setup } = require('./helpers/setup')

const env = setup()
process.env.TELEGRAM_LEAD_BOT_TOKEN = 'test-token'
const apiCalls = []
global.fetch = async (url, init) => { apiCalls.push({ method: String(url).split('/').pop(), body: JSON.parse(init.body) }); return { ok: true, json: async () => ({}) } }
const diagnosed = []
const stubSvc = (f, exports) => { const id = require.resolve('../src/services/' + f); require.cache[id] = { id, filename: id, loaded: true, exports } }
stubSvc('monetizationScoringService.js', { scoreLeadMonetization: async () => {} })
stubSvc('diagnosisEngineService.js', { diagnoseLead: async (id) => { diagnosed.push(id) } })

let seq = 0
const match = (row, where = {}) => Object.entries(where).every(([k, v]) => row[k] === v)
const P = env.prisma
const rows = []
P.telegramSession = {
  rows,
  findUnique: async ({ where }) => { const r = rows.find((x) => match(x, where)); return r ? { ...r } : null },
  create: async ({ data }) => { const r = { id: 's' + ++seq, ...data }; rows.push(r); return { ...r } },
  update: async ({ where, data }) => { const r = rows.find((x) => match(x, where)); Object.assign(r, data); return { ...r } },
  upsert: async ({ where, create, update }) => { const r = rows.find((x) => match(x, where)); if (r) { Object.assign(r, update); return { ...r } } const n = { id: 's' + ++seq, ...create }; rows.push(n); return { ...n } },
}
const concerns = require('../src/services/skinConcernService')
const { handleLeadWebhook } = require('../src/controllers/telegramController')

const tick = () => new Promise((r) => setTimeout(r, 15))
const res = { sendStatus() {} }
let lead, chat
const cbData = (stageCode, opt, leadId = lead.id) => `in:${stageCode}:${opt}:${leadId}`
const tap = async (data, { chatId = chat, msgId = 7 } = {}) => { await handleLeadWebhook({ body: { callback_query: { id: 'q' + Math.random(), data, message: { message_id: msgId, chat: { id: chatId } } } } }, res); await tick() }
const type = async (text) => { await handleLeadWebhook({ body: { message: { chat: { id: chat }, text } } }, res); await tick() }
const last = () => [...env.sent.telegram].reverse().find((m) => m.chatId === chat)
const kb = () => last().extra.reply_markup.inline_keyboard.flat()
const find = (re) => kb().find((b) => re.test(b.text))
const session = () => rows.find((r) => r.userId === chat)
const L = () => P.lead.rows.find((l) => l.id === lead.id)
const sessionAt = (stage, data = {}) => { rows.length = 0; rows.push({ id: 's0', userId: chat, stage, data, completed: false }) }
const edits = () => apiCalls.filter((c) => c.method === 'editMessageText')

beforeEach(async () => {
  env.sent.telegram.length = 0; apiCalls.length = 0; diagnosed.length = 0; rows.length = 0
  P.lead.rows.length = 0; P.flowEventLog.rows.length = 0; P.leadSkinConcern.rows.length = 0
  await concerns.syncTaxonomy()
  chat = 'chat' + ++seq
  lead = await P.lead.create({ data: { fullName: 'Ada Bee', telegramChatId: chat, status: 'new', telegramStage: 'connected' } })
  sessionAt('ASK_GOAL')
})

test('/start lead_<id> sends the concern question with inline buttons incl. Other and Done', async () => {
  rows.length = 0
  await type(`/start lead_${lead.id}`)
  const m = last()
  assert.match(m.text, /skin concerns/i)
  const texts = m.extra.reply_markup.inline_keyboard.flat().map((b) => b.text)
  assert.ok(texts.includes('Acne') && texts.includes('Other / Type my answer') && texts.includes('Done ✔'))
  for (const b of m.extra.reply_markup.inline_keyboard.flat()) assert.ok(Buffer.byteLength(b.callback_data) <= 64, b.callback_data)
})

test('multi-select concerns: toggle, Done saves labels, concern rows, first tapped is primary', async () => {
  await type(`/start lead_${lead.id}`)
  const idx = (re) => Number(find(re).callback_data.split(':')[2])
  await tap(find(/^Melasma/).callback_data)
  await tap(find(/^Acne/).callback_data)
  await tap(find(/^Dryness/).callback_data)
  await tap(cbData('g', idx(/Dryness/))) // toggle off
  assert.deepEqual(session().data.goalSel.length, 2)
  await tap(cbData('d', 0))
  assert.equal(session().stage, 'ASK_SKIN_TYPE')
  assert.equal(session().data.goal, 'Melasma, Acne')
  assert.deepEqual(session().data.goalSlugs, ['melasma', 'acne'])
  for (const code of ['s', 'p', 'v', 'b', 'r']) await tap(cbData(code, 0)) // concerns are stored when the last question is answered
  const rowsC = concerns.summarizeConcerns(await concerns.getLeadConcerns(lead.id))
  assert.deepEqual(rowsC.map((c) => c.name).sort(), ['Acne', 'Melasma'])
  assert.equal(rowsC.find((c) => c.isPrimary).name, 'Melasma')
  assert.ok(edits().length >= 1) // answered question edited in place
})

test('Done with nothing selected does not advance; free text still works (alone or with taps)', async () => {
  await tap(cbData('d', 0))
  assert.equal(session().stage, 'ASK_GOAL')
  await tap(cbData('g', 0)) // Acne
  await type('also my knuckles are darker')
  assert.equal(session().stage, 'ASK_SKIN_TYPE')
  assert.match(session().data.goal, /^Acne, also my knuckles/)
  sessionAt('ASK_GOAL'); P.leadSkinConcern.rows.length = 0
  await type('dark spots and acne')
  assert.equal(session().data.goal, 'dark spots and acne')
})

const FLOW = [['ASK_SKIN_TYPE', 's', 'Oily', 'skinType'], ['ASK_PRODUCTS', 'p', 'Nothing right now', 'products'],
  ['ASK_SENSITIVITY', 'v', 'Sometimes', 'sensitivity'], ['ASK_BUDGET', 'b', 'Mid-range', 'budget'], ['ASK_ROUTINE_LEVEL', 'r', 'Balanced', 'routine']]

test('full intake via taps: answers saved on the lead, photo step and SKIP unchanged', async () => {
  sessionAt('ASK_GOAL')
  await tap(cbData('g', 0)); await tap(cbData('d', 0))
  for (const [stage, code, label] of FLOW) {
    assert.equal(session().stage, stage)
    const opt = find(new RegExp('^' + label.replace(/[-/]/g, '.'))).callback_data
    await tap(opt)
  }
  assert.equal(session().stage, 'ASK_IMAGE')
  const l = L()
  assert.equal(l.telegramSkinType, 'Oily'); assert.equal(l.telegramSensitivity, 'Sometimes')
  assert.equal(l.telegramRoutineLevel, 'Balanced'); assert.equal(l.telegramRoutineGoal, 'Acne')
  assert.equal(l.telegramStage, 'awaiting_images')
  assert.match(last().text, /SKIP/)
  await type('SKIP')
  assert.equal(L().telegramStage, 'intake_complete'); assert.equal(L().imageUploadStatus, 'skipped')
  assert.deepEqual(diagnosed, [lead.id])
})

test('every question offers Other / Type my answer; Other keeps the stage and typing is saved verbatim', async () => {
  for (const [stage, code] of [['ASK_SKIN_TYPE', 's'], ['ASK_SENSITIVITY', 'v'], ['ASK_ROUTINE_LEVEL', 'r'], ['ASK_PRODUCTS', 'p'], ['ASK_BUDGET', 'b']]) {
    sessionAt(stage)
    await tap(cbData(code, 'o'))
    assert.equal(session().stage, stage)
    assert.match(edits().at(-1).body.text, /type your answer/i)
  }
  sessionAt('ASK_SKIN_TYPE')
  await type('Oily T-zone, dry cheeks')
  assert.equal(session().data.skinType, 'Oily T-zone, dry cheeks')
  assert.equal(session().stage, 'ASK_PRODUCTS')
})

test('typed answers to later questions still work and reach the same lead fields', async () => {
  sessionAt('ASK_SKIN_TYPE', { goal: 'acne' })
  for (const t of ['dry', 'cerave', 'yes', 'cheap', 'simple']) await type(t)
  assert.equal(L().telegramSkinType, 'dry'); assert.equal(L().telegramRoutineLevel, 'simple')
  assert.equal(session().stage, 'ASK_IMAGE')
})

test('cross-lead and cross-chat callbacks are rejected and change nothing', async () => {
  const other = await P.lead.create({ data: { fullName: 'Other', telegramChatId: 'victim', status: 'new' } })
  sessionAt('ASK_SKIN_TYPE', { goal: 'acne' })
  rows.push({ id: 'sv', userId: 'victim', stage: 'ASK_SKIN_TYPE', data: {}, completed: false })
  await tap(cbData('s', 0, other.id)) // my chat, someone else's lead id
  await tap(cbData('s', 0, lead.id), { chatId: 'victim' }) // someone else's chat, my lead id
  await tap(cbData('s', 0, 'nonexistent'))
  assert.equal(session().stage, 'ASK_SKIN_TYPE')
  assert.equal(rows.find((r) => r.userId === 'victim').stage, 'ASK_SKIN_TYPE')
  assert.equal(env.sent.telegram.length, 0)
  assert.ok(!edits().length)
})

test('duplicate / stale taps are ignored: no double answer, no extra message', async () => {
  sessionAt('ASK_SKIN_TYPE', { goal: 'acne' })
  const oily = cbData('s', 0)
  await tap(oily)
  const sent = env.sent.telegram.length
  await tap(oily); await tap(cbData('s', 2)) // double tap + other button on the old keyboard
  assert.equal(env.sent.telegram.length, sent)
  assert.equal(session().data.skinType, 'Oily')
  assert.equal(session().stage, 'ASK_PRODUCTS')
  assert.ok(apiCalls.some((c) => c.method === 'editMessageReplyMarkup')) // stale keyboard removed
})

test('concurrent taps on the same question answer once', async () => {
  sessionAt('ASK_SKIN_TYPE', { goal: 'acne' })
  const body = (d) => ({ body: { callback_query: { id: d, data: d, message: { message_id: 1, chat: { id: chat } } } } })
  await Promise.all([handleLeadWebhook(body(cbData('s', 0)), res), handleLeadWebhook(body(cbData('s', 1)), res)])
  await tick()
  assert.equal(env.sent.telegram.filter((m) => /products are you currently using/i.test(m.text)).length, 1)
})

test('out-of-range option and unknown codes are ignored', async () => {
  sessionAt('ASK_SKIN_TYPE', { goal: 'acne' })
  await tap(cbData('s', 99)); await tap(cbData('z', 0)); await tap(`in:s:0`)
  assert.equal(session().stage, 'ASK_SKIN_TYPE')
})

test('restart and re-answer keep earlier answers in the audit log', async () => {
  sessionAt('ASK_BUDGET', { goal: 'acne', skinType: 'Oily', products: 'none' })
  await type(`/start lead_${lead.id}`)
  assert.equal(session().stage, 'ASK_GOAL')
  const ev = P.flowEventLog.rows.find((e) => e.eventType === 'intake_restarted')
  assert.deepEqual(ev.metadata.answers, { goal: 'acne', skinType: 'Oily', products: 'none' })
  // completing twice: the first run's lead answers are audited when replaced
  P.lead.rows.find((l) => l.id === lead.id).telegramSkinType = 'Dry'
  sessionAt('ASK_ROUTINE_LEVEL', { goal: 'acne', skinType: 'Oily' })
  await tap(cbData('r', 0))
  assert.equal(L().telegramSkinType, 'Oily')
  assert.equal(P.flowEventLog.rows.find((e) => e.eventType === 'intake_answers_replaced').metadata.previous.skinType, 'Dry')
})
