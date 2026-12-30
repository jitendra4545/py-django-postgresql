import { storedJourneyService, journeyServiceSummary, nativeHasMixedServiceSql, nativeJourneyServiceCodeSql, listJourneyServiceSummary } from './journey-service-policy.js';
import { one, query } from '../db/pool.js';
import { ROLES } from '../config/constants.js';
import { env } from '../config/env.js';
import { AppError, notFound } from '../common/errors.js';
import { nativeServiceCodeSql, nativeCurrencySql, nativeLifecycleSql, nativeLegStatusSql } from './legacy-reservation-adapter.js';
import { nativeStatusToMobile } from './native-status-mapping.js';
import { bookingListStatusCondition } from './booking-list-status.js';
import { describePricingSection } from './payment-breakdown.js';
import { pageResponse } from '../common/pagination.js';
import { text, numeric, dateOnly, timeOnly, money, passengerView, safeLocation, paymentStatus, rentalDrivers, activeStatus, bookableService } from './agent-booking-policy.js';

// Scope is applied before reading any personal data. No agency-wide fallback.
export const scopeSql = `r.agency_id=? AND r.deleted_at IS NULL AND c.deleted_at IS NULL
 AND (c.agency_id IS NULL OR c.agency_id=r.agency_id)
 AND EXISTS (SELECT 1 FROM app_agent_customer_assignments ac JOIN agents a ON a.id=ac.agent_id
 JOIN agencies ag ON ag.id=a.agency_id JOIN users u ON u.id=a.user_id
 WHERE ac.customer_id=r.customer_id AND ac.agency_id=r.agency_id AND ac.agent_id=? AND ac.status='ACTIVE'
 AND a.agency_id=r.agency_id AND a.deleted_at IS NULL AND ag.deleted_at IS NULL AND ag.status=1
 AND u.id=? AND u.role=4 AND u.status=0 AND u.deleted_at IS NULL)`;
export const scopeParams = auth=>[auth.agencyId,auth.agentId,auth.userId];
const activeLeg = alias=>`${alias}.status=1 AND ${alias}.deleted_at IS NULL AND COALESCE(${alias}.is_extra_service,0)=0`;
const costJoin=`LEFT JOIN (SELECT rc.reservation_id,COUNT(*) AS costCount,SUM(rc.total_amount) AS total,SUM(rc.total_tax) AS tax FROM reservation_costs rc JOIN reservation_details d ON d.id=rc.reservation_details_id AND d.reservation_id=rc.reservation_id AND d.status=1 AND d.deleted_at IS NULL WHERE rc.status=1 GROUP BY rc.reservation_id) cost ON cost.reservation_id=r.id
 LEFT JOIN (SELECT reservation_id,SUM(payment_amount) AS paid FROM reservation_payments WHERE status=1 AND deleted_at IS NULL AND (custom_invoices IS NULL OR custom_invoices=0) GROUP BY reservation_id) receipt ON receipt.reservation_id=r.id`;
