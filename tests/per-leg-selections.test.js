import {describe,it,expect,vi} from 'vitest';
vi.mock('../src/db/pool.js',()=>({query:vi.fn()}));
vi.mock('../src/services/native-financials.js',()=>({syncNativeCommissions:vi.fn()}));
vi.mock('../src/services/mobile-status-events.js',()=>({recordBookingStatusEvent:vi.fn()}));
vi.mock('../src/services/vehicle-availability.js',()=>({listClientAvailableVehicles:vi.fn(async ({vehicleClassId})=>[{id:vehicleClassId===60?339:360}])}));
vi.mock('../src/services/vehicle-capacity.js',()=>({assertVehicleCapacity:vi.fn()}));
vi.mock('../src/services/google-maps.js',()=>({getVerifiedRouteKm:vi.fn(async()=>10)}));
vi.mock('../src/services/pricing.js',()=>({calculateQuote:vi.fn(async ({vehicleClassId})=>({currency:'CHF',lines:{total:vehicleClassId===60?10:20}}))}));
import {buildDraftQuote,createLegacyReservation} from '../src/services/booking-service.js';
import {listClientAvailableVehicles} from '../src/services/vehicle-availability.js';
import {calculateQuote} from '../src/services/pricing.js';
import {assertVehicleCapacity} from '../src/services/vehicle-capacity.js';
const leg=(time,vehicleClassId,vehicleId)=>({startAt:time,endAt:new Date(Date.parse(time)+3600000).toISOString(),pickup:{address:'Geneva',countryId:3,cityId:56},dropoff:{address:'Zurich',countryId:3,cityId:25},vehicleClassId,vehicleId});
describe('existing draft with independent vehicle selections',()=>{
 it('quotes two differently classed legs under one total',async()=>{
  vi.clearAllMocks();
  const draft={service_code:'TRANSFER',customer_id:8328,revision:1,details:{passenger:{count:1,luggageCount:1},legs:[leg('2027-01-02T10:00:00Z',60,339),leg('2027-01-03T10:00:00Z',62,360)],options:[]}};
  const quote=await buildDraftQuote(draft);
  expect(quote.legs.map(x=>[x.vehicleClassId,x.vehicleId])).toEqual([[60,339],[62,360]]);
  expect(quote.total).toBe(30);
  expect(listClientAvailableVehicles.mock.calls.map(([arg])=>arg.vehicleClassId)).toEqual([60,62]);
  expect(calculateQuote.mock.calls.map(([arg])=>arg.vehicleClassId)).toEqual([60,62]);
 });
 it('persists each leg class and vehicle against the same reservation',async()=>{
  const statements=[];let nextDetail=200;
  const connection={execute:async(sql,args=[])=>{statements.push({sql,args});if(sql.startsWith('SELECT id FROM vehicles'))return [[{id:args[0]}]];if(sql.startsWith('SELECT id FROM reservations'))return [[]];if(sql.includes('INSERT INTO reservations'))return [{insertId:100}];if(sql.includes('INSERT INTO reservation_details'))return [{insertId:nextDetail++}];return [[]];}};
  const draft={id:1,service_code:'TRANSFER',customer_id:8328,quote_snapshot_id:9,details:{passenger:{count:1,luggageCount:1},legs:[leg('2027-01-02T10:00:00Z',60,339),leg('2027-01-03T10:00:00Z',62,360)],options:[]}};
  const fare=(vehicleId,total)=>({vehicleId,lines:{baseRate:total,taxableOptions:0,nonTaxableOptions:0,oneWayCharge:0,chauffeurExtraCost:0,insuranceCost:0,netCost:total,totalTax:0,total,taxes:[],options:[]},distanceKm:10});
  const result=await createLegacyReservation(connection,{draft,quote:{currency:'CHF',total:30,__native:{discounts:[0,0]},legs:[fare(339,10),fare(360,20)]},auth:{role:5,userId:12538}});
  expect(result.reservationId).toBe(100);
  expect(statements.filter(x=>x.sql.includes('SET sequence_no=' )).map(x=>x.args.slice(0,2))).toEqual([[1,60],[2,62]]);
  expect(statements.filter(x=>x.sql.includes('INSERT INTO reservation_vehicles')).map(x=>x.args.slice(0,3))).toEqual([[100,200,339],[100,201,360]]);
 });
 it('prices different extras and coverage independently for each leg',async()=>{
  vi.clearAllMocks();
  const first=leg('2027-01-02T10:00:00Z',60,339),second=leg('2027-01-03T10:00:00Z',62,360);
  first.options=[{optionId:11,quantity:2}];first.insuranceType='FULL';
  second.options=[];second.insuranceType='NONE';
  await buildDraftQuote({service_code:'TRANSFER',customer_id:8328,revision:1,details:{
    passenger:{count:1},legs:[first,second],options:[{optionId:12,quantity:1}],insuranceType:'HALF',
  }});
  expect(calculateQuote.mock.calls.map(([args])=>[args.optionSelections,args.insuranceType]))
    .toEqual([[[{optionId:11,quantity:2}],'FULL'],[[],'NONE']]);
 });
 it('uses each journey capacity for availability, validation, and native detail rows',async()=>{
  vi.clearAllMocks();
  const first={...leg('2027-01-02T10:00:00Z',60,339),passengerCount:4,luggageCount:3};
  const second={...leg('2027-01-03T10:00:00Z',62,360),passengerCount:1,luggageCount:0};
  const draft={id:1,service_code:'TRANSFER',customer_id:8328,quote_snapshot_id:9,details:{
    passenger:{fullName:'Test Passenger',count:2,luggageCount:1},legs:[first,second],options:[],
  }};
  await buildDraftQuote(draft);
  expect(listClientAvailableVehicles.mock.calls.map(([args])=>[args.passengerCount,args.luggageCount])).toEqual([[4,3],[1,0]]);
  expect(assertVehicleCapacity).not.toHaveBeenCalled();
  const statements=[];let nextDetail=200;
  const connection={execute:async(sql,args=[])=>{statements.push({sql,args});if(sql.startsWith('SELECT id FROM vehicles'))return [[{id:args[0]}]];if(sql.startsWith('SELECT id FROM reservations'))return [[]];if(sql.includes('INSERT INTO reservations'))return [{insertId:100}];if(sql.includes('INSERT INTO reservation_details'))return [{insertId:nextDetail++}];return [[]];}};
  const fare=(vehicleId,total)=>({vehicleId,lines:{baseRate:total,taxableOptions:0,nonTaxableOptions:0,oneWayCharge:0,chauffeurExtraCost:0,insuranceCost:0,netCost:total,totalTax:0,total,taxes:[],options:[]},distanceKm:10});
  await createLegacyReservation(connection,{draft,quote:{currency:'CHF',total:30,__native:{discounts:[0,0]},legs:[fare(339,10),fare(360,20)]},auth:{role:5,userId:12538}});
  expect(statements.filter(x=>x.sql.includes('SET sequence_no=')).map(x=>x.args.slice(2,4))).toEqual([[4,3],[1,0]]);
  expect(statements.filter(x=>x.sql.includes('INSERT INTO reservation_details')).map(x=>JSON.parse(x.args[16]))
    .map(p=>[p.count,p.luggageCount])).toEqual([[4,3],[1,0]]);
 });
 it('falls back to the available class vehicle when a saved physical vehicle is stale',async()=>{
  const draft={service_code:'TRANSFER',customer_id:8328,revision:1,details:{passenger:{count:1},legs:[leg('2027-01-02T10:00:00Z',60,360)],options:[]}};
  await expect(buildDraftQuote(draft)).resolves.toMatchObject({legs:[{vehicleId:339,vehicleClassId:60}]});
 });
 it('preserves the client physical selection when the reserved-date list changes after display',async()=>{
  listClientAvailableVehicles.mockResolvedValueOnce([]);
  const draft={service_code:'TRANSFER',customer_id:8328,revision:1,details:{passenger:{count:1},legs:[leg('2027-01-02T10:00:00Z',60,360)],options:[]}};
  await expect(buildDraftQuote(draft)).resolves.toMatchObject({legs:[{vehicleId:360,vehicleClassId:60}]});
 });
});
