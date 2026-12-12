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

---

# Telegram Mini App editor + concern-aware eligibility (PR 3)

## What changed for customers
`🛍️ Adjust My Products` now opens a compact Telegram Mini App (`/miniapp/adjust?q=<quoteId>`, Vercel frontend) instead of the repeated-message button panel. All edits (quantities, removals, additions, budget) are local; the total updates instantly with no Telegram message; one **Submit changes** call; one confirmation message. If `MINIAPP_BASE_URL` is unset the old `aj:` callback flow is used as a fallback (now also concern-filtered).

## Eligibility (backend-enforced) — `services/productEligibilityService.js`
Source of truth: `SkincareProduct` + the lead's recorded `LeadSkinConcern` rows (`skinConcernService.getLeadConcerns`). Concern -> catalogue tag mapping is the existing `skinConcernTaxonomy` `productKeys`. A product is offered only if ALL hold:
- DB predicate: `isActive`, `reviewStatus = approved`, `price > 0`, availability not `unavailable`, stock not `out_of_stock`, `concernsSupported hasSome <keys>`, non-empty `keyIngredients`, non-null `description`, `confidenceScore` null or >= 0.5;
- existing `evaluateProduct()` safety rules (contraindications vs the customer's own text, skin type, sensitivity => `sensitivityFriendly`, pregnancy precautions).
No recorded concern, medical-only concerns, or an urgent/escalating concern => **no products offered** (same policy as the assessment matcher). Nothing is inferred from names. Products with concern tags but missing ingredients/description/confidence/price are withheld and listed for admins at `GET /api/products/catalogue-review`. `GET /api/products/eligible/:leadId` shows an admin exactly what a customer may add.
Listing is keyset-paginated (`cursor`, `limit` <= 50, DB batches of 100, bounded scan). Existing quote lines stay editable even if they are no longer "eligible"; only **added** products are checked.

## Mini App API (`/api/miniapp/adjust/:quoteId`)
Auth on every call: `Authorization: tma <initData>`. Server validates the Telegram HMAC (key = HMAC-SHA256("WebAppData", bot token)), `auth_date` freshness (default 1h, `MINIAPP_AUTH_MAX_AGE_SECONDS`), maps the Telegram user to their lead via `telegramChatId`, and checks quote ownership (other customers' quotes return 404). Per-user rate limit 60/min.
- `GET /` quote lines + limits; `GET /products` eligible products; `POST /submit` `{items:[{baseItemId|productId, quantity}], budget}` — **ids and quantities only**; prices/names are always recomputed from the quote/catalogue. Each added product is re-validated against the eligible set (422 otherwise). Submission goes through `submitRevision` -> `createCustomerRevisionQuote` (same supersede/payment-hold logic as before): new `pending_review` quote, original -> `superseded`, one customer confirmation, one admin alert, `FlowEventLog` (`channel: telegram_mini_app`). Nothing is approved or sent; `quote:approve` stays Super Admin only.

## Setup required (not done by this PR)
1. Vercel frontend deployed with this PR (route `/miniapp/adjust`; `/api/*` is already rewritten to Railway, so the Mini App calls are same-origin — no CORS change).
2. Railway env: `MINIAPP_BASE_URL=https://<vercel domain>` (https only). `TELEGRAM_LEAD_BOT_TOKEN` is already used for initData validation. Optional `MINIAPP_AUTH_MAX_AGE_SECONDS`.
3. BotFather: nothing mandatory — the inline `web_app` button needs no menu config. Optionally set the domain with `/setdomain`.
4. Catalogue: products need `keyIngredients`, `description`, concern tags, and `confidenceScore >= 0.5` to be offered. Use `/api/products/catalogue-review`.

## Not covered / proposed (needs approval, no migration run)
- Catalogue has no full INCI list or active concentrations field; `keyIngredients` + `contraindications` + admin `reviewStatus` are used as the verification proxy. Proposed optional migration: `fullIngredients Json?`, `ingredientsVerifiedAt/By`, and a GIN index on `concernsSupported`/`skinTypesSupported` for very large catalogues.
- Suitability is catalogue-tag based; no claim of clinical certainty or cure is made anywhere.
