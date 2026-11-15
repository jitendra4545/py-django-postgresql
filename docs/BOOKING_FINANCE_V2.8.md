# Booking finance changes — v2.8.0

This release uses the attached release-v6.zip (package version 2.6.2) as its baseline, retains the previously delivered insurance and password-reset corrections, and applies the latest requested tax policy. It supersedes the older base-only policy and the v2.7.0 policy that included rental insurance in VAT. No schema migrations are needed. All legacy records and existing API keys are retained; the new `allocation` field is additive.

## Tax and rounding

`src/services/booking-totals.js` exports the shared helper used by quote calculation, coupon recalculation, new customer charges, and breakdown verification:

```js
calculateBookingTotals(base, addOns, insurance, taxRate, {
  additionalFees: 0, additionalCharges: 0, discount: 0, currency: 'CHF'
});
```

Taxable base is `max(0, base + addOns + additionalFees + additionalCharges - discount)`. Insurance stays in the payable subtotal but never in the VAT base. Discounts reduce taxable charges first; any remainder reduces insurance. All configured service add-ons are taxable under this policy, regardless of older option flags. The booking's service/country rates come from `tax_surecharges`. VAT keeps the existing CHF 0.05 / EUR 0.01 rounding; each native cost detail keeps whole-currency final rounding. All arithmetic uses Decimal, not floating-point sums.

Example: base 100 + extras 20 + fees 10 + waiting 5 + insurance 50 at 10% gives taxable base 135, VAT 13.50, subtotal 185 and payable 199 after existing whole-currency rounding. Raising insurance alone does not raise VAT.

Expired or old-policy quote snapshots are rejected with `QUOTE_STALE`; request a fresh quote. Existing paid or unpaid native reservations are shown at their recorded prices, never silently repriced. Newly created charges use the saved rate of the chosen original leg; if no saved rate exists, they use the current configured service/country rate. Select `reservationDetailsId` for different-country/rate bookings. A saved 0% rate remains 0%. Historical records that do not match the latest policy are labelled `RECORDED`.

The separate Laravel backend is not contained in these attachments. Its earlier native pricing service includes rental insurance in VAT. Deploying these Node and web-console changes does not update that PHP service; apply this same exclusion there if the live Laravel website must follow this new policy. The attached frontend is the standalone API console, not the Laravel website or a React Native project.

## Endpoints

All paths below use `/api/v1`. Pass `Authorization: Bearer <access JWT>`. The backend derives the chauffeur ID from the JWT; it never accepts a caller-selected chauffeur ID.

| Method and path | Role and purpose |
| --- | --- |
| `POST /chauffeur/assignments/:assignmentId/expenses` | Existing chauffeur submission; creates `SUBMITTED` |
| `GET /chauffeur/expenses/status` | Chauffeur's own submitted expense history |
| `GET /operations/expenses` | Admin/Staff paginated review list |
| `GET /operations/expenses/:expenseId` | Admin/Staff expense details |
| `PATCH /operations/expenses/:expenseId` | Admin/Staff approve, reject or mark reimbursed |
| `POST /operations/bookings/:reservationId/customer-charges` | Admin explicitly adds a customer-billable charge |
| `GET /bookings/:reservationId/additional-charges` | Authorized Client/Agent/Admin/Staff charge and payment breakdown |
| `GET /bookings/:reservationId/payment-breakdown` | Existing breakdown, now also includes allocation |
| `GET /operations/bookings/:reservationId` | Admin/Staff booking, payment breakdown and expense list |
| `GET /operations/workspace?view=booking&reservationId=123` | Existing admin workspace now includes paymentBreakdown |

Expense list filters: `status=PENDING|SUBMITTED|APPROVED|REJECTED|REIMBURSED`, `reservationId`, `assignmentId`, `page`, `perPage` (maximum 100). Status input is case-insensitive. `PENDING` matches the stored `SUBMITTED` status. Responses retain the exact stored `status` and include `statusLabel` for display. Submitted drivers keep access to their own expense history after a trip/reassignment. Other drivers cannot access it.

```http
PATCH /api/v1/operations/expenses/11
Content-Type: application/json

{"status":"APPROVED","reviewNote":"Receipt verified"}
```

Allowed transitions are `SUBMITTED -> APPROVED|REJECTED` and `APPROVED -> REIMBURSED`. Identical retries do not repeat notifications. Invalid reversals return 409. Review, reviewer ID, timestamp and an activity-log entry commit together. `REIMBURSED` records an administrator-confirmed payout; this endpoint does not initiate a bank transfer. The chauffeur reads the same existing `app_driver_expenses` row, so the new state appears on refresh. Existing expense-review notifications also remain enabled.

Expense approval is not automatic customer billing: fuel/maintenance can be internal operating costs. When appropriate, explicitly bill the approved (or already reimbursed) expense:

```http
POST /api/v1/operations/bookings/123/customer-charges
Idempotency-Key: toll-123-expense-11
Content-Type: application/json

{"title":"Motorway toll","amount":20,"expenseId":11,"reservationDetailsId":456}
```

`amount` is before tax in booking currency; the client cannot submit a tax rate. `expenseId` and `reservationDetailsId` are optional except when the booking has different tax regions/rates. Pending/rejected, mismatched-currency, oversized and already-billed expenses are rejected. The response retains `amount` as the pretax amount and adds `tax`, `totalAmount` and `taxRate`. For CHF 20 at 8.1%, VAT is 1.60 and the rounded payable is 22. Retry the same idempotency key after a network error; use a new key only for a different charge.

