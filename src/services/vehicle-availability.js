import {BOOKING_POLICY} from './booking-policy.js';
import { query } from '../db/pool.js';
import { LEGACY_SERVICE_TYPES } from './legacy-pricing-rules.js';

export const bookingPolicy=BOOKING_POLICY;
const sqlDateTime=iso=>new Date(iso).toISOString().slice(0,19).replace('T',' ');
// Search only excludes an explicitly zero-seat latest dimension. The actual
// passenger/luggage limit is enforced when selecting and again at checkout.
export const capacitySql=(alias='v')=>`NOT EXISTS (SELECT 1 FROM vehicle_dimensions seats
  WHERE seats.vehicle_id=${alias}.id
    AND seats.id=(SELECT MAX(latest.id) FROM vehicle_dimensions latest WHERE latest.vehicle_id=${alias}.id)
    AND TRIM(seats.seating_capacity) REGEXP '^0+$')`;
// The identical SQL contract is consumed by Laravel SharedBookingPolicy.
export const websiteVehiclePredicate=({alias='v',withDates=false}={})=>
  (bookingPolicy.availabilityBaseSql+(withDates?'\n'+bookingPolicy.availabilityDatesSql:'')).replaceAll('{a}',alias);
// The public client website filters its choices by active/online fleet,
// service, pickup-country coverage and the native reserved-date ledger. City
// is a preference, with the rest of the pickup country as fallback.
export const clientVehiclePredicate=({alias='v',withDates=false}={})=>
  (bookingPolicy.availabilityBaseSql+(withDates?`\nAND NOT EXISTS (
    SELECT 1 FROM vehicle_reserved_dates client_busy
     WHERE client_busy.vehicle_id={a}.id
       AND client_busy.reserved_date BETWEEN DATE(?) AND DATE(?)
  )`:'')).replaceAll('{a}',alias);
export const availabilityDateParams=(startAt,endAt,excludeReservationDetailId=0)=>{
  const start=sqlDateTime(startAt),end=sqlDateTime(endAt),exclude=Number(excludeReservationDetailId)||0;
  return [start,end,start,start,end,exclude,exclude,end,start];
};
export const clientAvailabilityDateParams=(startAt,endAt)=>[sqlDateTime(startAt),sqlDateTime(endAt)];
const listVehicles=async({vehicleClassId,countryId,cityId,cityName,startAt,endAt,connection,excludeReservationDetailId,serviceCode,clientPolicy=false})=>{
  const run=connection?(sql,params)=>connection.execute(sql,params).then(([rows])=>rows):query;
  const predicate=clientPolicy?clientVehiclePredicate({withDates:true}):websiteVehiclePredicate({withDates:true});
  const dateParams=clientPolicy?clientAvailabilityDateParams(startAt,endAt):availabilityDateParams(startAt,endAt,excludeReservationDetailId);
  return run(`SELECT v.id,v.vehicle_class_id AS vehicleClassId,v.title,v.thumbnail,v.model,v.year,
    v.reg_no AS registrationNumber,v.current_location AS currentLocation,v.provider_id AS providerId
    FROM vehicles v WHERE v.vehicle_class_id=? AND ${predicate}
    AND ${capacitySql('v')}
    ORDER BY (EXISTS (SELECT 1 FROM vehicle_original_cities home WHERE home.vehicle_id=v.id AND home.deleted_at IS NULL
      AND home.locality=COALESCE(?,(SELECT name FROM cities WHERE id=?)))) DESC,v.id`,
    [vehicleClassId,LEGACY_SERVICE_TYPES[serviceCode],countryId,...dateParams,cityName??null,cityId??null]);
};
export const listAvailableVehicles=async({vehicleClassId,countryId,cityId,cityName,startAt,endAt,connection,excludeReservationDetailId,serviceCode})=>{
  return listVehicles({vehicleClassId,countryId,cityId,cityName,startAt,endAt,connection,excludeReservationDetailId,serviceCode});
};
export const listClientAvailableVehicles=options=>listVehicles({...options,clientPolicy:true});
export const hasAvailableVehicle=async options=>(await listAvailableVehicles(options)).length>0;
export const availableClassSql=({withDates})=>`AND EXISTS (SELECT 1 FROM vehicles av WHERE av.vehicle_class_id=vc.id AND ${websiteVehiclePredicate({alias:'av',withDates})} AND ${capacitySql('av')})`;
