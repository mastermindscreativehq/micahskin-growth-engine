# Customer product adjustment (Telegram "Adjust My Products")

## Flow
- Every quote sent via `sendDiagnosisAndQuote` carries a `🛍️ Adjust My Products` button (`aj:o:<quoteId>`).
- The customer edits a private draft (`TelegramSession`, `userId = adj:<leadId>`): remove, quantity 1-10, add active catalogue products, budget.
- **Submit Changes to Admin** creates a NEW `pending_review` ProductQuote (notes marker `[customer-revision of:<id> budget:<n|none>]`) and sets the original unpaid quote to `superseded`.
- Super Admin edits, approves and sends the revision with the existing quote editor (`quote:approve` is Super Admin only).
- Super Admin can **Restore Original Quote** (`POST /api/products/quotes/:revisionId/restore-original`) while the revision is unsent and unpaid.

## Payment protection
- Paystack cannot cancel an initialised transaction, so the old link stays live at the provider.
- A charge on a `superseded` quote is recorded as `PaymentTransaction.status = 'held_superseded'` (not counted as revenue), creates no fulfilment order and marks nothing paid. Admin is alerted to reconcile.
- Restore is refused if the original is paid or has a held payment.

## Known remaining races (no DB constraint; future improvement)
1. **Two different sent quotes for one lead.** "One pending revision per lead" is a read-then-write check. Duplicate submits of the same quote are safe (atomic claims), but simultaneous submits against two different sent quotes of the same lead could both pass. Fix: partial unique index on `product_quotes(leadId)` where `status = 'pending_review'` and notes start with `[customer-revision` (needs a migration).
2. **Send vs restore.** A send already in flight can deliver its Telegram message just as a restore cancels the revision. The restore wins the status; the customer may have received a revised quote that is now cancelled. Fix: take the status claim before the Telegram send and release it on failure.
3. Restoring does not message the customer; admin informs them manually.
