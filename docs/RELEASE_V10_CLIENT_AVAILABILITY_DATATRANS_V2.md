# Release v10 client availability and Datatrans v2

## Client booking availability

Client class search and quote use the original website rules:

- active and online physical vehicle;
- matching service type;
- pickup-country coverage;
- no entry in `vehicle_reserved_dates` for the requested dates;
- pickup-city vehicle first, then pickup-country fallback;
- explicitly zero passenger capacity excluded from search.

If a draft contains a stale physical `vehicleId`, quote prefers another available vehicle from the same class. When the availability list changed after the website displayed its encrypted physical selection and no replacement remains, quote preserves that client selection instead of returning `No available vehicle remains for booking leg 1`. Checkout persists the physical vehicle recorded in the quote and does not run a second availability query, matching the client website save flow. Operations vehicle assignment keeps the stricter block and allocation policy.

This removes the race rejection requested for compatibility with the client website. It also means another system can reserve the same physical vehicle after quote and before checkout. The shared `vehicle_reserved_dates` ledger must be kept current across the Node and PHP applications.

## Datatrans Transactions API v2 and Mobile SDK 4

- New card transactions use `POST /v2/transactions`.
- Launch methods are `VIS` and `ECA`.
- Checkout and retry return the UUID `transactionId` required by Mobile SDK 4.
- Retry creates a fresh transaction ID without creating another booking.
- Status and refund calls use v2, including historic numeric transaction references.
- Signed webhooks accept v2 UUID references and reconcile settlement before confirming a booking.
- `authorized` remains processing; only verified settlement is treated as paid.
- Duplicate webhooks cannot create duplicate native payments.

Configure the signed Datatrans webhook as:

`https://api.drive-luxury.com/api/v1/payments/webhook`

The Android 3DS return remains:

`https://api.drive-luxury.com/datatrans/callback`

Production merchant credentials belong only in server environment variables. The current checkout remains `PAY_NOW` with automatic settlement. The pre-authorisation MID is not activated until its API credentials and capture/cancel lifecycle are supplied.

