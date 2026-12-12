import { test } from 'node:test'
import assert from 'node:assert/strict'
import { initLines, estimateTotal, setQuantity, setRemoved, addProduct, hasChanges, buildSubmission } from '../src/lib/miniAppCart.js'

const items = [
  { baseItemId: 'I1', productId: 'a', name: 'A', imageUrl: null, unitPrice: 4500, quantity: 1 },
  { baseItemId: 'I2', productId: 'b', name: 'B', imageUrl: null, unitPrice: 3250, quantity: 2 },
]

test('multiple local edits recompute the total without any network call', () => {
  let l = initLines(items)
  assert.equal(estimateTotal(l), 11000)
  l = setQuantity(l, 'I2', 99, 10); assert.equal(l[1].quantity, 10)
  l = setQuantity(l, 'I2', 0, 10); assert.equal(l[1].quantity, 1)
  l = setRemoved(l, 'I1', true)
  l = addProduct(l, { id: 'c', name: 'C', price: 3000, imageUrl: null }, 20)
  assert.equal(estimateTotal(l), 3250 + 3000)
  assert.equal(hasChanges(l, items), true)
})

test('add is idempotent, re-adding a removed product restores it, and the item cap is enforced', () => {
  let l = initLines(items)
  l = addProduct(l, { id: 'c', name: 'C', price: 1, imageUrl: null }, 20)
  assert.equal(addProduct(l, { id: 'c', name: 'C', price: 1 }, 20), l)
  assert.equal(addProduct(l, { id: 'd', name: 'D', price: 1 }, 3), l)
  l = setRemoved(l, 'I1', true); l = addProduct(l, { id: 'a', name: 'A', price: 9999 }, 20)
  assert.equal(l.find((x) => x.key === 'I1').removed, false)
  assert.equal(l.find((x) => x.key === 'I1').unitPrice, 4500)
})

test('submission carries ids and quantities only — never prices or totals', () => {
  let l = initLines(items)
  l = setRemoved(l, 'I1', true); l = addProduct(l, { id: 'c', name: 'C', price: 3000 }, 20)
  const body = buildSubmission(l, ' 25000 ')
  assert.deepEqual(body, { items: [{ baseItemId: 'I2', quantity: 2 }, { productId: 'c', quantity: 1 }], budget: '25000' })
  assert.ok(!JSON.stringify(body).match(/price|total/i))
  assert.equal(buildSubmission(l, '').budget, null)
})

test('hasChanges is false for an untouched list', () => assert.equal(hasChanges(initLines(items), items), false))