const paymentSql=`CASE WHEN COALESCE(cost.costCount,0)=0 THEN 'UNKNOWN' WHEN r.payment_status=${Number(env.LEGACY_PAID_PAYMENT_STATUS)} AND COALESCE(receipt.paid,0)=0 AND cost.total>0 THEN 'REVIEW_REQUIRED' WHEN cost.total>0 AND COALESCE(receipt.paid,0)>=cost.total THEN 'PAID' WHEN COALESCE(receipt.paid,0)>0 AND receipt.paid<cost.total THEN 'PARTIALLY_PAID' WHEN cost.total=0 AND COALESCE(receipt.paid,0)=0 THEN 'NO_PAYMENT_REQUIRED' ELSE 'UNPAID' END`;
const headerColumns=`r.id,r.reservation_no AS reservationNo,r.customer_id AS customerId,r.agency_id AS agencyId,${nativeServiceCodeSql()} AS serviceCode,${nativeLifecycleSql()} AS status,${nativeCurrencySql()} AS currency,r.payment_status AS legacyPaymentStatus,r.created_at AS createdAt,r.updated_at AS updatedAt,COALESCE(r.source_channel,'WEBSITE') AS sourceChannel`;
const firstLegJoin=`LEFT JOIN reservation_details f ON f.id=(SELECT d.id FROM reservation_details d WHERE d.reservation_id=r.id AND ${activeLeg('d')} ORDER BY COALESCE(d.sequence_no,d.id),d.id LIMIT 1)`;
const firstVehicleJoin=`LEFT JOIN reservation_vehicles rv ON rv.id=(SELECT v1.id FROM reservation_vehicles v1 WHERE v1.reservation_id=r.id AND v1.reservation_details_id=f.id AND v1.status=1 AND v1.deleted_at IS NULL ORDER BY v1.id DESC LIMIT 1) LEFT JOIN vehicles v ON v.id=rv.vehicle_id AND v.deleted_at IS NULL LEFT JOIN vehicle_classes vc ON vc.id=COALESCE(v.vehicle_class_id,f.vehicle_class_id) AND vc.deleted_at IS NULL`;
const guestName=`CASE WHEN JSON_VALID(f.service_details) THEN COALESCE(JSON_UNQUOTE(JSON_EXTRACT(f.service_details,'$.fullName')),JSON_UNQUOTE(JSON_EXTRACT(f.service_details,'$.full_name')),JSON_UNQUOTE(JSON_EXTRACT(f.service_details,'$.name'))) ELSE NULL END`;
const listFrom=`FROM reservations r JOIN customers c ON c.id=r.customer_id ${firstLegJoin} ${costJoin} ${firstVehicleJoin} LEFT JOIN countries country ON country.id=f.pick_up_country_id`;
export async function listAgentBookings(auth,filters){
  const {page,perPage}=filters,where=[scopeSql],params=scopeParams(auth);
  const add=(clause,...values)=>{where.push(clause);params.push(...values);};
  if(filters.search)add(`(r.reservation_no LIKE ? OR c.full_name LIKE ? OR ${guestName} LIKE ?)`,...Array(3).fill(`%${filters.search}%`));
  if(filters.bookingNumber)add('r.reservation_no LIKE ?',`%${filters.bookingNumber}%`);
  if(filters.clientName)add(`(c.full_name LIKE ? OR ${guestName} LIKE ?)`,`%${filters.clientName}%`,`%${filters.clientName}%`);
  if(filters.serviceCode)add(`(${nativeServiceCodeSql()}=? OR EXISTS (SELECT 1 FROM reservation_details sc WHERE sc.reservation_id=r.id AND ${activeLeg('sc')} AND ${nativeJourneyServiceCodeSql('sc')}=?))`,filters.serviceCode,filters.serviceCode);
  if(filters.status){const condition=bookingListStatusCondition(filters.status);if(condition.clause)add(condition.clause,...condition.params);}
  if(filters.paymentStatus)add(`${paymentSql}=?`,filters.paymentStatus);
  if(filters.from||filters.to){const conditions=['dl.reservation_id=r.id',activeLeg('dl')];const dates=[];if(filters.from){conditions.push('dl.pick_up_date>=?');dates.push(filters.from);}if(filters.to){conditions.push('dl.pick_up_date<=?');dates.push(filters.to);}add(`EXISTS (SELECT 1 FROM reservation_details dl WHERE ${conditions.join(' AND ')})`,...dates);}
  const predicate=where.join(' AND ');
  const [items,count]=await Promise.all([query(`SELECT ${headerColumns},${nativeHasMixedServiceSql()} AS mixedServiceFlag,c.full_name AS customerName,${guestName} AS passengerName,${paymentSql} AS paymentStatus,cost.total AS totalAmount,COALESCE(receipt.paid,0) AS paidAmount,f.id AS journeyId,f.pick_up_location AS pickupAddress,f.drop_off_location AS dropoffAddress,f.pick_up_date AS pickupDate,f.pick_up_time AS pickupTime,f.drop_off_date AS dropoffDate,f.drop_off_time AS dropoffTime,(SELECT COUNT(*) FROM reservation_details dl WHERE dl.reservation_id=r.id AND ${activeLeg('dl')}) AS journeyCount,f.pick_up_city AS city,country.name AS country,f.approximate_distance AS distanceKm,v.id AS vehicleId,COALESCE(v.vehicle_class_id,f.vehicle_class_id) AS vehicleClassId,vc.title AS vehicleCategory,v.model AS vehicleModel,COALESCE(v.thumbnail,vc.image) AS vehicleImage FROM reservations r JOIN customers c ON c.id=r.customer_id ${firstLegJoin} ${costJoin} ${firstVehicleJoin} LEFT JOIN countries country ON country.id=f.pick_up_country_id WHERE ${predicate} ORDER BY r.created_at DESC,r.id DESC LIMIT ? OFFSET ?`,[...params,perPage,(page-1)*perPage]),one(`SELECT COUNT(*) AS total ${listFrom} WHERE ${predicate}`,params)]);
  return pageResponse(items.map(({mixedServiceFlag,...x})=>({...x,...listJourneyServiceSummary(x.serviceCode,mixedServiceFlag),pickupDate:dateOnly(x.pickupDate),dropoffDate:dateOnly(x.dropoffDate),routePreviewPath:x.journeyId?`/agent/bookings/${x.id}/journeys/${x.journeyId}/route`:null,passengerName:text(x.passengerName,191),actions:{canRebook:bookableService(x.serviceCode)&&!!x.journeyId,canBookReturn:x.serviceCode==='TRANSFER'&&!Number(mixedServiceFlag)&&!!x.dropoffAddress}})),Number(count.total),page,perPage);
}
export async function getAgentBookingHeader(auth,id){
  const r=await one(`SELECT ${headerColumns},r.special_note AS notes,r.is_pick_up_and_collection AS isPickupAndCollection,r.additional_driver AS additionalDriver,r.created_by_agent_id AS createdByAgentId,r.created_by_user_id AS createdByUserId,r.user_id AS nativeUserId,r.payment_method AS paymentMethod,c.full_name AS customerName,c.email AS customerEmail,c.phone_no AS customerPhone,c.date_of_birth AS dateOfBirth,c.address_one AS addressOne,c.address_two AS addressTwo,c.city AS billingCity,c.state AS billingState,c.zip_code AS postalCode,c.country AS billingCountry,ag.name AS agencyName,ag.logo AS agencyLogo,ag.address_one AS agencyAddressOne,ag.address_two AS agencyAddressTwo,ag.city AS agencyCity,ag.state AS agencyState,ag.agency_tax_id AS agencyTaxId,ag.agency_reg_no AS agencyRegistrationNo,acountry.name AS agencyCountry,COALESCE(a.id,legacyAgent.id) AS bookedByAgentId,COALESCE(a.full_name,legacyAgent.full_name) AS bookedByName,COALESCE(a.email,legacyAgent.email) AS bookedByEmail,COALESCE(a.phone,legacyAgent.phone) AS bookedByPhone FROM reservations r JOIN customers c ON c.id=r.customer_id JOIN agencies ag ON ag.id=r.agency_id LEFT JOIN countries acountry ON acountry.id=ag.country_id LEFT JOIN agents a ON a.id=r.created_by_agent_id AND a.agency_id=r.agency_id LEFT JOIN agents legacyAgent ON legacyAgent.id=(SELECT la.id FROM agents la WHERE la.user_id=r.user_id AND la.agency_id=r.agency_id ORDER BY la.id LIMIT 1) WHERE r.id=? AND ${scopeSql}`,[id,...scopeParams(auth)]);
  if(!r)throw notFound('Booking not found in your roster');return r;
}
// Client ownership is independent of agency membership. Do not select private
// agency billing or employee contact details for the customer view.
export async function getClientBookingHeader(auth,id){
  if(auth.role!==ROLES.CLIENT||!auth.customerId||!auth.userId)throw notFound('Booking not found');
  const r=await one(`SELECT ${headerColumns},r.special_note AS notes,r.is_pick_up_and_collection AS isPickupAndCollection,
    r.additional_driver AS additionalDriver,r.payment_method AS paymentMethod,c.full_name AS customerName,
    c.email AS customerEmail,c.phone_no AS customerPhone,c.date_of_birth AS dateOfBirth,c.address_one AS addressOne,
    c.address_two AS addressTwo,c.city AS billingCity,c.state AS billingState,c.zip_code AS postalCode,c.country AS billingCountry,
    ag.name AS agencyName,ag.logo AS agencyLogo
    FROM reservations r JOIN customers c ON c.id=r.customer_id AND c.deleted_at IS NULL
    LEFT JOIN agencies ag ON ag.id=r.agency_id AND ag.deleted_at IS NULL
    WHERE r.id=? AND r.customer_id=? AND c.user_id=? AND r.deleted_at IS NULL`,[id,auth.customerId,auth.userId]);
  if(!r)throw notFound('Booking not found');return r;
}
export const getDetailedBookingHeader=(auth,id)=>auth.role===ROLES.CLIENT
  ?getClientBookingHeader(auth,id):getAgentBookingHeader(auth,id);
