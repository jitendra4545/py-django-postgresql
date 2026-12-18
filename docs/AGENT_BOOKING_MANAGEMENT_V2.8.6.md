# Drive Luxury 2.8.6 — Agent Booking Management (Phases 1 and 2)

This release is based on the supplied `release-v11-datatrans-status-fix-2.8.5` ZIP. It adds the Agent booking management layer without replacing existing booking, quote, checkout, Datatrans settlement, availability, pricing, operations or chauffeur behavior. The only existing booking authorization changes apply to agents: shared booking listing requires the correct agency and active customer assignment; draft access rechecks the agent's active roster. The existing booking details validator is exported for reuse. Client and chauffeur responses and original route declarations are unchanged. No new database tables or migrations are introduced.

## Run locally / deploy to staging

Use Node >=22.12.0, the existing working v11 `.env` and a staging copy of the client database. Do not replace a working production `.env` with the example. Run:

```sh
npm ci
npm run db:client:verify
npm run syntax:check
npm run agent:selftest
npm test
npm run lint
npm start
```

Swagger: `GET /docs` (browser); `GET /openapi.json` (merged contract). All paths below are relative to `/api/v1` (or configured `API_PREFIX`). Authenticate with the existing agency-agent access token (`Authorization: Bearer ...`, role 4). Other authenticated roles are denied on these private routes. All new private responses are `Cache-Control: private, no-store`. Agent booking/quote audit records retain status, route, timings and actor metadata, but omit query/request/response payloads.

### Configuration

| Setting | Use |
|---|---|
| `AGENT_SHARE_BASE_URL` | Public API origin, for example `https://api.drive-luxury.com`, without an API path. Defaults to `APP_URL`; HTTPS required in production. Confirm that the actual public origin is correct. |
| `AGENT_CUSTOMER_INVOICE_TYPES` | Comma-separated values of `reservation_invoices.invoice_type` that the client has confirmed are CUSTOMER invoices. Empty by default (fail closed). Do not guess values or enable supplier/internal invoice types. |
| `GOOGLE_ROUTES_ENABLED=true`, `GOOGLE_ROUTES_API_KEY` or existing places key | On-demand current route distance, duration and polyline. Calls use the existing Google configuration and do not affect quote pricing. |
| Existing Datatrans settings | Optional read-only masked card lookup for already verified paid Datatrans transactions; no new credential required. |
| Existing Telnyx API key, messaging profile ID, SMS sender | Send chauffeur details to the recorded passenger's number only. Existing sender validation and Telnyx delivery constraints apply. |
| Existing private file storage settings | Local/Spaces download of booking-linked private documents. |

No new npm dependencies. Keep the existing native schema verifier; there is no new SQL migration to execute.

## API integration order

| Method | Route | Purpose |
|---|---|---|
| GET | `/agent/bookings` | Agent booking list; pagination, search, booking number, client name, service, date, booking/payment status |
| GET | `/agent/bookings/{reservationId}` | Full booking with journeys, passenger, assigned vehicles and chauffeurs, finance, history, invoice/document metadata and action flags |
| GET | `/agent/bookings/{reservationId}/activity` | Timeline refresh |
| GET | `/agent/bookings/{reservationId}/tracking` | Active booking GPS via existing tracker; completed/cancelled booking suppresses active GPS |
| GET | `/agent/bookings/{reservationId}/journeys/{journeyId}/route` | Current route preview: distance, duration and encoded polyline |
| GET | `/agent/bookings/{reservationId}/payment-method` | Optional Datatrans masked brand/last4 lookup |
| GET | `/agent/bookings/{reservationId}/documents` | Authorized documents and configured native customer invoices |
| GET | `/agent/bookings/{reservationId}/documents/{documentId}/download` | Download an eligible private document |
| GET | `/agent/bookings/{reservationId}/confirmation` | Download generated booking confirmation PDF for a paid booking |
| GET | `/agent/bookings/{reservationId}/invoices/{invoiceId}/download` | Original linked invoice PDF, otherwise labelled recorded invoice copy |
| POST | `/agent/bookings/{reservationId}/rebook` | Copy into editable new draft with new dates |
| POST | `/agent/bookings/{reservationId}/book-return` | Reverse transfer journey order, pickup/dropoff, and stops into a new draft |
| POST | `/agent/bookings/{reservationId}/share` | Generate one-hour itinerary-only share URL |
| POST | `/agent/bookings/{reservationId}/send-chauffeur-details` | Telnyx SMS to the booking passenger |
| GET | `/agent/quotes` | Own quotation history |
| GET | `/agent/quotes/{quoteId}` | Authorized immutable quotation snapshot |

