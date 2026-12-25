# Release v13 — Customer booking-details enhancement

## Primary endpoint (unchanged)

`GET /api/v1/bookings/:reservationId`, using the customer's Bearer access token.

The CLIENT role now receives the agent-style detailed journey structure **in addition to** all existing booking fields. Other allowed roles retain their existing response. The agent-specific endpoint is unchanged.

### New groups
- `customer`, `passenger`, `bookedFor`, `billing`, `notes`, `updatedAt`, `agency` (public name/logo if applicable). Direct customers have no required agency.
- `journeys[]`: pickup/dropoff, intermediate stops, passenger, assigned vehicle(s), category/model/plate/image/capacity, chauffeur(s) and roles, extras, insurance, recorded flight details, service hours/rental days and route preview path. Unknown or unrecorded values may be null.
- `payment`: native recorded subtotal, tax, total, paid amount, outstanding balance, pricing sections, receipts, safe transaction details, payment method, optional masked-card metadata lookup, and existing retry state.
- `paymentStatusText` and `payment.status`: human-readable ledger status. **Existing top-level numeric `paymentStatus` is unchanged.** The payment refresh and legacy `paymentId`, `paymentState`, `paymentOption`, `canRetryPayment` are preserved.
- `activity[]`: customer-visible state events, without internal actor user IDs, audit descriptions or historical coordinates.
- `documents`: eligible booking-linked private documents, configured customer invoices, download paths and availability flags.
- `rentalDrivers[]`: recorded rental driver metadata and eligible document links.
- `actions`: confirmation/invoice availability, cancellation/change request and retry flags; `actionPaths` links for existing change, cancellation, payment breakdown, charges, retry and masked call endpoints.
- `trackingPath`, `activityPath`, `documentsPath`, and per-journey `route.previewPath`.

The legacy arrays `legs`, `costs`, `events`, `assignments`, `payments` remain available. Existing apps need not change immediately. New UI should consume `journeys`, `payment`, `activity` and `documents`.

### Supporting customer routes (GET, under /api/v1)
| Path | Purpose |
|---|---|
| /client/bookings/:reservationId/activity | Customer-visible activity refresh |
| /client/bookings/:reservationId/journeys/:journeyId/route | Current Google route estimate; not a historical GPS trace |
| /client/bookings/:reservationId/payment-method | Verified Datatrans brand/last4 for the customer's own payment only |
| /client/bookings/:reservationId/documents | Eligible booking documents and invoice metadata |
| /client/bookings/:reservationId/documents/:documentId/download | Authorized private file download |
| /client/bookings/:reservationId/confirmation | Paid-booking confirmation PDF |
| /client/bookings/:reservationId/invoices/:invoiceId/download | Original eligible invoice PDF or labelled recorded copy |

Existing customer tracking and receipt endpoints remain unchanged. Relative paths in the JSON must be resolved against the configured API prefix.

### Role and security rules
- Direct and agency-associated customers must own the reservation; the new scoped header binds both customer ID and authenticated user ID. Agent roster scope is unchanged.
- Customer response uses masked calling rather than direct chauffeur phone numbers; private agency billing and agent employee contacts are not returned.
- Customer document list includes only booking-linked, private, unexpired, allowlisted files from the customer or staff/admin, not arbitrary agency uploads. No raw file paths or provider payloads in new response groups.
- Native customer invoice types must be configured via the existing `AGENT_CUSTOMER_INVOICE_TYPES` setting. No new invoice is issued. A generated invoice copy is explicitly labelled as such.
- Masked card metadata lookup is limited to transactions with the authenticated customer's payer user ID. It requires the existing Datatrans configuration.
- Maps require the existing Google Routes configuration; live flight status is not implemented and is null.
- Customer rebook, return booking, public sharing and chauffeur SMS write endpoints are **not added** in this read-detail change. Their action flags remain false; agent versions continue unchanged.
- No database migration, new table, new dependency, payment checkout change, or change to existing agent endpoint is required.

### Validation
```sh
npm run syntax:check
npm run agent:selftest
npm run client:booking-details:selftest
npm run build
```

The dependency-free mocked tests verify response shape, direct customers, ownership checks, sensitive-field filtering, pending request flags, payer restrictions and private document handling. They do not replace live MySQL, Google, Datatrans or storage integration testing. In this workspace dependency installation was not possible from the local cache; full npm build/test and live integration remain for staging.
