// Assignment, journey and reservation are different lifecycle scopes.
// All status writes are made in the caller's transaction.
import { ASSIGNMENT_TRANSITIONS } from '../config/constants.js';
import { nativeLegStatusSql } from './legacy-reservation-adapter.js';

export const nextAllowedStatuses = status => ASSIGNMENT_TRANSITIONS[status] ?? [];
export const OPEN_ASSIGNMENT_SQL = "('OFFERED','ACKNOWLEDGED','PREPARING','ON_THE_WAY','ARRIVED','WAITING','PASSENGER_ONBOARD','IN_SERVICE','AT_STOP','DROPOFF_REACHED')";
export const STARTED_ASSIGNMENT_SQL = "('PREPARING','ON_THE_WAY','ARRIVED','WAITING','PASSENGER_ONBOARD','IN_SERVICE','AT_STOP','DROPOFF_REACHED')";
const activePriority = ['DROPOFF_REACHED','AT_STOP','IN_SERVICE','PASSENGER_ONBOARD','WAITING','ARRIVED','ON_THE_WAY','PREPARING','ACKNOWLEDGED','OFFERED','ASSIGNED'];

const activeStatus = statuses => activePriority.find(status => statuses.includes(status));
const toJourneyStatus = status => ['OFFERED','ACKNOWLEDGED'].includes(status) ? 'ASSIGNED' : status;

// Only actual, current role assignments count; missing native role mappings
// must not turn a partially staffed trip into a completed trip.
export function aggregateJourneyStatus(rows, { rentalCollection = false } = {}) {
  const statuses = rows.filter(row => row.assignment_status).map(row => row.assignment_status);
  const operational = statuses.filter(s => !['CANCELLED','DECLINED'].includes(s));
  const running = activeStatus(operational);
  if (running) return toJourneyStatus(running);
  const covers = (row, role, driver) => Number(row.driver_id) === Number(driver) &&
    [role,'BOTH'].includes(row.assignment_role) && ['COMPLETED','NO_SHOW'].includes(row.assignment_status);
  const required = [];
  for (const row of rows) {
    if (row.pick_up_driver_id) required.push([row.native_id,'PICKUP',row.pick_up_driver_id]);
    if (row.drop_off_driver_id) required.push([row.native_id,'DROPOFF',row.drop_off_driver_id]);
  }
  if (required.some(([id,role,driver]) => !rows.some(row => row.native_id === id && covers(row,role,driver)))) return 'ASSIGNED';
  if (rentalCollection && !rows.some(row => ['DROPOFF','BOTH'].includes(row.assignment_role) &&
      ['COMPLETED','NO_SHOW'].includes(row.assignment_status))) return 'ASSIGNED';
  if (operational.length && operational.every(s => s === 'COMPLETED')) return 'COMPLETED';
  if (operational.length && operational.every(s => ['COMPLETED','NO_SHOW'].includes(s))) return 'NO_SHOW';
  return 'ASSIGNED';
}

export function aggregateBookingStatus(legs) {
  const statuses = legs.map(leg => leg.status);
  if (statuses.length && statuses.every(s => s === 'COMPLETED')) return 'COMPLETED';
  if (statuses.length && statuses.every(s => ['COMPLETED','NO_SHOW'].includes(s))) return 'NO_SHOW';
  const active = activeStatus(statuses);
  if (active) return toJourneyStatus(active);
  // A later unassigned journey must keep the reservation open.
  return 'CONFIRMED';
}

export async function readJourneyAssignmentRows(connection, detailId) {
  const [rows] = await connection.execute(`SELECT rd.id AS native_id,rd.pick_up_driver_id,rd.drop_off_driver_id,
    a.id,a.driver_id,a.assignment_role,a.assignment_status
    FROM reservation_drivers rd LEFT JOIN app_mobile_assignment_ids a
      ON a.reservation_driver_id=rd.id AND a.current_slot=1
    WHERE rd.reservation_details_id=? AND rd.status=1 AND rd.deleted_at IS NULL
    ORDER BY rd.id,a.id FOR UPDATE`,[detailId]);
  return rows;
}

export async function calculateJourneyStatus(connection, assignment) {
  const [parents] = await connection.execute('SELECT service_type,is_pick_up_and_collection FROM reservations WHERE id=? FOR UPDATE',[assignment.reservation_id]);
  const parent = parents[0];
  const rows = await readJourneyAssignmentRows(connection, assignment.reservation_details_id);
  return aggregateJourneyStatus(rows,{rentalCollection:Number(parent?.service_type)===2 && Number(parent?.is_pick_up_and_collection)===1});
}

export async function updateBookingJourneyAggregate(connection, reservationId) {
  const [parents] = await connection.execute('SELECT status,lifecycle_status FROM reservations WHERE id=? FOR UPDATE',[reservationId]);
  const parent = parents[0];
  if(Number(parent?.status)===3)return 'CANCELLED';
  if(Number(parent?.status)===2)return 'COMPLETED';
  const [legs] = await connection.execute(`SELECT d.id,${nativeLegStatusSql('d')} AS status FROM reservation_details d
    WHERE d.reservation_id=? AND d.status=1 AND d.deleted_at IS NULL AND COALESCE(d.is_extra_service,0)=0
    ORDER BY d.id FOR UPDATE`,[reservationId]);
  const status = aggregateBookingStatus(legs);
  // Do not discard a pending customer/admin request when a driver progresses.
  if (status !== 'COMPLETED' && ['CHANGE_REQUESTED','CANCELLATION_REQUESTED','CHANGE_PAYMENT_PENDING'].includes(parent?.lifecycle_status)) return parent.lifecycle_status;
  await connection.execute(`UPDATE reservations SET lifecycle_status=?,status=IF(?='COMPLETED',2,status),updated_at=NOW()
    WHERE id=? AND status NOT IN (2,3)`,[status,status,reservationId]);
  return status;
}
