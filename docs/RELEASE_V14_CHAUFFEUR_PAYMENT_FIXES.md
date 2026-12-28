# Release v14 hotfix — chauffeur journeys and Datatrans retry

Base: `DriveLuxury_release-v13_customer-booking-details.zip` (package version 2.8.6). This is a fixed-schema hotfix. Existing paths, authentication/ownership checks, booking details fields, payment amounts and checkout workflows are retained. There are no dependencies or schema migrations added. The package version is intentionally unchanged.

## Chauffeur journey flow

- `GET /api/v1/chauffeur/dashboard` retains `today`, `upcoming`, and `summary`. Past unfinished jobs and genuinely started assignments are included in `today` rather than lost at midnight. The additive `ongoing` array includes currently actionable jobs, including overdue offers; do not render the same assignment twice when combining arrays.
- `GET /api/v1/chauffeur/assignments/:assignmentId` adds `nextAllowedStatuses`. Pass the assignment ID (not the reservation ID).
- `POST /api/v1/chauffeur/assignments/:assignmentId/status` preserves `id` and `status`; it adds `nextAllowedStatuses` and, on a changed state, `journeyId`, `journeyStatus`, and `bookingStatus`. The state machine remains strict and identical: use DROPOFF_REACHED before COMPLETED. A repeated identical status remains a no-op (no duplicate event). A 409 CONFLICT now includes currentStatus and nextAllowedStatuses.
- Assignment status, the affected journey status, event history and booking aggregate are updated in one transaction. Completing one journey no longer writes another journey's progress onto that journey. A later unassigned active journey prevents premature completion of the booking. A no-show remains distinct from successful completion.
- Single-driver continuous transfers and chauffeur services represented by both pickup and dropoff IDs now use a single BOTH role. For obvious historical duplicates the progressing/completed public assignment ID is retained; redundant unprogressed IDs are retired without deleting history or removing the chauffeur from the conversation. Distinct drivers, rental delivery/collection, and independently progressed historical tasks are not merged automatically.
- Historical overwritten journey states may be repaired during reconciliation **only** if the native trip history records completion by the chauffeur and every required active role confirms completion. Admin/staff status changes remain authoritative. A previously incorrectly closed parent, conflicting historical progress or ambiguous native records require operational review; the patch does not automatically reopen completed/cancelled reservations.
- Mobile app: wait for success before advancing/hiding the card; display the server's current status on 409. Reload dashboard and detail after reconnection. The backend source ZIP does not include the mobile application.

## Datatrans retry flow

`POST /api/v1/payments/:paymentId/retry` keeps the successful payment initialization fields (id, transactionId, providerReference, paymentUrl, status, etc.). It first calls the authenticated reconciliation path using the stored transaction reference, then checks the native balance and rechecks the gateway reference under the existing row locks.

| Previous verified status | Result |
|---|---|
| Settled / transmitted | Record settlement once using the existing receipt path; 409 PAYMENT_NOT_RETRYABLE with nextAction ALREADY_PAID. Refresh payment and booking; do not relaunch SDK. |
| Authorized / authenticated | 409 PAYMENT_RECONCILIATION_REQUIRED with nextAction WAIT_FOR_SETTLEMENT; poll status or await webhook. |
| Initialized, matching amount, known recent attempt | 200, reuse original transaction ID, nextAction RESUME_EXISTING. Historic numeric references retain hosted payment support; UUIDs retain SDK support. |
| Confirmed failed / cancelled | Initialize a new attempt only if payable and no other attempt is unresolved. A cancelled row may produce a new eligible deferred payment ID; consume the returned id instead of assuming it is the old ID. |
| Unknown, expired URL without verified gateway failure, changed native fare, wrong gateway reference, or incomplete settlement | Do not create a new charge. 409 with nextAction REVIEW_REQUIRED where applicable. |

Success adds paymentState, canRetryPayment, and nextAction (START_PAYMENT or RESUME_EXISTING). Structured 409 errors retain the existing error envelope and code/message. When supplied, error.details contains paymentId, paymentState, canRetryPayment, and nextAction. The payment status GET preserves its old fields and adds nextAction; polling does not expose internal gateway payload.

Example pending response:
```json
{
  "error": {
    "code": "PAYMENT_RECONCILIATION_REQUIRED",
    "message": "The previous payment is being verified. Check its status before retrying.",
    "details": {
      "paymentId": 151,
      "paymentState": "PROCESSING",
      "canRetryPayment": false,
      "nextAction": "WAIT_FOR_SETTLEMENT"
    }
  }
}
```

Do not recreate a payment on timeout, unknown merchant reference, or an unresolved settlement. A previous initialized transaction is not treated as terminal merely because 35 minutes elapsed. As a result, an ambiguous expired unpaid hold may remain reserved until Datatrans reports definite failure/cancellation or operations reconciles it. This is deliberate duplicate-charge and inventory protection. The hold worker also rechecks that the reference has not changed. No new external cancellation endpoint or unverified provider behavior has been introduced.

For payment 151, retrieve GET /api/v1/payments/151, verify merchant portal status and compare native receipt/amount, then use the returned action and refreshed booking. This package does not alter that production payment or any database row during installation.

## Staging and deployment

1. Keep a backup of the current release and use the existing server environment variables; do not put live Datatrans or database credentials in the ZIP.
2. Extract into a fresh directory. Use Node 22.12+ and run `npm ci`.
3. Run `npm run db:client:verify` against the staging copy of the existing schema. Do not run a schema migration for this hotfix.
4. Run `npm run build`, `npm run payment-options:selftest`, `npm run agent:selftest`, `npm run client:booking-details:selftest` and start with `npm start`.
5. Test yesterday's IN_SERVICE job, legal dropoff then completion, refusal of skipping directly to COMPLETED, a multi-journey reservation, two drivers, rental delivery/collection, and a same-driver website transfer.
6. In Datatrans sandbox, check SDK resume, failure/cancellation followed by retry, processing and settled status, late webhook, concurrent retry, and changed native balance. Confirm no duplicate receipts and no new transaction during processing.
7. Verify the real mobile app does not hide a journey on a failed POST and handles the additive retry actions. Older apps retain the original fields and continue receiving HTTP 409 for non-launchable states.

Automated tests use deterministic gateway, SQL-executor and HTTP mocks for the targeted fixes. A live client MySQL instance, production gateway, and chauffeur/customer mobile app source were not available. Staging database/gateway/device validation remains necessary before production deployment.

### Verification performed for this ZIP

- Baseline: 185 existing Vitest tests passed before changes.
- Final: 229 Vitest tests across 33 files (44 added cases); all passed.
- Syntax check: 184 JavaScript files; ESLint passed.
- API contract gate: route declarations unchanged, OpenAPI coverage 137 operations.
- Existing payment options, agent booking, and customer booking details self-tests: 12 + 17 + 6 passed.