export const detailedBookingPath=(auth,id)=>`/${auth.role===ROLES.CLIENT?'client':'agent'}/bookings/${id}`;
const activityMessages={CONFIRMED:'Booking confirmed',ASSIGNED:'Chauffeur assigned',OFFERED:'Chauffeur assignment offered',ACKNOWLEDGED:'Chauffeur acknowledged assignment',PREPARING:'Chauffeur preparing',ON_THE_WAY:'Chauffeur on the way',ARRIVED:'Chauffeur arrived at pickup',WAITING:'Chauffeur waiting',PASSENGER_ONBOARD:'Passenger on board',IN_SERVICE:'Journey in progress',AT_STOP:'Passenger at stop',DROPOFF_REACHED:'Passenger dropped off',COMPLETED:'Journey completed',CANCELLED:'Booking or journey cancelled',NO_SHOW:'Passenger no-show',PAYMENT_PENDING:'Payment pending',PAYMENT_FAILED:'Payment failed',PAYMENT_DUE:'Payment due',CHANGE_REQUESTED:'Booking change requested',CANCELLATION_REQUESTED:'Cancellation requested',CHANGE_PAYMENT_PENDING:'Additional payment pending',REJECTED:'Booking rejected',REFUNDED:'Payment refunded',PAID:'Payment received'};
const actionLabel=value=>String(value??'').toUpperCase().replace(/[^A-Z0-9_ -]/g,'').replaceAll('-','_').slice(0,100)||'UPDATED';
export async function loadAgentActivity(id){
  const [logs,history]=await Promise.all([
    query(`SELECT a.id,a.mobile_event_id AS mobileEventId,a.mobile_reservation_details_id AS legId,a.mobile_assignment_id AS assignmentId,a.mobile_event_status AS mobileStatus,a.action,a.feature_name AS feature,a.user_id AS actorUserId,a.mobile_latitude AS latitude,a.mobile_longitude AS longitude,COALESCE(a.mobile_occurred_at,a.created_at) AS occurredAt FROM activity_logs a WHERE a.subject_type='Reservation' AND a.subject_id=? ORDER BY a.created_at DESC,a.id DESC LIMIT 1000`,[id]),
    query(`SELECT h.id,h.mobile_event_id AS mobileEventId,h.reservation_details_id AS legId,h.driver_id AS driverId,COALESCE(s.slug,h.status) AS status,h.created_at AS occurredAt FROM reservation_driver_statuses h LEFT JOIN reservation_statuses s ON s.id=h.reservation_status_id WHERE h.reservation_id=? ORDER BY h.created_at DESC,h.id DESC LIMIT 1000`,[id])]);
  const seen=new Set(logs.filter(x=>x.mobileEventId!=null).map(x=>String(x.mobileEventId)));
  const events=logs.map(x=>{const type=actionLabel(x.mobileStatus??x.action);return {id:`audit:${x.id}`,journeyId:x.legId,assignmentId:x.assignmentId,type,message:activityMessages[type]??(x.mobileStatus?'Booking status updated':'Booking activity recorded'),occurredAt:x.occurredAt,actorUserId:x.actorUserId,location:x.mobileStatus&&x.latitude!=null&&x.longitude!=null?{latitude:x.latitude,longitude:x.longitude}:null,source:x.mobileStatus?'MOBILE':'NATIVE_ADMIN'};});
  for(const h of history){if(h.mobileEventId!=null&&seen.has(String(h.mobileEventId)))continue;const type=actionLabel(nativeStatusToMobile(h.status,{driverHistory:true}));events.push({id:`driver:${h.id}`,journeyId:h.legId,driverId:h.driverId,type,message:activityMessages[type]??'Chauffeur status updated',occurredAt:h.occurredAt,source:'NATIVE_DRIVER'});}
  return events.sort((a,b)=>new Date(a.occurredAt)-new Date(b.occurredAt)||a.id.localeCompare(b.id));
}
export async function loadAgentBooking(auth,id){
  const r=await getAgentBookingHeader(auth,id);
  return loadDetailedBookingFromHeader(r,id,`/agent/bookings/${id}`);
}
export async function loadClientBooking(auth,id){
  const r=await getClientBookingHeader(auth,id);
  const view=await loadDetailedBookingFromHeader(r,id,detailedBookingPath(auth,id),auth.userId);
  // Keep the same shape without exposing direct driver contacts or internal
  // agency billing/employee information. Masked calling remains available.
  for(const j of view.journeys){
    j.chauffeurs=j.chauffeurs.map(c=>({...c,phone:null}));
    j.chauffeur=j.chauffeurs[0]??null;
  }
  view.agency=r.agencyId?{id:r.agencyId,name:r.agencyName??null,logo:r.agencyLogo??null}:null;
  view.bookedBy=null;
  view.billing.agency=null;
  view.activity=clientActivity(view.activity);
  view.actions={...view.actions,canRebook:false,canBookReturn:false,canShare:false,canSendChauffeurDetails:false};
  return view;
}
export function clientActivity(events){
  // Expose customer-relevant state history only, not staff user IDs, internal
  // action names or historical driver coordinates.
  return events.filter(e=>Object.hasOwn(activityMessages,e.type)).map(e=>({
    id:e.id,journeyId:e.journeyId??null,assignmentId:e.assignmentId??null,type:e.type,
    message:activityMessages[e.type],occurredAt:e.occurredAt,source:e.source
  }));
}
async function loadDetailedBookingFromHeader(r,id,basePath,clientUserId=null){
  const [legs,vehicles,drivers,stops,flights,costs,options,receipts,payments,events,insurance]=await Promise.all([
    query(`SELECT d.id,d.sequence_no,d.old_detail_id,d.days,d.is_hourly,d.approximate_distance,d.pick_up_location,d.drop_off_location,d.pick_up_date,d.drop_off_date,d.pick_up_time,d.drop_off_time,d.pick_up_country_id,d.drop_off_country_id,d.pick_up_city_id,d.drop_off_city_id,d.pick_up_city,d.drop_off_city,d.service_details,d.passenger_count,d.luggage_count,d.pickup_details,d.dropoff_details,d.flight_number,d.vehicle_class_id,d.special_note,${nativeLegStatusSql('d')} AS status,p.name AS pickupCountry,q.name AS dropoffCountry,vc.title AS selectedCategory,vc.image AS selectedImage FROM reservation_details d LEFT JOIN countries p ON p.id=d.pick_up_country_id LEFT JOIN countries q ON q.id=d.drop_off_country_id LEFT JOIN vehicle_classes vc ON vc.id=d.vehicle_class_id WHERE d.reservation_id=? AND ${activeLeg('d')} ORDER BY COALESCE(d.sequence_no,d.id),d.id`,[id]),
    query(`SELECT rv.id AS assignmentId,rv.reservation_details_id AS legId,v.id,v.vehicle_class_id AS vehicleClassId,v.title,v.model,v.reg_no AS registrationNumber,COALESCE(v.thumbnail,vc.image) AS imageUrl,vc.title AS category,dim.seating_capacity AS passengerCapacity,dim.boot_capacity AS luggageCapacity FROM reservation_vehicles rv JOIN vehicles v ON v.id=rv.vehicle_id AND v.deleted_at IS NULL LEFT JOIN vehicle_classes vc ON vc.id=v.vehicle_class_id LEFT JOIN vehicle_dimensions dim ON dim.id=(SELECT vd.id FROM vehicle_dimensions vd WHERE vd.vehicle_id=v.id ORDER BY vd.id DESC LIMIT 1) WHERE rv.reservation_id=? AND rv.status=1 AND rv.deleted_at IS NULL ORDER BY rv.id DESC`,[id]),
    query(`SELECT rd.id AS nativeAssignmentId,rd.reservation_details_id AS legId,rd.pick_up_driver_id AS pickupDriverId,rd.drop_off_driver_id AS dropoffDriverId,pu.full_name AS pickupName,pu.phone AS pickupPhone,pu.photo AS pickupPhoto,dr.full_name AS dropoffName,dr.phone AS dropoffPhone,dr.photo AS dropoffPhoto FROM reservation_drivers rd LEFT JOIN drivers pu ON pu.id=rd.pick_up_driver_id AND pu.deleted_at IS NULL LEFT JOIN drivers dr ON dr.id=rd.drop_off_driver_id AND dr.deleted_at IS NULL WHERE rd.reservation_id=? AND rd.status=1 AND rd.deleted_at IS NULL ORDER BY rd.id DESC`,[id]),
    query(`SELECT id,reservation_details_id AS legId,full_address AS address,country_id AS countryId,city,distance,duration,sort_numer AS sequenceNo FROM reservation_itineraries WHERE reservation_id=? AND status=1 ORDER BY sort_numer,id`,[id]),
    query(`SELECT id,reservation_details_id AS legId,flight_number AS flightNumber,departure_time AS departureTime,arrival_time AS arrivalTime,terminal,countries_to_visit AS countriesToVisit FROM reservation_flight_numbers WHERE reservation_id=? ORDER BY id DESC`,[id]),
    query(`SELECT c.reservation_details_id AS legId,c.base_rate AS baseRate,c.optional_cost AS optionalCost,c.one_way_drop_off_charge AS oneWayCharge,c.car_with_driver_extra_cost AS chauffeurExtraCost,c.insurance_cost AS insuranceCost,c.discount,c.total_tax AS totalTax,c.total_amount AS total,d.days,d.is_extra_service AS isExtraService,d.approximate_distance AS distanceKm,(SELECT rt.tax FROM reservation_taxes rt WHERE rt.reservation_details_id=d.id AND rt.status=1 ORDER BY rt.id DESC LIMIT 1) AS taxRate FROM reservation_costs c JOIN reservation_details d ON d.id=c.reservation_details_id AND d.reservation_id=c.reservation_id AND d.status=1 AND d.deleted_at IS NULL WHERE c.reservation_id=? AND c.status=1 ORDER BY COALESCE(d.sequence_no,d.id),c.id`,[id]),
    query(`SELECT reservation_details_id AS legId,rental_option_id AS optionId,rental_option_text AS title,quantity,amount AS unitAmount,total_amount AS amount,based_on AS basedOn,rate_type AS rateType FROM reservation_optional_costs WHERE reservation_id=? AND status=1 AND deleted_at IS NULL ORDER BY id`,[id]),
    query(`SELECT id,payment_amount AS amount,payment_type AS paymentType,payment_date AS paidAt FROM reservation_payments WHERE reservation_id=? AND status=1 AND deleted_at IS NULL AND (custom_invoices IS NULL OR custom_invoices=0) ORDER BY id`,[id]),
    query(`SELECT id,provider,amount,currency,status,created_at AS createdAt,user_id AS payerUserId FROM app_payment_transactions WHERE reservation_id=? ORDER BY id DESC`,[id]),
    loadAgentActivity(id),
    query(`SELECT reservation_details_id AS legId,vehicle_insurance_text_en AS title,vehicle_insurance_amount AS amount FROM reservation_insurances WHERE reservation_id=? AND status=1 ORDER BY id`,[id])]);
  const same=(a,b)=>Number(a)===Number(b);
  const forLeg=(rows,id)=>rows.filter(x=>same(x.legId,id));
  const customer={id:r.customerId,fullName:r.customerName,email:r.customerEmail,phone:r.customerPhone};
  const journeys=legs.map((d,index)=>{
    const serviceCode=storedJourneyService(r.serviceCode,d.pickup_details);
    const pickup=safeLocation(d,'pickup'),dropoff=safeLocation(d,'dropoff');
    // The existing app writer stores ISO timestamps in UTC. Website schedules
    // have no guaranteed timezone in this schema; do not guess a local offset.
    const appWritten=['AGENCY_AGENT_APP','CLIENT_APP'].includes(r.sourceChannel);
    const storedTimezone=appWritten?'UTC':null;
    const itinerary=forLeg(stops,d.id).map(x=>({...x,countryId:numeric(x.countryId),address:text(x.address,500)})).filter(x=>x.address);
    // Mobile writers include dropoff as last itinerary row, not an intermediate stop.
    const intermediate=dropoff&&itinerary.at(-1)?.address===dropoff.address?itinerary.slice(0,-1):itinerary;
    const assigned=forLeg(vehicles,d.id).map(v=>({...v,passengerCapacity:numeric(v.passengerCapacity),luggageCapacity:numeric(v.luggageCapacity)}));
    const vehicle=assigned[0]??(d.vehicle_class_id?{id:null,vehicleClassId:d.vehicle_class_id,category:d.selectedCategory,imageUrl:d.selectedImage,registrationNumber:null,model:null,passengerCapacity:null,luggageCapacity:null}:null);
    const chauffeurs=[];for(const a of forLeg(drivers,d.id)){
      for(const k of ['pickup','dropoff']){const driverId=a[`${k}DriverId`],name=a[`${k}Name`];if(!driverId||!name)continue;const role=k.toUpperCase(),existing=chauffeurs.find(x=>same(x.id,driverId));if(existing){if(!existing.roles.includes(role))existing.roles.push(role);continue;}chauffeurs.push({id:driverId,nativeAssignmentId:a.nativeAssignmentId,fullName:name,phone:a[`${k}Phone`],photoUrl:a[`${k}Photo`],roles:[role],status:d.status});}
    }
    const flight=forLeg(flights,d.id)[0]??(d.flight_number?{flightNumber:d.flight_number}:null);
    return {id:d.id,serviceCode,sequenceNo:d.sequence_no??index+1,status:d.status,pickup:pickup?{...pickup,timezone:storedTimezone??pickup.timezone,date:dateOnly(d.pick_up_date),time:timeOnly(d.pick_up_time)}:null,dropoff:dropoff?{...dropoff,timezone:storedTimezone??dropoff.timezone,date:dateOnly(d.drop_off_date),time:timeOnly(d.drop_off_time)}:null,stops:intermediate,passenger:passengerView(d),vehicle,vehicles:assigned,chauffeur:chauffeurs[0]??null,chauffeurs,options:forLeg(options,d.id).map(({legId:_id,...o})=>({...o,title:text(o.title,191)})),insurance:forLeg(insurance,d.id).map(({legId:_id,...o})=>o),flight:flight?{flightNumber:flight.flightNumber,departureTime:flight.departureTime??null,arrivalTime:flight.arrivalTime??null,terminal:flight.terminal??null,liveStatus:null}:null,notes:text(d.special_note),isHourly:Number(d.is_hourly)===1,requestedHours:serviceCode==='CHAUFFEUR'?numeric(d.days):null,rentalDays:serviceCode==='CAR_RENTAL'?numeric(d.days):null,route:{distanceKm:numeric(d.approximate_distance),durationMinutes:null,encodedPolyline:null,source:'NATIVE_RECORDED',previewPath:`${basePath}/journeys/${d.id}/route`}};
  });
  const sections=costs.map((c,i)=>describePricingSection({serviceCode:journeys.find(j=>Number(j.id)===Number(c.legId))?.serviceCode??r.serviceCode,sequenceNo:i+1,detailId:c.legId,units:c.days,discount:c.discount,taxRate:c.taxRate,distanceKm:c.distanceKm,isPickupAndCollection:Boolean(r.isPickupAndCollection),isExtraService:Number(c.isExtraService)===1,recorded:true,options:forLeg(options,c.legId).map(({legId:_id,...o})=>o),lines:{...c,currency:r.currency}}));
  const total=money(costs.reduce((s,c)=>s+Number(c.total??0),0)),tax=money(costs.reduce((s,c)=>s+Number(c.totalTax??0),0)),paid=money(receipts.reduce((s,c)=>s+Number(c.amount??0),0));
  const payment={status:paymentStatus({total,paid,legacyPaymentStatus:r.legacyPaymentStatus,costCount:costs.length,paidCode:env.LEGACY_PAID_PAYMENT_STATUS}),legacyPaymentStatus:r.legacyPaymentStatus,paymentMethod:r.paymentMethod,provider:payments[0]?.provider??null,transactionStatus:payments[0]?.status??null,card:null,cardMetadataAvailable:false,cardMetadataLookupAvailable:payments.some(p=>p.provider==='datatrans'&&p.status==='PAID'&&(clientUserId==null||Number(p.payerUserId)===Number(clientUserId))),cardMetadataPath:`${basePath}/payment-method`,currency:r.currency,subtotal:costs.length?money(total-tax):null,tax:costs.length?tax:null,total:costs.length?total:null,paidAmount:paid,amountDue:costs.length?money(Math.max(0,total-paid)):null,sections,receipts,transactions:payments.map(({payerUserId:_payer,...p})=>p)};
  const passenger=journeys[0]?.passenger??{fullName:null,phone:null,email:null,passengerCount:null,luggageCount:null,source:'UNAVAILABLE'};
  const bookedFor=passenger.fullName&&customer.fullName?passenger.fullName.trim().toLowerCase()===customer.fullName.trim().toLowerCase()?'CUSTOMER':'GUEST':null;
  return {id:r.id,reservationNo:r.reservationNo,serviceCode:r.serviceCode,...journeyServiceSummary(r.serviceCode,journeys.map(j=>j.serviceCode)),status:r.status,currency:r.currency,createdAt:r.createdAt,updatedAt:r.updatedAt,sourceChannel:r.sourceChannel,bookedFor,referenceNumber:null,costCenter:null,customer,passenger,agency:{id:r.agencyId,name:r.agencyName,logo:r.agencyLogo},bookedBy:r.bookedByAgentId?{agentId:r.bookedByAgentId,name:r.bookedByName,email:r.bookedByEmail,phone:r.bookedByPhone,agencyName:r.agencyName}:null,billing:{source:'CUSTOMER_PROFILE',name:r.customerName,addressOne:r.addressOne,addressTwo:r.addressTwo,city:r.billingCity,state:r.billingState,postalCode:r.postalCode,country:r.billingCountry,agency:{name:r.agencyName,addressOne:r.agencyAddressOne,addressTwo:r.agencyAddressTwo,city:r.agencyCity,state:r.agencyState,country:r.agencyCountry,taxId:r.agencyTaxId,registrationNo:r.agencyRegistrationNo}},notes:text(r.notes,2000),journeys,payment,paymentStatus:payment.status,activity:events,rentalDrivers:r.serviceCode==='CAR_RENTAL'?rentalDrivers(r.additionalDriver,{...customer,dateOfBirth:r.dateOfBirth},passenger):[],actions:{canRebook:bookableService(r.serviceCode)&&journeys.length>0,canBookReturn:r.serviceCode==='TRANSFER'&&journeys.length>0&&journeys.every(j=>j.serviceCode==='TRANSFER'&&j.pickup&&j.dropoff),canShare:journeys.length>0,canDownloadConfirmation:!['PAYMENT_PENDING','PAYMENT_FAILED','PAYMENT_DUE','CANCELLED','REJECTED'].includes(r.status)&&payment.status==='PAID',canSendChauffeurDetails:activeStatus(r.status)&&journeys.some(j=>activeStatus(j.status)&&j.chauffeur&&j.passenger.phone),canCancel:activeStatus(r.status)},trackingPath:`${basePath}/tracking`,documentsPath:`${basePath}/documents`};
}
export async function agentRoutePreview(journey){
  if(!journey.pickup||(!journey.dropoff&&!journey.stops.length))throw new AppError(422,'ROUTE_UNAVAILABLE','A journey destination is required');
  if(!env.GOOGLE_ROUTES_ENABLED||!(env.GOOGLE_ROUTES_API_KEY||env.GOOGLE_PLACES_API_KEY))throw new AppError(503,'GOOGLE_ROUTES_NOT_CONFIGURED','Route preview is not configured');
  const waypoint=l=>l.placeId?{placeId:l.placeId}:Number.isFinite(l.latitude)&&Number.isFinite(l.longitude)?{location:{latLng:{latitude:l.latitude,longitude:l.longitude}}}:{address:l.address};
  const destination=journey.dropoff??journey.stops.at(-1),intermediates=journey.dropoff?journey.stops:journey.stops.slice(0,-1);
  try{const response=await fetch('https://routes.googleapis.com/directions/v2:computeRoutes',{method:'POST',headers:{'Content-Type':'application/json','X-Goog-Api-Key':env.GOOGLE_ROUTES_API_KEY||env.GOOGLE_PLACES_API_KEY,'X-Goog-FieldMask':'routes.distanceMeters,routes.duration,routes.polyline.encodedPolyline'},body:JSON.stringify({origin:waypoint(journey.pickup),destination:waypoint(destination),...(intermediates.length?{intermediates:intermediates.map(waypoint)}:{}),travelMode:'DRIVE',routingPreference:'TRAFFIC_UNAWARE'}),signal:AbortSignal.timeout(8000)});if(!response.ok)throw Error();const route=(await response.json()).routes?.[0];if(!route||!Number.isFinite(route.distanceMeters)||!/^\d+(?:\.\d+)?s$/.test(route.duration)||!route.polyline?.encodedPolyline)throw Error();return {distanceKm:route.distanceMeters/1000,durationMinutes:Math.ceil(Number(route.duration.slice(0,-1))/60),encodedPolyline:route.polyline.encodedPolyline,source:'GOOGLE_CURRENT_ROUTE_PREVIEW',isHistoricalTrace:false};}catch{throw new AppError(503,'ROUTE_UNAVAILABLE','A current route preview could not be retrieved');}
}
