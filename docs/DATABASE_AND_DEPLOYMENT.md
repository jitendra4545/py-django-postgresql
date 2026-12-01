# Database, staging verification and deployment

## Database changes

No new table, index, constraint or migration is required by this update. Reused native tables: `reservations`, `reservation_details`, `reservation_costs`, `reservation_vehicles`, `vehicle_reserved_dates`, `reservation_payments`, vehicle dimension and rate tables, assignment/status/activity tables. Reused application tables: `app_payment_transactions` (generic provider/reference/payload/refund fields), `app_payment_webhook_events` (provider/event unique key), drafts and quote snapshots. `reservation_payment_with_cards` is deliberately not populated because its legacy columns include card number and CVC; the main native `reservation_payments` row is visible to payment history/invoice relations. `reservation_deposits` and bank/cash/other detail tables are not used by this card gateway path. **SQL changes: none.** Do not run a migration against production for this update.

The supplied dump is schema-only and cannot prove row-level parity. Before rollout, verify that all expected v7 existing-schema objects are present on the real staging database with `npm run verify:schema`. No actual DB verification was performed here.

## Staging checklist

1. Confirm backend and Laravel point to the same native database; separately confirm Laravel's `mysql_two` temporary booking database.
2. Set sandbox Datatrans credentials and an HTTPS app return link; enable HMAC-signed webhook in Datatrans merchant settings and allow outbound HTTPS to `api.sandbox.datatrans.com` and inbound POST to `/api/v1/payments/webhook`.
3. Create Transfer, Chauffeur and Rental bookings in the app. In the existing portal inspect reservation list/detail, customer/agency, legs, costs, vehicle, chauffeur, payment history and invoice generation. Edit dates, price, vehicle, driver and status in the portal; reload app GETs and compare native rows. Repeat cancellations and refund/credit note workflow.
4. For each service test a class with zero, NULL, missing, negative, blank, malformed and insufficient seating; mixed valid/invalid fleets; status other than 1; blocked and occupied dates; country/service restrictions. Check class price with positive fixed/city rates and with only per-km rates (`null` indicative price), then check exact route quote/checkout.
5. In Datatrans sandbox test hosted success, decline, cancel, authorization pending, return before webhook, duplicate webhook, invalid signature, stale signature, gateway timeout/ambiguous init, expired URL/retry, manual website payment during gateway flow, full and partial credit, and repeated status GET. Compare Datatrans dashboard, `app_payment_transactions`, `app_payment_webhook_events`, native `reservation_payments`, booking balance and portal payment history. Check invoice and Zoho sync behavior.
6. Run concurrent website/mobile allocation and staff chauffeur assignment scenarios. The known website conflict behavior needs coordinated remediation before claiming cross-platform collision safety.

## Existing release deployment shape

Prepare a new release directory alongside the currently deployed release; do not overwrite the live symlink in place. Example from a shell on the server (replace paths and release name with the actual deployment):

```bash
cd /srv/customer/deployments/drive-luxury-backend
mkdir release-v7-updated
unzip /path/to/release-v7-updated.zip -d release-v7-updated
cd release-v7-updated
cp /secure/path/to/staging.env .env
npm ci
npm run syntax:check
npm run lint
npm test
npm run payment-options:selftest
npm run verify:schema
npm start
```

Set the five `DATATRANS_*` values from the payment guide and `PAYMENT_PROVIDER=datatrans`. Keep other release environment values (DB, JWT, Google, mail, notifications, invoice adapter). Use the existing service manager to stop/start or switch the live symlink **after** staging checks, then probe the existing health endpoint and watch the service logs. Do not copy a real `.env` into a downloadable ZIP. `NODE_ENV=production` rejects mock payments. Production cutover requires finishing the historical Stripe transition described in `DATATRANS_MOBILE_INTEGRATION.md`.

Local verification result for this package is recorded in `V7_UPDATE_RELEASE_NOTES.md`; no staging or live payment was executed. Existing schema must be checked on the deployment host, since this workspace has no DB connection.
