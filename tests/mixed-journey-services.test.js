import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../src/db/pool.js',()=>({query:vi.fn(),one:vi.fn(),transaction:vi.fn(),pool:{}}));
vi.mock('../src/services/vehicle-availability.js',()=>({listClientAvailableVehicles:vi.fn()}));
vi.mock('../src/services/google-maps.js',()=>({getVerifiedRouteKm:vi.fn(async()=>20)}));
vi.mock('../src/services/native-financials.js',()=>({syncNativeCommissions:vi.fn()}));
vi.mock('../src/services/mobile-status-events.js',()=>({recordBookingStatusEvent:vi.fn()}));
vi.mock('../src/services/booking-view.js',()=>({loadBookingView:vi.fn()}));
import { query } from '../src/db/pool.js';
import { listClientAvailableVehicles } from '../src/services/vehicle-availability.js';
import { buildDraftQuote,createLegacyReservation } from '../src/services/booking-service.js';
import { normalizeChauffeurDetails } from '../src/services/chauffeur-hours.js';
import { validateJourneyServices,storedJourneyService,preserveJourneyServicePickup,journeyServiceSummary,nativeJourneyServiceTypeSql } from '../src/services/journey-service-policy.js';
import { currentNativeLocation } from '../src/services/native-locations.js';
import { breakdownFromQuote } from '../src/services/payment-breakdown.js';
import { rebookingDetails } from '../src/services/agent-booking-policy.js';
import { nativeDriverWindow } from '../src/services/native-driver-windows.js';
import { aggregateBookingStatus } from '../src/services/journey-status.js';

const pickup={address:'Zurich Airport',countryId:3,cityId:25};
const dropoff={address:'Zurich Hotel',countryId:3,cityId:26};
const passenger={fullName:'Test Passenger',phone:'+41000000000',count:2,luggageCount:1};
const transfer={serviceCode:'TRANSFER',vehicleClassId:60,startAt:'2027-01-05T10:00:00.000Z',endAt:'2027-01-05T11:00:00.000Z',pickup,dropoff,stops:[]};
const chauffeur={serviceCode:'CHAUFFEUR',vehicleClassId:12,startAt:'2027-01-06T09:00:00.000Z',requestedHours:5,pickup,dropoff,stops:[]};
const makeDraft=(primary='TRANSFER',legs=[transfer,chauffeur])=>({service_code:primary,created_by_agent_id:20,customer_id:30,revision:1,quote_snapshot_id:1,
  details:normalizeChauffeurDetails(primary,{passenger,legs,options:[]})});