## Paid and unpaid booking behavior

Existing `reservation_payments` receipts are authoritative, not the booking's paid flag. Receipts are allocated to the original booking first. Unrelated custom-invoice receipts do not reduce the reservation balance.

| Original fare 100; additional payable 22 | Mode | Payment due |
| --- | --- | --- |
| No receipt | `COMBINED` | 122 in one payment |
| Original receipt 100 | `SECONDARY` | 22 in a separate payment attempt |
| Original partial receipt 40 | `COMBINED` | 82 |
| Receipts total 110 | `SECONDARY` | 12 |
| Receipts total 122 | `NONE` | 0 |

The existing breakdown keeps `sections`, `summary` and `payment` and adds:

```json
{
  "allocation": {
    "collectionMode": "SECONDARY",
    "originalBookingPaid": true,
    "primary": {"total":100,"paid":100,"amountDue":0},
    "additional": {
      "total":22,"paid":0,"amountDue":22,
      "items":[{"detailId":789,"title":"Motorway toll","amount":20,"tax":1.6,"total":22,"currency":"CHF"}]
    },
    "amountDue":22
  }
}
```

Use `payment.paymentId` from the fresh breakdown with `POST /payments/:paymentId/retry`, then use its Stripe `clientSecret` for confirmation. Only a signed webhook confirms real settlement. A previously paid transaction is never changed or charged again. Untouched deferred transactions are refreshed to the combined balance. Initialized unpaid intents are cancelled safely before replacement on retry; processing, ambiguous, refunded or inconsistent ledgers require operations review. The secondary charge is a distinct native line item/payment attempt; this release does not fabricate an external VAT invoice number or create a new invoicing provider.

## Native field mapping and controller logic

| Existing table | Reads/writes |
| --- | --- |
| `app_driver_expenses` | Submission, status, review note, reviewer and review date |
| `reservation_details` | Original leg's country/rate context; new `is_extra_service=1` charge description |
| `reservation_costs` | Base/optional/fee/insurance amounts, total VAT and payable per current detail |
| `reservation_taxes` | Saved aggregate rate per detail, including new additional charge |
| `tax_surecharges` | Fallback active service/country rates |
| `reservation_payments` | Actual received amounts, excluding unrelated custom invoices |
| `app_payment_transactions` | Existing combined/secondary payment attempt; gateway identity and idempotency |
| `activity_logs` | Review history and idempotent source-expense-to-charge mapping |

Expense query in `expense-review.js` always adds `e.driver_id=?` for a chauffeur; optional filters use placeholders. The review service uses `SELECT ... FOR UPDATE` and validates the transition before `UPDATE app_driver_expenses SET status=?,review_note=?,reviewed_by_user_id=?,reviewed_at=NOW()`. Customer-charge creation locks the parent reservation, validates source expenses, calls the shared helper, inserts the native extra detail/cost/tax and refreshes the balance in one transaction. See `src/modules/booking-finance.js`, `src/services/customer-charges.js` and `src/services/payment-allocation.js` for full deployable controllers/queries.

## Frontend and deployment

The updated web console uses class booking-options insurance choices (including BOTH), the new expense status list, the existing admin approval queue, taxed customer-charge creation and the shared payment breakdown. It displays a secondary-payment prompt or a combined-payment prompt from server allocation; it does not calculate tax in the browser. Admin booking cost tables show all returned cost rows, including insurance, VAT and rounding.

Backend: run `npm ci`, configure your existing private `.env`, run `npm run build`, then restart/redeploy. No SQL CREATE/ALTER/migration is required. Keep `PAYMENT_PROVIDER=stripe` and matching deployed endpoint signing secret for live payments. The previous password-reset fixes are retained: set real SMTP values, `APP_URL`, `PASSWORD_RESET_URL=/reset-password`, then run `npm run email:check`.

The Stripe webhook now accepts a trailing slash while preserving original bytes, refuses reconstructed JSON, advertises the correct `Stripe-Signature` header, and logs only safe failure categories (no secret or payload). Use the signing secret for the actual delivery source: CLI for forwarded test deliveries, Dashboard endpoint secret for direct deliveries. `npm run test:webhook` runs seven offline checks with the actual Stripe SDK. The CLI fixture API-version error discussed earlier happens before webhook delivery; this backend patch cannot change the installed CLI fixture.

Web console: run `npm start` in its extracted folder with `TEST_UI_BACKEND_URL` set to your backend origin. It remains a testing/operations console; its deployment and authentication guide is preserved. A React Native client must call the endpoints above and render `allocation`; its source was not included in these attachments.

## Validation

150 backend unit tests, 160 exact-schema database integration checks, 7 real Stripe SDK signature checks, 111-operation API coverage and original route/response contract gate passed. Web console JavaScript checks and 29 tests passed. Database tests cover admin/chauffeur isolation, approve/reject/reimburse, taxed extra line items, idempotency, initial/secondary/partial settlements and schema invariance. No live payment, SMTP send or production deployment was performed. Tests use the available installed dependencies; the inherited package-lock is included for a clean `npm ci` on deployment. A browser rendering check was attempted but the environment blocked Chromium's local socket; no live browser test is claimed.
