# Individual agent commission views

The existing agent dashboard `commission` object and `GET /agent/commissions` response retain their routes and JSON keys. They now include only native `agency_commissions` rows attributable to the signed-in agent, from active/completed nondeleted reservations with active details. The agency percentage, native commission amounts and administrative payment ledger remain the authority.

Attribution uses `reservations.created_by_agent_id = agents.id` for bookings from the agent app. For legacy Admin bookings where that field is null, it uses `reservations.user_id = agents.user_id` only when the matched agent belongs to the reservation's agency. An Admin-created booking with an agency selected but an operations user as creator has no verifiable individual agent; it is omitted from individual results. No agency payment or commission record is changed merely by reading an agent screen.

For a journey with base rate 1000, discount 100 and agency commission 10%, the native commission is 90, rounded to a whole amount, matching the client's Vue reservation path. An Admin `is_custom_updated` override is preserved on app edits. Ambiguous duplicate active commission or cost rows now fail with `COMMISSION_REVIEW_REQUIRED` rather than selecting one silently.

`paidAmount` and `dueAmount` remain the native **agency** commission payment allocation for the booking. They do not prove a personal salary/payment to the agent. Recording individual payouts would require an approved allocation source or business rule and a separate payment action. The older Laravel reservation controller also uses a different total-minus-tax basis; this release follows the newer Vue booking formula used by the client Admin flow.
