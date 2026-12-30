import { journeyServiceCode, validateJourneyServices } from './journey-service-policy.js';
import { AppError, conflict } from '../common/errors.js';
import { createHmac, timingSafeEqual } from 'node:crypto';

export const positiveId = value => {
  if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(Number(value)) || Number(value)<1)
    throw new AppError(422,'INVALID_ID','A positive integer ID is required');
  return Number(value);
};
export const jsonObject = value => {
  try { const x=typeof value==='string'||Buffer.isBuffer(value)?JSON.parse(value.toString()):value; return x&&typeof x==='object'&&!Array.isArray(x)?x:{}; }
  catch { return {}; }
};
export const text = (value,max=1000) => typeof value==='string'?value.replace(/<[^>]*>/g,' ').trim().slice(0,max)||null:null;
export const numeric = value => value==null||String(value).trim()===''||!Number.isFinite(Number(value))?null:Number(value);
export const dateOnly = value => value instanceof Date?value.toISOString().slice(0,10):typeof value==='string'?value.slice(0,10):null;
export const timeOnly = value => typeof value==='string'?value.slice(0,8):null;
export const money = value => Math.round((Number(value)||0)*100)/100;
export function passengerView(row) {
  const p=jsonObject(row.service_details);
  const name=text(p.fullName??p.full_name??p.name,191);
  return {fullName:name,email:text(p.email,191),phone:text(p.phone??p.phone_no??p.phoneNumber,30),
    passengerCount:numeric(row.passenger_count??p.count??p.passengerCount),luggageCount:numeric(row.luggage_count??p.luggageCount),
    source:name?'BOOKING':'UNAVAILABLE'};
}
export const paymentStatus = ({total,paid,legacyPaymentStatus,costCount,paidCode=20}) => {
  if(!costCount) return 'UNKNOWN';
  if(Number(legacyPaymentStatus)===Number(paidCode)&&paid===0&&total>0)return 'REVIEW_REQUIRED';
  if(total>0&&paid>=total)return 'PAID';
  if(paid>0&&paid<total)return 'PARTIALLY_PAID';
  if(total===0&&paid===0)return 'NO_PAYMENT_REQUIRED';
  return 'UNPAID';
};
export const activeStatus = status => !['COMPLETED','CANCELLED','REJECTED','NO_SHOW'].includes(status);
export const bookableService = service => ['TRANSFER','CHAUFFEUR','CAR_RENTAL'].includes(service);
export function safeLocation(row,kind) {
  const prefix=kind==='pickup'?'pick_up':'drop_off';
  const saved=jsonObject(row[`${kind}_details`]);
  const address=text(row[`${prefix}_location`],500);
  if(!address)return null;
  const countryId=numeric(row[`${prefix}_country_id`]),cityId=numeric(row[`${prefix}_city_id`]);
  const matches=saved.address===address&&Number(saved.countryId)===Number(countryId)&&Number(saved.cityId??0)===Number(cityId??0);
  return {address,countryId,cityId,city:text(row[`${prefix}_city`],191),country:text(row[`${kind}Country`],191),
    latitude:matches?numeric(saved.latitude):null,longitude:matches?numeric(saved.longitude):null,
    placeId:matches?text(saved.placeId,191):null,timezone:matches?validTimezone(saved.timezone):null};
}
export function validTimezone(value){ if(typeof value!=='string'||value.length>80)return null;try{new Intl.DateTimeFormat('en',{timeZone:value});return value;}catch{return null;} }
export const draftLocation = loc => {
  if(!loc?.address||!Number.isSafeInteger(loc.countryId)||loc.countryId<1)throw conflict('The original location needs a valid country and address; create a new booking manually');
  const out={address:loc.address,countryId:loc.countryId};
  if(Number.isSafeInteger(loc.cityId)&&loc.cityId>=0)out.cityId=loc.cityId;
  for(const k of ['city','placeId'])if(loc[k])out[k]=loc[k];
  if(Number.isFinite(loc.latitude)&&Number.isFinite(loc.longitude)&&Math.abs(loc.latitude)<=90&&Math.abs(loc.longitude)<=180){out.latitude=loc.latitude;out.longitude=loc.longitude;}
  return out;
};
export function rebookingDetails(view, schedules, reverse=false, now=Date.now()) {
  if(!bookableService(view.serviceCode)||!view.journeys.length||view.journeys.length>20)throw conflict('This booking cannot be copied');
  if(reverse&&(view.serviceCode!=='TRANSFER'||view.journeys.some(j=>journeyServiceCode(view.serviceCode,j)!=='TRANSFER')))throw conflict('Book return is available for transfers only');
  const selected=reverse?[...view.journeys].reverse():view.journeys;
  if(schedules.length!==selected.length)throw new AppError(422,'SCHEDULE_REQUIRED','Provide one new schedule for every journey');
  const p=selected[0].passenger;
  const passenger={fullName:p.fullName??view.customer?.fullName,phone:p.phone??view.customer?.phone,count:p.passengerCount??1,luggageCount:p.luggageCount??0};
  if(!passenger.fullName||passenger.fullName.length<2||!passenger.phone||passenger.phone.length<6)throw conflict('Passenger name and phone are required; create a new booking manually');
  const email=p.email??view.customer?.email;if(email&&/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))passenger.email=email;
  const legs=selected.map((leg,i)=>{
    const serviceCode=journeyServiceCode(view.serviceCode,leg);
    const s=schedules[i],start=Date.parse(s.startAt),end=s.endAt?Date.parse(s.endAt):null;
    if(!Number.isFinite(start)||start<=now||(s.endAt&&(!Number.isFinite(end)||end<=start)))throw new AppError(422,'INVALID_BOOKING_DATES','New journey dates must be in the future and end after pickup');
    if(serviceCode==='CAR_RENTAL'&&!s.endAt)throw new AppError(422,'INVALID_BOOKING_DATES','Rental endAt is required');
    const pickup=draftLocation(reverse?leg.dropoff:leg.pickup),dropoff=reverse?leg.pickup:leg.dropoff;
    const stops=(reverse?[...leg.stops].reverse():leg.stops).map(draftLocation);
    if(stops.length>10)throw conflict('Too many stops to copy into a draft');
    const out={startAt:new Date(start).toISOString(),pickup,stops,isHourly:!!leg.isHourly,options:leg.options.filter(o=>Number.isSafeInteger(Number(o.optionId))&&Number(o.optionId)>0&&Number(o.quantity)>=1&&Number(o.quantity)<=20&&Number.isInteger(Number(o.quantity))).map(o=>({optionId:Number(o.optionId),quantity:Number(o.quantity)}))};
    if(dropoff)out.dropoff=draftLocation(dropoff);
    if(serviceCode==='TRANSFER'&&!out.dropoff)throw conflict('Transfer drop-off location is missing');
    if(s.endAt)out.endAt=new Date(end).toISOString();
    if(leg.vehicle?.vehicleClassId)out.vehicleClassId=Number(leg.vehicle.vehicleClassId);
    if(leg.passenger.passengerCount>0)out.passengerCount=leg.passenger.passengerCount;
    if(leg.passenger.luggageCount!=null&&leg.passenger.luggageCount>=0)out.luggageCount=leg.passenger.luggageCount;
    if(serviceCode==='CHAUFFEUR'){
      const hours=s.requestedHours??leg.requestedHours;
      if(!Number.isInteger(hours)||hours<2||hours>720)throw new AppError(422,'INVALID_CHAUFFEUR_HOURS','Select 2 to 720 chauffeur hours for every journey');
      if(end!=null&&end>start+hours*3600000)throw new AppError(422,'INVALID_CHAUFFEUR_HOURS','Requested hours must cover the journey');
      out.requestedHours=hours;out.isHourly=true;out.endAt=new Date(start+hours*3600000).toISOString();
    }
    if(serviceCode!==view.serviceCode)out.serviceCode=serviceCode;
    if(leg.notes)out.notes=leg.notes.slice(0,1000);
    return out;
  });
  validateJourneyServices(view.serviceCode,legs);
  // Never carry vehicle assignment, price, quote, coupon, payment or old flight identifiers.
  return {passenger,legs,options:[],...(view.notes?{notes:view.notes.slice(0,2000)}:{})};
}
export function issueShareToken(claims,secret,now=Date.now()) {
  const payload=Buffer.from(JSON.stringify({...claims,exp:Math.floor(now/1000)+3600,v:1})).toString('base64url');
  return `${payload}.${createHmac('sha256',secret).update('agent-booking-share:v1:'+payload).digest('base64url')}`;
}
export function verifyShareToken(token,secret,now=Date.now()) {
  try {
    if(typeof token!=='string'||token.length>1024)throw Error();
    const parts=token.split('.');if(parts.length!==2)throw Error();
    const [payload,signature]=parts;const expected=createHmac('sha256',secret).update('agent-booking-share:v1:'+payload).digest();const actual=Buffer.from(signature,'base64url');
    if(actual.length!==expected.length||!timingSafeEqual(actual,expected))throw Error();
    const c=JSON.parse(Buffer.from(payload,'base64url').toString('utf8'));
    if(c.v!==1||!Number.isSafeInteger(c.exp)||c.exp<=Math.floor(now/1000)||c.exp>Math.floor(now/1000)+3600)throw Error();
    return {reservationId:positiveId(c.reservationId),agentId:positiveId(c.agentId),agencyId:positiveId(c.agencyId),userId:positiveId(c.userId),exp:c.exp};
  } catch {throw new AppError(404,'SHARE_NOT_AVAILABLE','This booking share is invalid or expired');}
}
export const rentalDocumentCategory = value => /^RENTAL_DRIVER_(?:LICEN[CS]E_FRONT|LICEN[CS]E_BACK|PASSPORT)(?::[1-9]\d*)?$/i.test(String(value??''));
export function rentalDrivers(raw,customer,passenger) {
  let parsed=raw;try{if(typeof raw==='string')parsed=JSON.parse(raw);}catch{parsed=null;}
  const source=Array.isArray(parsed)?parsed:Array.isArray(parsed?.drivers)?parsed.drivers:parsed&&typeof parsed==='object'&&Object.values(parsed).every(x=>x&&typeof x==='object')?Object.values(parsed):parsed&&typeof parsed==='object'?[parsed]:[];
  const age=customer.dateOfBirth?Math.floor((Date.now()-new Date(customer.dateOfBirth).getTime())/(365.2425*86400000)):null;
  const primary={index:1,role:'BOOKING_CUSTOMER',fullName:passenger.fullName??customer.fullName,phone:passenger.phone??customer.phone,age:passenger.fullName&&passenger.fullName!==customer.fullName?null:(Number.isFinite(age)&&age>=0?age:null),verifiedDriver:false};
  return [primary,...source.slice(0,20).map((d,i)=>({index:i+2,role:'ADDITIONAL',fullName:text(d?.fullName??d?.full_name??d?.name,191),phone:text(d?.phone??d?.phone_no??d?.mobile??d?.mobile_number,30),age:numeric(d?.age??d?.driver_age),verifiedDriver:false})).filter(d=>d.fullName)];
}
