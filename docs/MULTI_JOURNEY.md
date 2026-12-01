# Multi-journey booking on existing APIs

Create one draft for either TRANSFER or CHAUFFEUR. Put 1–20 journeys in `details.legs`. Each leg may specify `vehicleClassId` and optional `vehicleId`; the existing top-level fields remain defaults for older clients. Omit `vehicleId` to let the backend choose an available physical vehicle. Pickup, drop-off and dates belong to the leg. Passenger and extras remain shared across legs. PUT replaces the draft details and invalidates its earlier quote.

Quote uses per-leg availability, actual capacity, distance and price. Checkout rechecks each physical vehicle, stores one `reservations` parent and one `reservation_details`, `reservation_costs`, `reservation_vehicles` record per journey. `quote.total` is charged once through the existing Datatrans checkout. Only verified paid/settled status confirms automatically; PAY_LATER is rejected. Operations may assign chauffeurs per detail.

No new table or column is required in the pre-combined release v7 schema. The `/bookings/orders/*` endpoints are not installed. Historical Pay Later rows can still be read, but new Pay Later checkouts are disabled. For different service types use different reservations.