There are also three public limited-sharing operations: `GET /agent/shared-booking` (HTML), `GET /agent/shared-booking.js` (script), `POST /agent/shared-booking/redeem` (signed token body). They are not authentication endpoints. Share tokens expire in one hour and recheck the issuing agent's active roster, user and agency. The token is carried in a URL fragment rather than a logged query parameter. The public summary contains itinerary/schedule and vehicle category only; no passenger contact, payment, identity documents, or live GPS. Link holders can see addresses until expiry; share only with intended passengers. There is no per-link revocation store; revoking the agent's roster access or rotating the access secret invalidates links.

### Agent list

Example:

```http
GET /api/v1/agent/bookings?page=1&perPage=20&serviceCode=TRANSFER&status=COMPLETED&paymentStatus=PAID&from=2026-01-01&to=2026-12-31
Authorization: Bearer <agent-access-token>
```

Filter keys: `page`, `perPage` (1–100), `search`, `bookingNumber`, `clientName`, `serviceCode`, `status` (native lifecycle status; also UPCOMING and UNPAID/PAYMENT_REQUIRED), `paymentStatus`, `from`, `to`. Date filters match an active journey's pickup date. List preview uses first active journey. Use `journeyCount` and `routePreviewPath`. Render list `meta` for pagination. Payment status is derived from active native costs and receipts; `REVIEW_REQUIRED` means native paid flag and receipts are inconsistent. Do not treat a missing ledger as paid. `UNKNOWN` means no cost records.

### Booking details

`GET /agent/bookings/{reservationId}` returns the following top-level groups:

- `id`, `reservationNo`, `serviceCode`, `status`, `paymentStatus`, `currency`, `sourceChannel`, `createdAt`, `updatedAt`, `bookedFor`, `referenceNumber`, `costCenter`
- `customer`, `passenger`, `agency`, `bookedBy`, `billing`, `notes`
- `journeys[]`: native detail IDs, sequence, pickup/dropoff, stops, recorded passenger counts, physical vehicle assignments and class, assigned chauffeur roles, extras, insurance, stored flight details, requested hours/rental days, route preview pointer.
- `payment`: native subtotal, tax, total, paid and outstanding balance, per-line pricing sections, native receipts and safe transaction statuses. Card values are not persisted or returned in the base view; request `cardMetadataPath` when `cardMetadataLookupAvailable` is true. Lookup returns brand/last4 or null; no full PAN, expiry, alias, CVV or raw provider data. It validates transaction, merchant, refno, currency, settled status and amount before retrieving metadata. Datatrans reference: https://docs.datatrans.ch/docs/backend-migration-transactions-api-v1-v2 and https://docs.datatrans.ch/docs/api-endpoints.
- `activity[]`: mobile and native reservation/driver events, ordered and deduplicated by mirrored event ID. Internal descriptions and notes are deliberately not returned. Latest 1,000 rows per source; this is not an unbounded audit export.
- `documents`, `rentalDrivers`, `actions`, `trackingPath`, `documentsPath`.

Use null/unavailable states for values not present in the existing native schema. Website `service_details` may not be structured JSON; do not substitute the customer for an unknown actual guest. Booking/customer billing profile is labelled as current profile, not an immutable payment billing snapshot. App-created schedules are persisted in UTC by the existing checkout; historical website local timezone is unknown unless recorded. Do not assume all dates are local. Route preview is a current computed route, not a recorded historical drive. Live flight/weather/traffic are Phase 3 and are not implemented. Stored flight number, arrival/departure and terminal are exposed where present. Actual route duration is not invented when unrecorded; call the route preview endpoint for current estimate.

