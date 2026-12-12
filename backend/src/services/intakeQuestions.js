'use strict'

/**
 * Telegram skin-intake question definitions (prompt + tap options).
 *
 * Every question still accepts a typed answer; "Other / Type my answer" is always the last
 * option and only tells the customer to type. Tap answers are saved as their LABEL text, so the
 * stored lead fields (telegramSkinType, telegramSensitivity, ...) look the same as typed ones.
 *
 * Callback data (<= 64 bytes): in:<code>:<opt>:<leadId|x>
 *   code  = question (g goal toggle, d goal done, s skin type, p products, v sensitivity, b budget, r routine)
 *   opt   = option index, or "o" for Other
 */

const OTHER_LABEL = 'Other / Type my answer'

const QUESTIONS = {
  ASK_GOAL: {
    code: 'g', field: 'goal', multi: true, label: 'Skin concerns',
    prompt: 'What skin concerns would you like help with? Tap all that apply, then press Done — the first one you tap is your main concern. Or just type it in your own words. Not sure? Say "not sure".',
    options: [
      { label: 'Acne', slug: 'acne' },
      { label: 'Dark spots', slug: 'dark_spots' },
      { label: 'Hyperpigmentation', slug: 'hyperpigmentation' },
      { label: 'Melasma', slug: 'melasma' },
      { label: 'Dryness', slug: 'dryness' },
      { label: 'Sensitive skin', slug: 'skin_sensitivity' },
      { label: 'Eczema', slug: 'eczema' },
      { label: 'Uneven texture', slug: 'uneven_texture' },
      { label: 'Scarring', slug: 'scarring' },
      { label: 'Stretch marks', slug: 'stretch_marks' },
      { label: 'Ageing', slug: 'ageing' },
    ],
  },
  ASK_SKIN_TYPE: {
    code: 's', field: 'skinType', label: 'Skin type',
    prompt: 'How would you describe your skin type?',
    options: ['Oily', 'Dry', 'Combination', 'Normal', 'Sensitive'].map((label) => ({ label })),
  },
  ASK_PRODUCTS: {
    code: 'p', field: 'products', label: 'Current products',
    prompt: 'What products are you currently using?',
    options: ['Nothing right now', 'Just cleanser & moisturiser', 'A full routine'].map((label) => ({ label })),
  },
  ASK_SENSITIVITY: {
    code: 'v', field: 'sensitivity', label: 'Reacts easily to products',
    prompt: 'Does your skin react easily to skincare products?',
    options: ['Yes', 'No', 'Sometimes', 'Not sure'].map((label) => ({ label })),
  },
  ASK_BUDGET: {
    code: 'b', field: 'budget', label: 'Routine budget',
    prompt: 'Are you looking for a budget, mid-range, or premium routine?',
    options: ['Budget', 'Mid-range', 'Premium'].map((label) => ({ label })),
  },
  ASK_ROUTINE_LEVEL: {
    code: 'r', field: 'routine', label: 'Routine type',
    prompt: 'What type of skincare routine would you prefer?',
    options: ['Simple', 'Balanced', 'Complete'].map((label) => ({ label })),
  },
}

const STAGE_BY_CODE = Object.fromEntries(Object.entries(QUESTIONS).map(([stage, q]) => [q.code, stage]))

/**
 * Inline keyboard for a stage. `selected` = chosen option indexes (multi-select questions only).
 * Returns null when the stage has no buttons.
 */
function buildKeyboard(stage, leadId, selected = []) {
  const q = QUESTIONS[stage]
  if (!q) return null
  const lid = leadId || 'x'
  const btn = (text, data) => ({ text, callback_data: data })
  const opts = q.options.map((o, i) =>
    btn(q.multi && selected.includes(i) ? `✅ ${o.label}` : o.label, `in:${q.code}:${i}:${lid}`))
  const rows = []
  for (let i = 0; i < opts.length; i += 2) rows.push(opts.slice(i, i + 2))
  const tail = [btn(OTHER_LABEL, `in:${q.code}:o:${lid}`)]
  if (q.multi) tail.push(btn('Done ✔', `in:d:0:${lid}`))
  rows.push(tail)
  return { inline_keyboard: rows }
}

/** Reply object for a stage: { text, replyMarkup } (the controller passes replyMarkup to Telegram). */
function questionReply(stage, leadId, selected = []) {
  const q = QUESTIONS[stage]
  if (!q) return null
  return { text: `<b>${q.prompt}</b>`, replyMarkup: buildKeyboard(stage, leadId, selected) }
}

module.exports = { QUESTIONS, STAGE_BY_CODE, OTHER_LABEL, buildKeyboard, questionReply }
