import {query} from '../db/pool.js';
import {AppError} from '../common/errors.js';
// Reject missing or invalid seats at allocation as well as during searches.
export async function assertVehicleCapacity(connection,vehicleId,passengers=1,luggage=0){
  const sql='SELECT seating_capacity,boot_capacity FROM vehicle_dimensions WHERE vehicle_id=? ORDER BY id DESC LIMIT 1';
  const rows=connection?(await connection.execute(sql,[vehicleId]))[0]:await query(sql,[vehicleId]);
  const numeric=value=>/^[0-9]+$/.test(String(value??'').trim())?Number(String(value).trim()):null;
  const seats=numeric(rows[0]?.seating_capacity),bags=numeric(rows[0]?.boot_capacity);
  if(!Number.isSafeInteger(seats)||seats<1||seats<passengers||(bags!==null&&bags<luggage))throw new AppError(422,'VEHICLE_CAPACITY_EXCEEDED','Selected vehicle cannot carry the requested passengers or luggage');
}
