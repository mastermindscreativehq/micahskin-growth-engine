'use strict'

const path = require('path')
const { createFakePrisma } = require('./fakePrisma')

const src = (f) => path.join(__dirname, '..', '..', 'src', f)
const stub = (f, exports) => {
  const idp = require.resolve(src(f))
  require.cache[idp] = { id: idp, filename: idp, loaded: true, exports }
}

/** Installs the fake prisma + recording channel stubs. Call BEFORE requiring any service. */
function setup() {
  process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret'
  const prisma = createFakePrisma()
  const sent = { telegram: [], email: [], whatsapp: [], admin: [] }
  const behaviour = { telegram: { success: true }, email: { success: true }, whatsapp: { success: true }, admin: { success: true } }
  stub('lib/prisma.js', prisma)
  stub('services/telegramService.js', {
    sendTelegramToUser: async (chatId, text, token, extra) => { sent.telegram.push({ chatId, text, extra }); return behaviour.telegram },
    sendTelegramMessage: async (text, chatId) => { sent.admin.push({ text, chatId }); return behaviour.admin },
  })
  stub('services/emailService.js', { sendEmail: async (a) => { sent.email.push(a); return behaviour.email } })
  stub('services/whatsappService.js', { sendWhatsAppText: async (a) => { sent.whatsapp.push(a); return behaviour.whatsapp } })
  return { prisma, sent, behaviour, src }
}

module.exports = { setup }
