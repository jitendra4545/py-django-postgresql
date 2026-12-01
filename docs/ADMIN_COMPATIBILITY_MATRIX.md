# Existing Laravel administration compatibility

This is a source and schema review, not a claim of live portal verification. Both services must point to the same native MySQL database. No Laravel files were changed.

| Functionality | Existing portal compatible | Release-v7 implementation | Website change required | Verification |
|---|---|---|---|---|
| Reservation list and details | Native `reservations` ID, service and status | Atomic native parent, detail, cost and vehicle rows already used; preserved | None known for core rows | Static code and schema only |
| Customer and agency | Native `customers`, `agents`, `agencies` | Existing IDs and source metadata preserved | None known | Static only |
| Pickup, drop-off, passenger, luggage | Native detail fields plus mobile metadata on same rows | Existing native writes and native reads preserved | Website edits must maintain mobile-only passenger and luggage metadata to change those values in the app | Static only |
| Vehicle assignment and availability | Native `reservation_vehicles`, reserved dates | Mobile checkout rechecks selected vehicle under lock; latest numeric seats required | Website own search/assignment lacks equivalent capacity filter and shared row-lock discipline | Static only |
| Chauffeur assignment/status | Native driver rows and status table | Existing reconciliation on API access and server interval retained | Website assignment conflict checks can permit overlaps; cross-system concurrency needs client-side fix | Static only |
| Booking edits, prices and additional charges | Native details, costs, options, tax tables | App reads current native legs/costs; native balance checked before payment | Website may not update app-only quote metadata; refresh/requote required | Static only |
| Payments and outstanding balance | `reservation_payments` visible in portal | Verified Datatrans settlement inserts native card-type payment once; app transaction tracks gateway | Existing card detail table expects card fields; no sensitive card data is written; portal must tolerate absent card detail | Unit tested; portal staging pending |
| Invoices | Native invoice tables | Existing invoice adapter reads native invoices; financial changes flag Zoho resync | Laravel invoice generators and observers are not invoked by Node SQL; invoice issue flow must be tested in portal | Static only |
| Cancellation / archive / delete | Native reservation status/deleted flags | Existing app approval and native cancellation path retained; refunds await verification | Website cancellation/deletion during pending gateway payment needs coordination | Static only |
| Activity/history | Native `activity_logs` and mobile status events | Existing events retained; payment confirmation appends native event | Website does not publish Socket.IO updates | Static only |
| Mobile change, cancellation, expense requests | App-specific request tables | Existing authorization and approval rules retained | Existing Laravel UI does not list/review these queues; use release-v7 Operations API or add a website view separately | Static only |

The website's own frontend temporary booking model can use a second MySQL connection. Verify production `DB_DATABASE` and `DB_TWO_DATABASE` against the API database before rollout. A Node process cannot trigger Laravel Eloquent model observers. Website-origin edits are visible through fresh API GETs; they do not automatically send mobile push/socket events. The existing chauffeur assignment synchronizer remains, but a five-second scan is not a general reservation change feed.

**Remaining client-side blockers:** website and API vehicle allocation do not share a single locking protocol; the supplied PHP driver assignment path permits double assignment; the portal cannot approve app-only request queues without a UI or use of the existing Operations API; invoice and refund voucher creation are website workflows; native card payment detail fields are sensitive and intentionally omitted. None can be guaranteed fixed by changing release-v7 alone. Confirm all rows, totals, statuses and portal actions with a staging database copy and a sandbox merchant before rollout.
