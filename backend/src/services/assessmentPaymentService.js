'use strict'

/**
 * assessmentPaymentService.js
 *
 * LEGACY: the ₦10,000 Telegram assessment payment gate has been removed —
 * diagnosis is now free and runs directly at intake completion. This file only
 * keeps the Paystack webhook handler so payment links ALREADY sent to leads
 * (metadata.type === 'skin_assessment') are still verified, recorded and
 * honored. Delete once no such links can still be outstanding.
 */

const https = require('https')
const prisma = require('../lib/prisma')
const { diagnoseLead } = require('./diagnosisEngineService')
const { sendTelegramToUser } = require('./telegramService')
const { logFunnelEvent } = require('./funnelEventService')
const {
  ASSESSMENT_FEE_NGN,
  ASSESSMENT_PAYMENT_TYPE,
  ASSESSMENT_CURRENCY,
} = require('../config/assessmentConfig')

const LEAD_BOT_TOKEN = process.env.TELEGRAM_LEAD_BOT_TOKEN

// ── Paystack helper ──

function paystackGet(path) {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: 'api.paystack.co',
      port: 443,
      path,
      method: 'GET',
      headers: { Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}` },
    }
    const req = https.request(options, (res) => {
      let raw = ''
      res.on('data', chunk => { raw += chunk })
      res.on('end', () => {
        try { resolve(JSON.parse(raw)) } catch (e) { reject(e) }
      })
    })
    req.on('error', reject)
    req.end()
  })
}

// ── Webhook handler — resumes the existing pipeline after verified payment ──

/**
 * Called from paystackController.js's webhook when metadata.type === 'skin_assessment'.
 * On verified success, calls the EXISTING diagnoseLead(leadId) — unchanged —
 * which resumes the pipeline exactly where it already was (actionEngineService.js's
 * existing 60s poller takes over delivery from there, with no changes to it).
 *
 * @param {object} event  Paystack webhook event (event.data.{reference,amount,currency,metadata,...})
 */
async function handleAssessmentPaymentWebhook(event) {
  const { reference, channel, metadata, paid_at } = event.data || {}
  const { leadId } = metadata || {}

  console.log(`[AssessmentPaymentWebhook] received | ref=${reference} leadId=${leadId}`)

  if (!leadId) {
    console.error('[AssessmentPaymentWebhook] missing leadId in metadata', metadata)
    return
  }

  // Idempotency — reference-based guard (same pattern as handleProductQuotePayment)
  const existingTx = await prisma.paymentTransaction.findUnique({ where: { paystackReference: reference } })
  if (existingTx) {
    console.log(`[AssessmentPaymentWebhook] already_processed | ref=${reference}`)
    return
  }

  // Verify with Paystack directly — never trust the webhook payload's own claim alone
  const verify = await paystackGet(`/transaction/verify/${encodeURIComponent(reference)}`)
  if (!verify.status || verify.data?.status !== 'success') {
    console.error(`[AssessmentPaymentWebhook] verification failed | ref=${reference} status=${verify.data?.status}`)
    return
  }

  const verifiedAmountNgn = (verify.data.amount ?? 0) / 100
  const verifiedCurrency = verify.data.currency

  if (verifiedCurrency !== ASSESSMENT_CURRENCY) {
    console.error(`[AssessmentPaymentWebhook] currency mismatch | ref=${reference} currency=${verifiedCurrency}`)
    return
  }
  if (Math.abs(verifiedAmountNgn - ASSESSMENT_FEE_NGN) > 0.5) {
    console.error(`[AssessmentPaymentWebhook] amount mismatch | ref=${reference} paid=₦${verifiedAmountNgn} expected=₦${ASSESSMENT_FEE_NGN}`)
    return
  }

  const lead = await prisma.lead.findUnique({ where: { id: leadId } })
  if (!lead) {
    console.error(`[AssessmentPaymentWebhook] lead not found | leadId=${leadId}`)
    return
  }

  // Ownership/context + replay guard: only a lead currently awaiting THIS payment
  // can be unlocked by it. Once unlocked, telegramStage moves off this value, so
  // a duplicate/late webhook for an already-progressed lead is a safe no-op.
  if (lead.telegramStage !== 'awaiting_assessment_payment') {
    console.log(`[AssessmentPaymentWebhook] lead not awaiting payment (stage=${lead.telegramStage}) — ignoring | leadId=${leadId} ref=${reference}`)
    return
  }

  const paidAt = paid_at ? new Date(paid_at) : new Date()

  await prisma.paymentTransaction.create({
    data: {
      leadId,
      type: ASSESSMENT_PAYMENT_TYPE,
      paystackReference: reference,
      amount: verifiedAmountNgn,
      currency: verifiedCurrency,
      status: 'success',
      channel: channel || null,
      paidAt,
      rawPayload: event.data,
    },
  })

  await prisma.lead.update({
    where: { id: leadId },
    data: { telegramStage: 'intake_complete' },
  })

  console.log(`[AssessmentPaymentWebhook] paid | leadId=${leadId} amount=₦${verifiedAmountNgn} ref=${reference}`)

  logFunnelEvent({
    eventType: 'assessment_payment_success',
    leadId,
    value: verifiedAmountNgn,
  }).catch(() => {})

  if (lead.telegramChatId) {
    await sendTelegramToUser(
      lead.telegramChatId,
      "Payment confirmed ✅\n\nWe're preparing your personalized skin assessment now — it will arrive here shortly.",
      LEAD_BOT_TOKEN
    ).catch(() => {})
  }

  // Resume the EXISTING diagnosis pipeline — unchanged function, unchanged behavior.
  setImmediate(() => {
    diagnoseLead(leadId).catch((err) =>
      console.error(`[AssessmentPaymentWebhook] diagnoseLead failed | leadId=${leadId}:`, err.message)
    )
  })
}

module.exports = { handleAssessmentPaymentWebhook }