The view directly reads native data on each request. After an Admin Panel edit, refresh the booking detail/list/activity. Continue using existing Socket.IO notifications and polling for app events; the Laravel Admin Panel does not emit all app notifications, so automatic push after every admin change is not guaranteed. Poll with a reasonable interval only while viewing an active booking (for example 15–30 seconds) and stop when not visible. Do not call Google route or Datatrans card metadata on every poll.

### Rebook and book return

Both endpoints create **one new editable draft**, not a confirmed reservation. Supply one schedule per original journey (for return, supply dates in reversed journey order). For example:

```json
{"journeys":[{"startAt":"2027-01-10T10:30:00+01:00"},{"startAt":"2027-01-12T11:00:00+01:00"}]}
```

For rental provide `endAt`; for chauffeur supply `requestedHours` when needed. The server validates future dates and existing `BookingDetails` schema. It copies passenger and supported extras and vehicle **class** only, never a physical vehicle, old payment, quote, discount coupon or flight number. A legacy booking without complete location/passenger fields can require manual recreation. Confirm passenger identity, rental insurance, options and new availability. `requiresPassengerReview` and `requiresInsuranceReview` tell the UI to review. If a legacy class is missing, pick a new class first. Existing endpoints:

1. `GET /bookings/drafts/{draftId}` to load the new draft.
2. `PUT /bookings/drafts/{draftId}/details` with edited details.
3. `POST /bookings/drafts/{draftId}/quote` for fresh pricing/availability.
4. `POST /bookings/drafts/{draftId}/checkout` with `{"paymentOption":"PAY_NOW"}` and existing `Idempotency-Key` requirement.
5. Finish the existing Datatrans SDK/payment confirmation workflow. Payment settlement is unchanged; no PAY_LATER added.

### Documents and invoices

The new Agent endpoints only expose private, explicitly linked files with allowlisted categories. `BOOKING_CONFIRMATION`, `CONFIRMATION` and `ITINERARY` are supported. Rental-specific documents use `RENTAL_DRIVER_LICENSE_FRONT`, `RENTAL_DRIVER_LICENSE_BACK` (also `LICENCE` spelling), `RENTAL_DRIVER_PASSPORT`; suffix `:2`, `:3`, etc. maps to the additional-driver index, with absent suffix treated as index 1. Files must be attached to the actual reservation via the existing `reservation_files.mobile_file_manager_id`, point to `file_managers.mobile_media_file_id`/`media_files`, be private and unexpired, and have an eligible uploader (booking customer, same-agency agent, or staff/admin). Do not expose `customers.licence_image`, `passport_image`, or `additional_driver` document paths directly; their legacy storage/association formats are not established by the ZIP. The primary record is labelled `BOOKING_CUSTOMER` and not verified as a driver; additional driver records are parsed only when safely structured. An operations migration/association audit may be needed for historical files; no automatic migration is performed. Generic documents, expense evidence and other customer files are excluded. Do not set public storage on passports.

Native invoice type mapping is required before customer invoice exposure. To inspect counts in staging, use:

```sql
SELECT invoice_type, COUNT(*) AS count FROM reservation_invoices GROUP BY invoice_type;
```

Confirm the client portal's customer-facing type values and set `AGENT_CUSTOMER_INVOICE_TYPES`. If an issued invoice PDF exists as a private reservation-linked document tagged `INVOICE:<native invoice row id>`, the endpoint serves that original. If not, it generates a **recorded invoice copy** from existing invoice header and lines, clearly distinguished from an original legal tax invoice. It does not generate new native invoices or fabricate a number. Current reservation currency/customer may differ from the issued invoice; operations must supply the original legal invoice when needed. `downloadMode` distinguishes original from copy. PDFs use a built-in WinAnsi font (unsupported writing systems are replaced with `?`); white-label logo rendering and non-Latin font embedding are outside this implementation. Agency name is included in confirmation. For booking confirmations, native receipts must establish payment and reservation must not be cancelled/pending. Download binary responses using Authorization and handle 302 private-storage links; do not cache documents.

