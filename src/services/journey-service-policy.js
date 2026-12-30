import { AppError } from '../common/errors.js';

// Keep the legacy reservation type unchanged. Only the mobile journey metadata
// distinguishes the two compatible services; pre-existing rows inherit the parent.
export const JOURNEY_SERVICE_KEY = '_dlJourneyServiceCode';
export const isDrivenService = code => ['TRANSFER', 'CHAUFFEUR'].includes(code);
export const journeyServiceCode = (primary, leg) => leg.serviceCode ?? primary;

export function validateJourneyServices(primary, legs, { allowMixed = true } = {}) {
  const codes = legs.map(leg => journeyServiceCode(primary, leg));
  if (codes.some(code => code !== primary && !(isDrivenService(primary) && isDrivenService(code))))
    throw new AppError(422, 'INCOMPATIBLE_JOURNEY_SERVICE', 'Only transfer and chauffeur journeys may be combined');
  const mixed = new Set(codes).size > 1;
  if (codes.some(code => code !== primary) && !mixed)
    throw new AppError(422, 'PRIMARY_SERVICE_REQUIRED', 'At least one journey must match the draft service; create a new draft to change the primary service');
  if (mixed && !allowMixed)
    throw new AppError(403, 'MIXED_SERVICE_AGENT_REQUIRED', 'Mixed-service bookings are available to agency agents');
  if (mixed) {
    for (const [index, leg] of legs.entries()) {
      const code = codes[index];
      if (code === 'TRANSFER' && !leg.dropoff?.address)
        throw new AppError(422, 'TRANSFER_DESTINATION_REQUIRED', 'Every transfer journey requires a drop-off address');
      if (code === 'TRANSFER' && leg.requestedHours != null)
        throw new AppError(422, 'TRANSFER_HOURS_NOT_SUPPORTED', 'Requested hours are only applicable to chauffeur journeys');
      if (leg.endAt && Date.parse(leg.endAt) <= Date.parse(leg.startAt))
        throw new AppError(422, 'INVALID_BOOKING_DATES', 'Journey end must be after pickup');
    }
  }
  return mixed;
}

export function journeyServiceSummary(primary, codes) {
  const distinct = [...new Set(codes.length ? codes : [primary])];
  const serviceCodes = distinct.includes(primary) ? [primary, ...distinct.filter(code => code !== primary)] : distinct;
  return { serviceCodes, isMixedService: serviceCodes.length > 1 };
}

function pickupObject(value) {
  try {
    const parsed = typeof value === 'string' || Buffer.isBuffer(value) ? JSON.parse(value.toString()) : value;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}

export function storedJourneyService(primary, pickupDetails) {
  const code = pickupObject(pickupDetails)[JOURNEY_SERVICE_KEY];
  return isDrivenService(primary) && isDrivenService(code) ? code : primary;
}

// Persist the marker only for mixed bookings, not old/single-service records.
export const pickupWithJourneyService = (pickup, serviceCode, mixed) => ({
  ...pickup, ...(mixed ? { [JOURNEY_SERVICE_KEY]: serviceCode } : {}),
});

export function preserveJourneyServicePickup(pickup, oldPickupDetails, primary) {
  const saved = pickupObject(oldPickupDetails)[JOURNEY_SERVICE_KEY];
  return pickupWithJourneyService(pickup, storedJourneyService(primary, oldPickupDetails),
    isDrivenService(primary) && isDrivenService(saved));
}

export const nativeJourneyServiceTypeSql = (detailAlias = 'd', parentAlias = 'r') => {
  const pickup = detailAlias + '.pickup_details';
  const marker = `CASE WHEN JSON_VALID(${pickup}) THEN JSON_UNQUOTE(JSON_EXTRACT(${pickup},'$.${JOURNEY_SERVICE_KEY}')) ELSE NULL END`;
  return `CASE WHEN ${parentAlias}.service_type IN (1,3) THEN
    CASE (${marker}) WHEN 'CHAUFFEUR' THEN 1 WHEN 'TRANSFER' THEN 3 ELSE ${parentAlias}.service_type END
    ELSE ${parentAlias}.service_type END`;
};
export const nativeJourneyServiceCodeSql = (detailAlias = 'd', parentAlias = 'r') =>
  `CASE (${nativeJourneyServiceTypeSql(detailAlias, parentAlias)})
    WHEN 1 THEN 'CHAUFFEUR' WHEN 2 THEN 'CAR_RENTAL' WHEN 3 THEN 'TRANSFER' ELSE ${parentAlias}.service_code END`;

export const nativeHasMixedServiceSql = (parentAlias = 'r') =>
  `(${parentAlias}.service_type IN (1,3) AND EXISTS (SELECT 1 FROM reservation_details mx
    WHERE mx.reservation_id=${parentAlias}.id AND mx.status=1 AND mx.deleted_at IS NULL
    AND COALESCE(mx.is_extra_service,0)=0 AND (${nativeJourneyServiceTypeSql('mx',parentAlias)})<>${parentAlias}.service_type))`;

export function listJourneyServiceSummary(primary, mixed) {
  return journeyServiceSummary(primary, Number(mixed) ? [primary, primary === 'TRANSFER' ? 'CHAUFFEUR' : 'TRANSFER'] : [primary]);
}
