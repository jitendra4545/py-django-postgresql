import { describe, it, expect, vi } from 'vitest';
import { aggregateJourneyStatus, aggregateBookingStatus, updateBookingJourneyAggregate, nextAllowedStatuses } from '../src/services/journey-status.js';
import { desiredRoles, canonicalContinuousAssignment, reconcileNativeRows } from '../src/services/client-assignment-sync.js';

const row = (status, options = {}) => ({
  native_id: 1, driver_id: 7, pick_up_driver_id: 7, drop_off_driver_id: 7,
  assignment_role:'BOTH', assignment_status: status, ...options,
});
const leg = status => ({status});

describe('journey and booking scopes', () => {
  it('preserves a completed journey when another leg is in service', () => {
    const completed=aggregateJourneyStatus([row('COMPLETED')]);
    expect(completed).toBe('COMPLETED');
    expect(aggregateBookingStatus([leg(completed),leg('IN_SERVICE')])).toBe('IN_SERVICE');
  });
  it('does not finish a reservation with a future unassigned journey', () => {
    expect(aggregateBookingStatus([leg('COMPLETED'),leg('PENDING')])).toBe('CONFIRMED');
  });
  it('completes only once every active leg is complete', () => {
    expect(aggregateBookingStatus([leg('COMPLETED'),leg('COMPLETED')])).toBe('COMPLETED');
    expect(aggregateBookingStatus([])).toBe('CONFIRMED');
  });
  it('keeps a genuine second role active on the same journey', () => {
    expect(aggregateJourneyStatus([
      row('COMPLETED',{assignment_role:'PICKUP'}),
      row('IN_SERVICE',{assignment_role:'DROPOFF',driver_id:8,drop_off_driver_id:8}),
    ])).toBe('IN_SERVICE');
  });
  it('does not complete a journey with a missing assigned role', () => {
    expect(aggregateJourneyStatus([row('COMPLETED',{assignment_role:'PICKUP'})])).toBe('ASSIGNED');
  });
  it('keeps rental delivery and collection independent, including an unassigned collection', () => {
    expect(aggregateJourneyStatus([row('COMPLETED',{assignment_role:'PICKUP',drop_off_driver_id:null})],{rentalCollection:true})).toBe('ASSIGNED');
    expect(aggregateJourneyStatus([row('COMPLETED',{assignment_role:'PICKUP'}),row('COMPLETED',{assignment_role:'DROPOFF'})],{rentalCollection:true})).toBe('COMPLETED');
  });
  it('does not count declined/cancelled roles as completed', () => {
    expect(aggregateJourneyStatus([row('DECLINED')])).toBe('ASSIGNED');
    expect(aggregateJourneyStatus([row('CANCELLED')])).toBe('ASSIGNED');
  });
  it('keeps no-show separate from completion', () => {
    expect(aggregateJourneyStatus([row('NO_SHOW')])).toBe('NO_SHOW');
    expect(aggregateBookingStatus([leg('COMPLETED'),leg('NO_SHOW')])).toBe('NO_SHOW');
  });
  it('preserves legal transitions and guards against skipping dropoff', () => {
    expect(nextAllowedStatuses('IN_SERVICE')).toEqual(['AT_STOP','DROPOFF_REACHED']);
    expect(nextAllowedStatuses('DROPOFF_REACHED')).toEqual(['COMPLETED']);
    expect(nextAllowedStatuses('COMPLETED')).toEqual([]);
  });
  it('updates only the booking aggregate, not other journey rows', async () => {
    const execute=vi.fn().mockResolvedValueOnce([[{status:1,lifecycle_status:'IN_SERVICE'}]])
      .mockResolvedValueOnce([[{id:1,status:'COMPLETED'},{id:2,status:'IN_SERVICE'}]]).mockResolvedValueOnce([{affectedRows:1}]);
    expect(await updateBookingJourneyAggregate({execute},9)).toBe('IN_SERVICE');
    expect(execute.mock.calls[2][1]).toEqual(['IN_SERVICE','IN_SERVICE',9]);
    expect(execute.mock.calls[2][0]).toMatch(/UPDATE reservations/);
    expect(execute.mock.calls[2][0]).not.toMatch(/UPDATE reservation_details/);
  });
  it('does not override a pending booking request', async () => {
    const execute=vi.fn().mockResolvedValueOnce([[{status:1,lifecycle_status:'CHANGE_REQUESTED'}]])
      .mockResolvedValueOnce([[{id:1,status:'IN_SERVICE'}]]);
    expect(await updateBookingJourneyAggregate({execute},9)).toBe('CHANGE_REQUESTED');
    expect(execute).toHaveBeenCalledTimes(2);
  });
});

describe('website assignment synchronization', () => {
  const native = {id:21,reservation_id:10,reservation_details_id:11,status:1,parent_status:1,
    detail_status:1,service_type:3,pick_up_driver_id:7,drop_off_driver_id:7,
    pick_up_date:'2026-12-25',pick_up_time:'12:00:00'};
  const pickup = {id:1,driver_id:7,assignment_role:'PICKUP',assignment_status:'IN_SERVICE'};
  const dropoff = {id:2,driver_id:7,assignment_role:'DROPOFF',assignment_status:'OFFERED'};
  it.each([1,3])('uses a single continuous task for service type %i',service_type=>{
    expect(desiredRoles({...native,service_type})).toEqual([['BOTH',7]]);
  });
  it('does not combine rentals or different drivers',()=>{
    expect(desiredRoles({...native,service_type:2})).toEqual([['PICKUP',7],['DROPOFF',7]]);
    expect(desiredRoles({...native,drop_off_driver_id:8})).toEqual([['PICKUP',7],['DROPOFF',8]]);
  });
  it('preserves the active ID instead of re-offering the ride',()=>{
    expect(canonicalContinuousAssignment(native,[pickup,dropoff])).toBe(pickup);
    expect(canonicalContinuousAssignment(native,[{...pickup,assignment_status:'COMPLETED'},dropoff]).id).toBe(1);
  });
  it('leaves separately progressed tasks alone for manual review',()=>{
    const both=[pickup,{...dropoff,assignment_status:'PREPARING'}];
    expect(canonicalContinuousAssignment(native,both)).toBeNull();
    expect(desiredRoles(native,both)).toEqual([['PICKUP',7],['DROPOFF',7]]);
  });
  it('retires a redundant offer without cancelling the active driver or creating a new assignment',async()=>{
    const execute=vi.fn(async (sql)=>{
      if(sql.includes('SELECT rd.*'))return [[native]];
      if(sql.includes('SELECT * FROM app_mobile_assignment_ids'))return [[{...pickup},{...dropoff}]];
      return [{affectedRows:1}];
    });
    await reconcileNativeRows({execute},{reservationId:10,notify:false});
    const writes=execute.mock.calls.filter(([sql])=>sql.includes('UPDATE'));
    expect(writes.some(([sql,params])=>sql.includes('current_slot=NULL')&&params[0]===2)).toBe(true);
    expect(writes.some(([sql,params])=>sql.includes("assignment_role='BOTH'")&&params[0]===1)).toBe(true);
    expect(writes.some(([sql])=>sql.includes('app_conversation_participants'))).toBe(false);
    expect(execute.mock.calls.some(([sql])=>sql.includes('INSERT INTO app_mobile_assignment_ids'))).toBe(false);
  });
});
