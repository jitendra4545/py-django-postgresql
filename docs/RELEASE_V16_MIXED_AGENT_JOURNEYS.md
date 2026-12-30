# Release v16 — Mixed transfer + chauffeur agent reservations

Base: release v15 checkout-payment fixes, package version 2.8.6. This is an opt-in **agent app API** feature, not a change to the old PHP website or mobile UI source. Existing route names, single-service requests, payment initiation/retry, native payment allocation, reservation number, customer/agency access, chauffeur status aggregation and existing DB schema are retained.

## API contract

1. POST /api/v1/bookings/drafts with the selected customer and primary service, e.g. `{"customerId":8328,"serviceCode":"TRANSFER"}`. Use the actual customer ID linked to the authenticated agent.
2. PUT /api/v1/bookings/drafts/:draftId/details with one to twenty journeys. New optional `legs[].serviceCode` accepts `TRANSFER`, `CHAUFFEUR`, or the unchanged single-service `CAR_RENTAL`. Omission inherits the primary service. Only agents may combine transfer and chauffeur. At least one leg must match the primary service; any combination involving car rental is rejected.
3. POST /api/v1/bookings/drafts/:draftId/quote: existing rate calculation by each leg's service, class, country, duration, extras and verified distance. The response adds `legs[].serviceCode`, `serviceCodes`, `isMixedService`. One currency and combined total. Changing a service requires saving updated draft details and getting a fresh quote.
4. POST /api/v1/bookings/drafts/:draftId/checkout with `{"paymentOption":"PAY_NOW"}` and the normal Idempotency-Key. Existing checkout response is unchanged: one bookingId, paymentId, provider transaction, and action. Follow `nextAction`; do not launch a cached session or retry when REVIEW_REQUIRED.
5. GET /api/v1/agent/bookings/:reservationId returns `journeys[].serviceCode`, `serviceCodes`, `isMixedService`. GET /api/v1/bookings/:reservationId exposes the same additive metadata in customer details and the existing `legs[]`. The top-level `serviceCode` stays compatible and represents the original primary service, not every journey.
6. Existing per-leg operations assignment endpoints and chauffeur status endpoints are unchanged. Operations use the leg's effective service for vehicle eligibility and driver window. Existing payment-breakdown endpoints return the correct TRIP vs HOUR section. Agent lists, quote lists, and quote detail return mixed-service metadata. Transfer-only Book Return is disabled for mixed reservations; ordinary Rebook preserves per-leg service and chauffeur hours.

### Example PUT details (illustrative IDs, use actual catalog class/country/city IDs and current availability)

```json
{
  "passenger": {
    "fullName": "Example Passenger",
    "phone": "+41000000000",
    "count": 2,
    "luggageCount": 1
  },
  "legs": [
    {
      "serviceCode": "TRANSFER",
      "vehicleClassId": 60,
      "startAt": "2027-01-05T10:00:00Z",
      "endAt": "2027-01-05T11:00:00Z",
      "pickup": {"address":"Zurich Airport","countryId":3,"cityId":25},
      "dropoff": {"address":"Zurich Hotel","countryId":3,"cityId":26}
    },
    {
      "serviceCode": "CHAUFFEUR",
      "vehicleClassId": 12,
      "startAt": "2027-01-06T09:00:00Z",
      "requestedHours": 5,
      "pickup": {"address":"Zurich Hotel","countryId":3,"cityId":26},
      "dropoff": {"address":"Zurich Airport","countryId":3,"cityId":25}
    }
  ],
  "options": []
}
```

A quote for this example would contain service-specific sections; amounts below are illustrative only, not fixed rates.

```json
{
  "quoteId": 123,
  "currency": "CHF",
  "serviceCodes": ["TRANSFER", "CHAUFFEUR"],
  "isMixedService": true,
  "total": 750,
  "legs": [
    {"sequenceNo":1,"serviceCode":"TRANSFER","billableUnits":1,"lines":{"total":250}},
    {"sequenceNo":2,"serviceCode":"CHAUFFEUR","billableUnits":5,"billableHours":5,"lines":{"total":500}}
  ]
}
```

### Frontend implementation checklist

- In the agent itinerary editor, add a Transfer / Chauffeur picker on **each journey**; initialize the first to the selected draft service. Existing bookings need no change to requests.
- When a journey changes service, clear its vehicle/class and incompatible extras; request the existing catalog/availability/options using that service. Keep other journey selections.
- Transfers display pickup, destination, schedule; chauffeur journeys display the selected hourly package and its normalized end. Omit requestedHours on transfers. All mixed transfer journeys require a destination.
- In review, render quote.legs and price sections using each leg's serviceCode. Show one combined amount and existing checkout actions.
- Booking lists may display a Mixed services label when isMixedService is true; booking details and chauffeur screens use each journey's serviceCode. Do not treat the primary serviceCode as the type of every journey.
- Preserve the existing first-time/retry payment contract and idempotency behavior. This release does not address the separate production Datatrans reconciliation issue for payment 185.

## Storage and compatibility

There is no SQL migration. The existing reservations.service_type and service_code remain the primary service (1=chauffeur or 3=transfer). For mixed reservations only, reservation_details.pickup_details carries an internal `_dlJourneyServiceCode` marker for each leg. It is not a new column or new service type. Normalized pickup API objects omit the marker; the effective type is exposed through serviceCode. Existing rows without a marker inherit the native parent type. Approved app changes preserve the marker and use the appropriate service for repricing. An extra charge on a mixed booking requires reservationDetailsId to select the correct tax context.

The old Laravel/PHP website in the supplied project assumes a single parent service in its vehicle selection, editing and reporting flows. That separate application is not modified here. Do not edit or reprice a mixed reservation through a legacy web workflow before it has been adapted and verified; otherwise it may misclassify journeys or overwrite their metadata. Use the updated app/operations APIs for mixed reservations. Existing single-service web bookings are unaffected by the new opt-in input.

## Verification

Run npm run build, npm run agent:selftest, npm run client:booking-details:selftest. Dedicated mixed-journey fixtures exercise actual transfer and hourly pricing against mocked native tables, service-specific tax and vehicle criteria, combined payment initialization, agent-only access, rebooking, price section labels, and no duplicate reservation on failed validation. Live MySQL/Datatrans and mobile/web UI are not available in this workspace. Before enabling the picker in production, perform staging end-to-end testing using your actual database and Datatrans sandbox, including existing transfer, chauffeur and rental journeys and the new mixed reservation.

### Release validation result (30 December 2026)

- `npm run build`: PASS — 188 JavaScript files syntax checked, 137 API operations matched, route contract gate passed, ESLint passed; 255 tests passed in 35 test files.
- `npm run agent:selftest`: PASS — 18 tests.
- `npm run client:booking-details:selftest`: PASS — 6 tests.
- The payment retry module, checkout response helper and journey status aggregation module are byte-for-byte identical to release v15.
- No live database or Datatrans transaction was executed, and the React Native source was not supplied.
