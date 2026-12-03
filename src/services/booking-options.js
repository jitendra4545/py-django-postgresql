import { one, query } from '../db/pool.js';
import { notFound } from '../common/errors.js';
import { LEGACY_SERVICE_TYPES } from './legacy-pricing-rules.js';
import { resolveInsurance } from './insurance-policy.js';
import { vehicleInsuranceSource } from './vehicle-insurance-source.js';
import { listClientAvailableVehicles } from './vehicle-availability.js';

export async function loadBookingOptions(vehicleClassId,serviceCode,{vehicleId=null,countryId=null,cityId=null,startAt=null,endAt=null}={}){
  const klass=await one(`SELECT * FROM vehicle_classes WHERE id=? AND rental_type=? AND status=1 AND deleted_at IS NULL`,[vehicleClassId,LEGACY_SERVICE_TYPES[serviceCode]]);
  if(!klass)throw notFound('Vehicle class is not offered for this service');
  if(serviceCode==='CAR_RENTAL'&&!vehicleId&&countryId&&startAt&&endAt){
    const available=await listClientAvailableVehicles({vehicleClassId,countryId,cityId,startAt,endAt,serviceCode});
    vehicleId=available[0]?.id??null;
    if(!vehicleId)throw notFound('No rental vehicle is available for the selected dates');
  }
  const options=await query(`SELECT ro.id,COALESCE(NULLIF(ro.title_en,''),ro.title) AS title,ro.description,
    ro.based_on AS basedOn,ro.rate_type AS rateType,ro.amount,1 AS taxable
    FROM rental_options ro WHERE ro.show_on_frontend=1 AND ro.deleted_at IS NULL
      AND EXISTS(SELECT 1 FROM rental_option_classes pivot WHERE pivot.rental_option_id=ro.id AND pivot.vehicle_class_id=?) ORDER BY title`,[vehicleClassId]);
  const insuranceSource=serviceCode==='CAR_RENTAL'?await vehicleInsuranceSource(one,klass,vehicleId):klass;
  const insurance=resolveInsurance(insuranceSource,serviceCode);
  return {vehicleClassId:Number(vehicleClassId),serviceCode,selectedVehicleId:vehicleId?Number(vehicleId):null,options:options.map(option=>({...option,
    billingUnit:Number(option.basedOn)===1?(serviceCode==='CHAUFFEUR'?'HOUR':'DAY'):'BOOKING'})),insuranceChoices:insurance.choices,
    defaultInsuranceType:insurance.defaultType};
}
