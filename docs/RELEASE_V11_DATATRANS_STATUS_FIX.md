# Release v11 payment status correction (2.8.5)

`GET /api/v1/payments/{paymentId}` now preserves `REQUIRES_ACTION` when
Datatrans returns a status the backend does not recognize. A previously
incorrect `PROCESSING` state returns to `REQUIRES_ACTION` if the verified
Datatrans v2 transaction still reports `initialized`. A payment flagged for
manual reconciliation remains blocked.

The frontend may open Mobile SDK 4 when checkout returns
`payment.status === "REQUIRES_ACTION"` and a `transactionId`. After the SDK
returns, poll the payment API; show success only on `PAID`.

Configure the signed Datatrans notification URL on the merchant:

`https://api.drive-luxury.com/api/v1/payments/webhook`

The 3-D Secure navigation callback remains:

`https://api.drive-luxury.com/datatrans/callback`

No schema change is required. This release does not contain merchant
credentials. The backend build, lint, contract checks, and 184 tests passed.

To diagnose an existing payment, inspect its Datatrans `provider_reference`
with the merchant's v2 status API and compare it with
`app_payment_transactions.status` and the safe `provider_payload.status`.
Do not edit the payment row by hand based only on the booking screen.