const auth={role:4,userId:10,agentId:20,agencyId:40};
const makeConnection=()=>{
  const statements=[];let detail=200;
  return {statements,execute:async(sql,args=[])=>{
    statements.push({sql,args});
    if(sql.startsWith('SELECT id FROM vehicles'))return [[{id:args[0]}]];
    if(sql.startsWith('SELECT id FROM reservations'))return [[]];
    if(sql.includes('SELECT seating_capacity,boot_capacity'))return [[{seating_capacity:'7',boot_capacity:'4'}]];
    if(sql.includes('INSERT INTO reservations'))return [{insertId:100}];
    if(sql.includes('INSERT INTO reservation_details'))return [{insertId:detail++}];
    return [[]];
  }};
};
beforeEach(()=>{
  vi.clearAllMocks();
  listClientAvailableVehicles.mockImplementation(async({serviceCode})=>[{id:serviceCode==='TRANSFER'?339:360}]);
  query.mockImplementation(async(sql,args)=>{
    if(sql.includes('FROM vehicle_dimensions'))return [{seating_capacity:'7',boot_capacity:'4'}];
    if(sql.includes('FROM vehicle_classes'))return [{id:args[0],rental_type:args[1],car_with_driver_free_km:80,car_with_driver_extra_cost_per_km:2}];
    if(sql.includes('FROM countries'))return [{code:'CH'}];
    if(sql.includes('FROM rental_seasons'))return [];
    if(sql.includes('FROM transfer_city_wise_prices'))return [{id:31,price:250}];
    if(sql.includes('FROM rental_durations'))return [{id:45,span_duration:5}];
    if(sql.includes('FROM vehicle_class_price_rates'))return [{id:89,amount:500,country_id:3}];
    if(sql.includes('FROM tax_surecharges'))return [];
    throw new Error('Unexpected mock SQL: '+sql);
  });
});
describe('mixed transfer / chauffeur booking',()=>{
  it.each(['TRANSFER','CHAUFFEUR'])('uses exact existing vehicle class, rate and tax queries for each service with %s primary',async primary=>{
    const q=await buildDraftQuote(makeDraft(primary));
    expect(q).toMatchObject({currency:'CHF',isMixedService:true,total:750});
    expect(new Set(q.serviceCodes)).toEqual(new Set(['TRANSFER','CHAUFFEUR']));
    expect(q.legs).toMatchObject([
      {serviceCode:'TRANSFER',vehicleClassId:60,billableUnits:1,vehicleId:339,lines:{total:250}},
      {serviceCode:'CHAUFFEUR',vehicleClassId:12,billableUnits:5,vehicleId:360,endAt:'2027-01-06T14:00:00.000Z',lines:{total:500}},
    ]);
    expect(query.mock.calls.filter(([sql])=>sql.includes('FROM vehicle_classes')).map(([,args])=>args)).toEqual([[60,3],[12,1]]);
    expect(query.mock.calls.filter(([sql])=>sql.includes('FROM tax_surecharges')).map(([,args])=>args)).toEqual([[3,3],[3,1]]);
    const breakdown=breakdownFromQuote(q,{serviceCode:primary});
    expect(breakdown.sections.map(s=>[s.serviceCode,s.rate.unit,s.rate.quantity])).toEqual([['TRANSFER','TRIP',1],['CHAUFFEUR','HOUR',5]]);
    expect(breakdown.summary.total).toBe(750);
  });
  it('keeps one reservation, stores typed journeys and revalidates vehicles at checkout',async()=>{
    const draft=makeDraft(),quote=await buildDraftQuote(draft),connection=makeConnection();
    const result=await createLegacyReservation(connection,{draft,quote,auth});
    expect(result.reservationId).toBe(100);
    const reads=connection.statements;
    expect(reads.filter(s=>s.sql.includes('INSERT INTO reservations'))).toHaveLength(1);
    expect(reads.find(s=>s.sql.includes('INSERT INTO reservations')).args[2]).toBe(3);
    expect(reads.filter(s=>s.sql.includes('INSERT INTO reservation_details')).map(s=>s.args.slice(0,3))).toEqual([[100,1,0],[100,5,1]]);
    expect(reads.filter(s=>s.sql.includes('SET sequence_no=')).map(s=>[s.args[7],s.args[8],JSON.parse(s.args[4])._dlJourneyServiceCode])).toEqual([[200,100,'TRANSFER'],[201,100,'CHAUFFEUR']]);
    expect(reads.filter(s=>s.sql.includes('INSERT INTO reservation_vehicles')).map(s=>s.args.slice(0,3))).toEqual([[100,200,339],[100,201,360]]);
    expect(listClientAvailableVehicles.mock.calls.slice(-2).map(([arg])=>[arg.serviceCode,arg.connection===connection])).toEqual([['TRANSFER',true],['CHAUFFEUR',true]]);
    expect(reads.filter(s=>s.sql.includes('INSERT INTO reservation_costs')).map(s=>s.args[11])).toEqual([250,500]);
  });
  it('rejects an unavailable mixed vehicle even if a physical vehicle ID was supplied',async()=>{
    listClientAvailableVehicles.mockResolvedValueOnce([]);
    await expect(buildDraftQuote(makeDraft('TRANSFER',[{...transfer,vehicleId:339},chauffeur]))).rejects.toMatchObject({code:'VEHICLE_CLASS_UNAVAILABLE'});
  });
  it('does not create any reservation when its mixed-service snapshot changed',async()=>{
    const draft=makeDraft(),quote=await buildDraftQuote(draft),connection=makeConnection();
    quote.legs[1].serviceCode='TRANSFER';
    await expect(createLegacyReservation(connection,{draft,quote,auth})).rejects.toMatchObject({code:'QUOTE_SELECTION_CHANGED'});
    expect(connection.statements.some(s=>s.sql.includes('INSERT INTO reservations'))).toBe(false);
  });
  it('does not create a reservation when a quoted vehicle is no longer available',async()=>{
    const draft=makeDraft(),quote=await buildDraftQuote(draft),connection=makeConnection();
    listClientAvailableVehicles.mockResolvedValueOnce([]);
    await expect(createLegacyReservation(connection,{draft,quote,auth})).rejects.toMatchObject({code:'VEHICLE_UNAVAILABLE'});
    expect(connection.statements.some(s=>s.sql.includes('INSERT INTO reservations'))).toBe(false);
  });
  it('rejects overlapping mixed journeys with the same physical vehicle',async()=>{
    listClientAvailableVehicles.mockResolvedValue([{id:339}]);
    const overlap={...chauffeur,startAt:transfer.startAt,vehicleId:339};
    await expect(buildDraftQuote(makeDraft('TRANSFER',[transfer,overlap]))).rejects.toMatchObject({code:'VEHICLE_CLASS_UNAVAILABLE'});
  });
  it('rejects mixing rental, guest/client-only drafts, and bad transfer inputs',async()=>{
    expect(()=>validateJourneyServices('TRANSFER',[transfer,{...chauffeur,serviceCode:'CAR_RENTAL'}])).toThrow(expect.objectContaining({code:'INCOMPATIBLE_JOURNEY_SERVICE'}));
    expect(()=>validateJourneyServices('CAR_RENTAL',[transfer])).toThrow(expect.objectContaining({code:'INCOMPATIBLE_JOURNEY_SERVICE'}));
    expect(()=>validateJourneyServices('TRANSFER',[chauffeur])).toThrow(expect.objectContaining({code:'PRIMARY_SERVICE_REQUIRED'}));
    expect(()=>validateJourneyServices('TRANSFER',[{...transfer,dropoff:null},chauffeur])).toThrow(expect.objectContaining({code:'TRANSFER_DESTINATION_REQUIRED'}));
    expect(()=>validateJourneyServices('TRANSFER',[{...transfer,requestedHours:3},chauffeur])).toThrow(expect.objectContaining({code:'TRANSFER_HOURS_NOT_SUPPORTED'}));
    await expect(buildDraftQuote({...makeDraft(),created_by_agent_id:null})).rejects.toMatchObject({code:'MIXED_SERVICE_AGENT_REQUIRED'});
    const quote=await buildDraftQuote(makeDraft());
    await expect(createLegacyReservation(makeConnection(),{draft:makeDraft(),quote,auth:{role:5,userId:10}})).rejects.toMatchObject({code:'MIXED_SERVICE_AGENT_REQUIRED'});
  });
  it('retains old fallback semantics, stores service metadata only on mixed rows and keeps it out of location DTOs',()=>{
    expect(storedJourneyService('CAR_RENTAL',{_dlJourneyServiceCode:'TRANSFER'})).toBe('CAR_RENTAL');
    expect(storedJourneyService('TRANSFER','malformed legacy json')).toBe('TRANSFER');
    expect(storedJourneyService('TRANSFER',{})).toBe('TRANSFER');
    const updated=preserveJourneyServicePickup(pickup,{_dlJourneyServiceCode:'CHAUFFEUR'},'TRANSFER');
    expect(storedJourneyService('TRANSFER',JSON.stringify(updated))).toBe('CHAUFFEUR');
    const location=currentNativeLocation({pickup_details:updated,pick_up_location:pickup.address,pick_up_country_id:3,pick_up_city_id:25},'pickup');
    expect(location).not.toHaveProperty('_dlJourneyServiceCode');
    expect(preserveJourneyServicePickup(pickup,{},'TRANSFER')).toEqual(pickup);
    expect(journeyServiceSummary('TRANSFER',['TRANSFER'])).toEqual({serviceCodes:['TRANSFER'],isMixedService:false});
    expect(nativeJourneyServiceTypeSql('rd','arm')).toContain('rd.pickup_details');
  });
  it('copies service codes and chauffeur hours when rebooking, and rejects reversing a mixed reservation',()=>{
    const p={...passenger,passengerCount:2};
    const view={serviceCode:'TRANSFER',journeys:[
      {...transfer,vehicle:{vehicleClassId:60},passenger:p,options:[]},
      {...chauffeur,vehicle:{vehicleClassId:12},passenger:p,options:[],isHourly:true},
    ]};
    const schedules=[{startAt:'2027-02-01T10:00:00.000Z'},{startAt:'2027-02-02T09:00:00.000Z',requestedHours:5}];
    const out=rebookingDetails(view,schedules,false,Date.parse('2027-01-01'));
    expect(out.legs[1]).toMatchObject({serviceCode:'CHAUFFEUR',requestedHours:5,endAt:'2027-02-02T14:00:00.000Z'});
    expect(()=>rebookingDetails(view,schedules,true,Date.parse('2027-01-01'))).toThrow();
  });
  it('retains the existing per-journey driver window and aggregate completion semantics',()=>{
    const row={pick_up_date:'2027-01-06',pick_up_time:'09:00:00',drop_off_date:'2027-01-06',drop_off_time:'14:00:00'};
    expect(nativeDriverWindow({...row,service_type:1},'PICKUP').end).toBe('2027-01-06 14:00:00');
    expect(nativeDriverWindow({...row,service_type:3},'PICKUP').start).toBe('2027-01-06 09:00:00');
    expect(aggregateBookingStatus([{status:'COMPLETED'},{status:'IN_SERVICE'}])).toBe('IN_SERVICE');
    expect(aggregateBookingStatus([{status:'COMPLETED'},{status:'COMPLETED'}])).toBe('COMPLETED');
  });
});
