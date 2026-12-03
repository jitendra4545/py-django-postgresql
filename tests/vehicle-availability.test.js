import {describe,it,expect} from 'vitest';
import {websiteVehiclePredicate,clientVehiclePredicate,clientAvailabilityDateParams,availabilityDateParams,listAvailableVehicles,listClientAvailableVehicles,availableClassSql} from '../src/services/vehicle-availability.js';
import {assertVehicleCapacity} from '../src/services/vehicle-capacity.js';

describe('website search policy',()=>{
 it('uses website country, service and inclusive reserved-date predicates',()=>{
  const sql=websiteVehiclePredicate({withDates:true});
  expect(sql).toContain('vehicle_cities');expect(sql).toContain('vehicle_service_types');expect(sql).toContain('vehicle_reserved_dates');
  expect(sql).toMatch(/vehicle_blocks/);expect(sql).toMatch(/doa_fleet/);expect(sql).toMatch(/reservation_vehicles/);expect(sql).not.toMatch(/vehicle_dimensions/);
  expect(availabilityDateParams('2027-09-01T10:00:00Z','2027-09-02T12:00:00Z')).toEqual(['2027-09-01 10:00:00','2027-09-02 12:00:00','2027-09-01 10:00:00','2027-09-01 10:00:00','2027-09-02 12:00:00',0,0,'2027-09-02 12:00:00','2027-09-01 10:00:00']);
 });
 it('uses the public client reserved-date policy and keeps city-first country fallback',async()=>{
  const sql=clientVehiclePredicate({withDates:true});
  expect(sql).toContain('vehicle_reserved_dates');
  expect(sql).not.toContain('vehicle_blocks');
  expect(sql).not.toContain('reservation_vehicles');
  let captured;
  const connection={execute:async(statement,params)=>{captured={sql:statement,params};return [[{id:8},{id:9}]];}};
  await listClientAvailableVehicles({connection,vehicleClassId:3,countryId:2,cityId:4,serviceCode:'CHAUFFEUR',startAt:'2027-09-01T10:00:00Z',endAt:'2027-09-01T12:00:00Z'});
  expect(captured.params).toEqual([3,1,2,...clientAvailabilityDateParams('2027-09-01T10:00:00Z','2027-09-01T12:00:00Z'),null,4]);
  expect(captured.sql).toContain('home.locality=COALESCE');
 });
 it('applies the same date exclusions during checkout and retains city preference',async()=>{
  let captured;
  const connection={execute:async(sql,params)=>{captured={sql,params};return [[{id:9}]];}};
  const rows=await listAvailableVehicles({connection,vehicleClassId:3,countryId:2,cityId:4,serviceCode:'CHAUFFEUR',startAt:'2027-09-01T10:00:00Z',endAt:'2027-09-01T12:00:00Z',excludeReservationDetailId:12});
  expect(rows).toEqual([{id:9}]);expect(captured.params).toEqual([3,1,2,...availabilityDateParams('2027-09-01T10:00:00Z','2027-09-01T12:00:00Z',12),null,4]);
  expect(captured.sql).toContain('home.locality=COALESCE');expect(captured.sql).toContain('COALESCE(busy.reservation_detail_id,0)<>?');
  expect((captured.sql.match(/\?/g)||[]).length).toBe(captured.params.length);
 });
 it('excludes explicit zero seating in searches, leaving passenger checks to allocation',async()=>{
  let sql;
  const connection={execute:async(statement)=>{sql=statement;return [[]];}};
  await listAvailableVehicles({connection,vehicleClassId:3,countryId:2,serviceCode:'TRANSFER',
    passengerCount:4,startAt:'2027-09-01T10:00:00Z',endAt:'2027-09-01T12:00:00Z'});
  expect(sql).toContain("TRIM(seats.seating_capacity) REGEXP '^0+$'");
  expect(sql).not.toContain('>=4');
  expect(sql).toContain('SELECT MAX(latest.id)');
  expect(availableClassSql({withDates:false,passengerCount:4})).toContain("REGEXP '^0+$'");
 });
 it.each([null,'','0','-2','3x','2'])('rejects invalid or insufficient seating %s at allocation',async seats=>{
  const connection={execute:async()=>[[...(seats===null?[]:[{seating_capacity:seats,boot_capacity:'3'}])]]};
  await expect(assertVehicleCapacity(connection,9,3)).rejects.toMatchObject({code:'VEHICLE_CAPACITY_EXCEEDED'});
 });
});
