# Extras per journey on one reservation

Use the existing client or agent draft endpoints: `POST /bookings/drafts`, `PUT /bookings/drafts/{draftId}/details`, `POST /bookings/drafts/{draftId}/quote`, then `POST /bookings/drafts/{draftId}/checkout` with `PAY_NOW`. All journeys in the draft use the same service type (Transfer or Chauffeur), one reservation ID, and one combined payment.

Each `details.legs[]` may now provide `options: [{"optionId": 11, "quantity": 2}]` and `insuranceType`. Each leg also retains its own route, class, and vehicle. `leg.options: []` explicitly chooses no extras; if omitted, the optional top-level `details.options` default applies for compatibility. A leg's `insuranceType` overrides the optional top-level coverage. Quote pricing checks that each option belongs to the leg's class, then sums the leg totals. Checkout stores each quoted extra against that leg's native `reservation_details` row and rechecks vehicle availability and quote freshness.

Example: `{"vehicleClassId":60,"passenger":{"fullName":"Test Passenger","phone":"+41790000000","count":1},"legs":[{"startAt":"2027-01-02T10:00:00Z","endAt":"2027-01-02T11:00:00Z","pickup":{"address":"Geneva Airport","countryId":3,"cityId":56},"dropoff":{"address":"Geneva Centre","countryId":3,"cityId":25},"options":[{"optionId":11,"quantity":2}]},{"startAt":"2027-01-03T10:00:00Z","endAt":"2027-01-03T11:00:00Z","pickup":{"address":"Zurich Airport","countryId":3,"cityId":25},"dropoff":{"address":"Zurich Centre","countryId":3,"cityId":25},"vehicleClassId":62,"options":[]}]}`. Use actual option IDs offered by `GET /catalog/vehicle-classes/{vehicleClassId}/booking-options`.

Editing draft details invalidates its quote. Request a new quote before checkout. No DB change is needed for this feature.
