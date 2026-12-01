# Datatrans payment integration — release v7 update

## Gateway choice and configuration

This backend uses Datatrans JSON API **v1 hosted Redirect**. The server initializes `POST /v1/transactions` with HTTP Basic authentication (`merchantId:API password`), amount in minor units, currency, a unique `refno`, `autoSettle:true`, and the three redirect URLs. The response's `transactionId` opens `https://pay.sandbox.datatrans.com/v1/start/{transactionId}` in sandbox, or `https://pay.datatrans.com/v1/start/{transactionId}` in production. A token lasts 30 minutes. Datatrans advises v1 for this hosted flow while v2 does not yet have general feature parity. No Datatrans mobile SDK is required for this redirect implementation.

Required server environment (use actual secrets in deployment, never in Git):

```env
PAYMENT_PROVIDER=datatrans
DATATRANS_ENVIRONMENT=sandbox
DATATRANS_MERCHANT_ID=...
DATATRANS_API_PASSWORD=...
DATATRANS_SIGN_KEY=... # hex HMAC key from Datatrans merchant dashboard Security settings
DATATRANS_RETURN_URL=https://your-app-domain.example/payment-return
```

Use `DATATRANS_ENVIRONMENT=production` with production merchant credentials for live processing. Configure the merchant dashboard webhook URL to `https://your-api-domain.example/api/v1/payments/webhook` (adjust `API_PREFIX`); enable signed webhooks and use its hex HMAC key as `DATATRANS_SIGN_KEY`. The return URL must be an HTTPS app/universal link owned by the mobile app. Datatrans returns `datatransTrxId` in its GET redirect; treat it as a hint only. Configure all three outcomes to the same return URL; the app polls the backend to determine the actual state. Confirm the app's universal link association and allowed redirect domain with Datatrans in sandbox.

The signing header is `Datatrans-Signature: t=<milliseconds>,s0=<hex>`. The backend signs the exact raw payload bytes after the ASCII timestamp with HMAC-SHA256 using the hex-decoded signing key, compares in constant time, checks a five-minute timestamp window, and independently fetches the transaction status before a financial write. Configure Datatrans to use signed webhooks; its webhook is attempted once, so app status polling provides a second verification path.

## API contract and frontend change

Endpoints, methods, auth, `Idempotency-Key` requirement, booking fields and nonpayment response shapes remain. The payment module must replace Stripe's client-secret confirmation with opening the returned `paymentUrl` in a system browser or trusted in-app browser. Remove Stripe SDK use from that screen. No merchant password or sign key belongs in the mobile app. No new mobile environment secret is needed; the app must register the HTTPS return URL/deep link.

| Action | Request | Response / next step |
|---|---|---|
| Immediate checkout | `POST /api/v1/bookings/drafts/22/checkout`, bearer token, `Idempotency-Key: <uuid>`, body `{"paymentOption":"PAY_NOW"}` | HTTP 201, existing booking envelope; `payment` contains `id`, `providerReference`, `transactionId`, `paymentUrl`, `status:"REQUIRES_ACTION"`, `raw` with nonsecret reference metadata. Open `paymentUrl`. Stripe `clientSecret` and `publishableKey` are absent for Datatrans. |
| Pay Later | Same checkout with `{"paymentOption":"PAY_LATER"}` | HTTP 201, `status:"PAYMENT_DUE"`, `payment:{"id":77,"status":"DEFERRED"}`. No gateway transaction until retry. |
| Start/retry outstanding payment | `POST /api/v1/payments/77/retry`, bearer token | HTTP 200, `{"id":77,"providerReference":"261112132251536615","transactionId":"261112132251536615","paymentUrl":"https://pay.sandbox.datatrans.com/v1/start/261112132251536615","status":"REQUIRES_ACTION","raw":{"transactionId":"261112132251536615","refno":"DL-77-...","amount":5000,"currency":"CHF","reservationId":101,"initializedAt":"..."}}`. The reference and URL are examples; actual values vary. |
| Verify after return and poll | `GET /api/v1/payments/77`, bearer token | Existing payment fields `id,reservationId,provider,providerReference,amount,currency,status,createdAt`. Backend verifies the Datatrans transaction if open; rely on `status`, not the redirect. Reload `GET /api/v1/bookings/101` for current native balance/booking data. |
| Signed notification | `POST /api/v1/payments/webhook` from Datatrans | Server only; no app call. Signed raw payload and independent status request required. |

Sample checkout payment section:

```json
{"bookingId":101,"reservationNo":"DL03715","paymentOption":"PAY_NOW","status":"PAYMENT_PENDING","canRetryPayment":true,"payment":{"id":77,"providerReference":"261112132251536615","transactionId":"261112132251536615","paymentUrl":"https://pay.sandbox.datatrans.com/v1/start/261112132251536615","status":"REQUIRES_ACTION","raw":{"transactionId":"261112132251536615","refno":"DL-77-...","amount":5000,"currency":"CHF","reservationId":101,"initializedAt":"2026-11-26T12:00:00.000Z"}}}
```

`raw` is existing checkout response structure with server-side initialization metadata; do not use it as proof of payment or display it to customers. The app needs only `payment.id` and `payment.paymentUrl`. On resume/redirect, poll GET payment until `PAID`, `FAILED`, `CANCELLED`, or a review state. `REQUIRES_ACTION` is an initialized hosted transaction; `PROCESSING` is authorized or awaiting settlement/reconciliation; `PAID` means the backend verified settlement and inserted native payment; `REFUND_PENDING`, `REFUNDED`, `PARTIALLY_REFUNDED` are refund states. If `canRetryPayment` is false, show a support/reconciliation path. Do not start another checkout for the same booking.

A successful redirect never credits a reservation. Datatrans status must have the expected merchant ID, payment reference, currency and amount, and must correspond to the stored booking. A native balance or staff-payment change during payment puts the transaction into manual reconciliation rather than creating a duplicate native payment. Status checks and webhook processing share a locked settlement path; duplicate processing cannot insert a second native payment. No card details are stored.

## Refunds and transition

Authorized operations decisions use the existing endpoints. For paid cancellation, the server asks Datatrans `/v1/transactions/{transactionId}/credit`, stores the credit transaction ID in `refund_reference`, and keeps the cancellation pending until a verified credit status. One partial credit is supported by the existing single `refund_reference` slot; a second credit against the same original payment needs operations reconciliation. The website's refund voucher/credit note is a separate native workflow and is not auto-created by the Node refund path.

Before switching production, list `app_payment_transactions` with `provider='stripe'` and review `CREATED`, `REQUIRES_ACTION`, `PROCESSING`, `REFUND_PENDING`, and any historical `PAID` payment that may need a refund. Settle/cancel/reconcile these in the old Stripe environment and native `reservation_payments`; preserve the old credentials and webhook path on a controlled legacy process until all obligations are closed. This release never retries, refunds, or releases holds for Stripe rows. Historical rows remain readable. Do not point an old Stripe webhook to the Datatrans endpoint. Reconcile any gateway initialization without a stored transaction ID using the Datatrans dashboard `DL-<paymentId>-<attempt>` reference before permitting another charge.

Official references: https://docs.datatrans.ch/docs/redirect-lightbox ; https://docs.datatrans.ch/docs/after-the-payment ; https://api-reference.datatrans.ch/
