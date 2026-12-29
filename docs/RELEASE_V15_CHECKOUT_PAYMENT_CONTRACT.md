# Release v15: first-time checkout and payment retry compatibility

Base: Drive Luxury release-v14 chauffeur/payment fixes (package version 2.8.6). No schema changes, new dependencies, new routes or environment variables. The existing v14 Datatrans retry, reconciliation, webhook, payment-hold and chauffeur logic are unchanged.

## First-time checkout

```http
POST /api/v1/bookings/drafts/:draftId/checkout
Authorization: Bearer <access-token>
Idempotency-Key: <unique-key-for-this-checkout>
Content-Type: application/json

{"paymentOption":"PAY_NOW"}
```

Example HTTP 201 (illustrative IDs; provider raw metadata omitted):

```json
{
  "bookingId": 201,
  "reservationNo": "DL-201",
  "paymentOption": "PAY_NOW",
  "status": "PAYMENT_PENDING",
  "paymentId": 151,
  "paymentState": "REQUIRES_ACTION",
  "nextAction": "START_PAYMENT",
  "canRetryPayment": true,
  "transactionId": "9f13e6b0-11a2-43c3-8d49-3b3fe451b070",
  "providerReference": "9f13e6b0-11a2-43c3-8d49-3b3fe451b070",
  "paymentUrl": "https://pay.datatrans.com/v1/start/9f13e6b0-11a2-43c3-8d49-3b3fe451b070",
  "payment": {
    "id": 151,
    "status": "REQUIRES_ACTION",
    "paymentState": "REQUIRES_ACTION",
    "nextAction": "START_PAYMENT",
    "canRetryPayment": true,
    "transactionId": "9f13e6b0-11a2-43c3-8d49-3b3fe451b070",
    "providerReference": "9f13e6b0-11a2-43c3-8d49-3b3fe451b070",
    "paymentUrl": "https://pay.datatrans.com/v1/start/9f13e6b0-11a2-43c3-8d49-3b3fe451b070"
  }
}
```

The original booking and nested payment fields remain. Fresh checkout returns START_PAYMENT only after provider initialization, persistence and both native outstanding-balance checks succeed, with a valid matching transaction ID. The mock provider continues to use its clientSecret rather than a Datatrans ID.

If initialization fails, the HTTP 201 may still represent a created reservation. The nested payment.status is FAILED or PROCESSING, nextAction is REVIEW_REQUIRED, and canRetryPayment is false both at root and nested. A previously obtained reference remains nested for recovery/audit purposes, not launch authorization. The new root-level launch aliases are absent on unresolved errors. Never launch merely because HTTP 201 or a nested transactionId exists.

Repeated calls using the same Idempotency-Key retain the existing booking/payment identity and do not initiate another charge. Replayed checkout receipts (including ones cached by v14) now add checkoutReplay:true, nextAction:REFRESH_BOOKING and canRetryPayment:false; the stored payment state is historical. The app must fetch current payment/booking status and use the retry API if eligible rather than opening the cached transaction. Other idempotent endpoints retain their previous behavior.

## Retry (unchanged from v14)

```http
POST /api/v1/payments/:paymentId/retry
Content-Type: application/json

{}
```

On HTTP 200, id is the current payment ID, transactionId and paymentUrl are flat, status/paymentState is REQUIRES_ACTION, and nextAction is START_PAYMENT or RESUME_EXISTING. Use returned ID in subsequent polling. A 409 with WAIT_FOR_SETTLEMENT, ALREADY_PAID, REVIEW_REQUIRED or REFRESH_BOOKING is not authorization to start another payment. Existing error.code, message and optional details remain unchanged.

GET /api/v1/payments/:paymentId provides current status and nextAction. GET /api/v1/bookings/:reservationId refreshes the outstanding balance and eligibility. After a transport failure or replay, refresh before any new attempt; avoid duplicate POSTs.

## Frontend actions

Use top-level nextAction and paymentState and, for fresh checkout, paymentId (also payment.id). For retry, use id. Launch only a fresh successful checkout or retry response with an appropriate START_PAYMENT/RESUME_EXISTING action, REQUIRES_ACTION and a valid provider transaction. The top-level checkout status remains the booking lifecycle, not the payment state. Do not retry automatically on an unknown result or use a cached response as authorization.

## Deployment and limitations

Extract to a new directory, retain the existing server .env, run npm ci, npm run db:client:verify, npm run build, npm start. No migration is required. The observed mobile screenshot was not accompanied by a live checkout API response or mobile source; this hotfix corrects the confirmed mismatch in the API contract but cannot diagnose unrelated production gateway or database failures. Live Datatrans sandbox and real device testing are still required.

## Verification

- Final full test suite: 241/241, including 12 new cases.
- JavaScript syntax check: 186 files; lint and 137-operation API contract gate passed.
- Payment options (12), agent (17), and customer booking details (6) self-tests passed.
- First-time checkout tests simulate provider and native balance failures and check actual HTTP response shape; retry tests cover existing reconciliation branches.
