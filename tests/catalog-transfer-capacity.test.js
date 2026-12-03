import {describe,it,expect,vi} from 'vitest';
const state=vi.hoisted(()=>({query:vi.fn()}));
vi.mock('../src/db/pool.js',()=>({query:state.query}));
import express from 'express';
import supertest from 'supertest';
import router from '../src/modules/catalog.js';
const app=express();app.use('/catalog',router);
describe('class search indicative pricing and seating',()=>{
 it.each([false,true])('keeps SQL bindings aligned with optional trip dates (%s)',async withDates=>{
  state.query.mockReset().mockResolvedValue([{id:3,title:'Sedan',startingPrice:185,passengerCapacity:4,currency:'CHF'}]);
  const qs=withDates?'&startAt=2027-09-01T10%3A00%3A00.000Z&endAt=2027-09-01T12%3A00%3A00.000Z':'';
  const response=await supertest(app).get(`/catalog/vehicle-classes?serviceCode=TRANSFER&countryId=2&cityId=9&passengerCount=3${qs}`);
  expect(response.status).toBe(200);
  expect(response.body.items[0]).toMatchObject({startingPrice:185,passengerCapacity:4,startingPriceIndicative:true});
  const [sql,params]=state.query.mock.calls[0];
  expect(params).toHaveLength((sql.match(/\?/g)||[]).length);
  expect(sql).toContain('rental_duration_id=9');
  expect(sql).toContain('base_rate>0');
  expect(sql).toContain("TRIM(seats.seating_capacity) REGEXP '^0+$'");
  expect(sql).toContain('FROM vehicle_original_cities home');
  expect(sql).toContain(')) DESC,available_vehicle.id');
  expect(sql).not.toContain('vehicle_blocks');
  expect(sql).not.toContain('reservation_vehicles');
  expect(sql).not.toContain('>=3');
  expect(sql).not.toContain('THEN 0 ELSE amount');
 });
});