### SMS

```http
POST /api/v1/agent/bookings/12755/send-chauffeur-details
Authorization: Bearer <agent-access-token>
Idempotency-Key: agent-sms-12755-unique-request
Content-Type: application/json

{"journeyId":501}
```

Optional `chauffeurId` selects one of the journey's current assigned chauffeurs. SMS uses the recorded passenger phone only, not an arbitrary destination supplied by the caller. Only active bookings/journeys qualify; the provider must accept the international number and sender. A two-minute per-booking/journey cooldown is persisted as an existing native `activity_logs` row (no message or phone in the log); the existing idempotency table prevents replay. `202` means Telnyx accepted the request, not confirmed delivery. A provider/transport error may be ambiguous; check provider delivery records before trying again. In-flight/failed idempotency keys remain blocked for the existing five-minute reservation period. No SMS is sent automatically just because a booking is viewed.

### Quotes

`GET /agent/quotes?status=ACTIVE&page=1&perPage=20` supports `quoteNumber` (snapshot ID), `search`, `clientName`, service, dates and status: `ACTIVE`, `EXPIRED`, `SUPERSEDED`, `CONVERTED`, `CANCELLED`. Only agent-created snapshots under current roster/agency are visible, not historical quotes maintained exclusively in a separate legacy system. `GET /agent/quotes/{quoteId}` returns safe immutable summary. Use `draftId` to continue the existing quote/checkout flow; fresh quote required for expired or modified drafts. No new quote cancellation workflow is introduced because the original draft lifecycle has no dedicated cancellation action.

## Verification performed / remaining staging acceptance

Executed in the build environment: all JavaScript syntax checks, OpenAPI operation coverage, original client contract hash/route gate, dependency-free agent selftests (mocked DB scope and data mapping, no real MySQL), and generated PDF structural validation. See `docs/validation/AGENT_BOOKING_VALIDATION.txt`. The original npm dependency install was blocked by the offline cache and DNS/network access; the full Vitest suite, ESLint, live database checks, provider calls and real HTTP integration were not run here. The release is a staging candidate, not a production-certified build.

Staging checklist:

1. Run `npm ci`, `npm run db:client:verify`, `npm run syntax:check`, `npm run agent:selftest`, `npm test`, `npm run lint`.
2. Sign in as two agents from different agencies, an unassigned agent, client, chauffeur. Confirm scope for list, detail, nested route/document/invoice IDs, quote, share redemption and SMS. Revoke roster access after creating a draft and confirm continuation is denied.
3. Use actual completed historical, paid, pending, partial, multi-leg transfer/chauffeur and rental reservations. Check native names, passenger counts, receipt sum, flight/vehicle/driver fields, legacy `service_details` and document associations. Compare with client admin.
4. Modify native admin pickup, chauffeur, assigned vehicle, cancellation, additional options and payments. Verify fresh Agent view reflects native data and stale saved coordinates are cleared. Confirm original Client and Chauffeur screens still work.
5. Run rebook and book return in Datatrans sandbox. Check no original booking/payment changes, fresh vehicle availability, current pricing, signed payment settlement and resulting one reservation with multiple journeys. Verify PAY_LATER stays rejected.
6. Configure approved invoice types and inspect real invoices/linked PDFs. Test cross-booking access denial, expired/unlinked/private storage files and the generated PDF output. Verify sharing expiration and no sensitive fields in public response/audit logs.
7. Test Telnyx on an approved test passenger number (SMS accepted, duplicate key and cooldown, unassigned/finished booking denied). Test Google route with intermediate stops. Compare Datatrans masked card metadata only against the merchant sandbox response. Do not use real passengers or charge live cards for development tests.
