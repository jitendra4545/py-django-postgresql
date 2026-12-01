// Seed 70 paid CHF test bookings, five per existing customer, without chauffeurs.
// Run: node scripts/seed-70-paid-bookings.mjs             (preview)
//      node scripts/seed-70-paid-bookings.mjs --write     (insert)
// Uses the configured DB_* connection. Payments are simulated approved bank transfers;
// no payment gateway is contacted. Repeat runs reuse the same reservation UUIDs.
import { createHash } from 'node:crypto';
import { pool, query, transaction } from '../src/db/pool.js';

const USERS = [12557,12556,12555,12554,12553,12552,12551,12550,12549,12548,12547,12546,12545,12544];
const START_DAY = '2026-11-28'; // Switzerland local calendar day; one 2-hour trip per day
const RUN = 'DL-TEST-70-20261127';
const routes = [
  ['Zurich Airport, Switzerland','Zurich HB, Switzerland','Zurich','Zurich'],
  ['Geneva Airport, Switzerland','Geneva Cornavin, Switzerland','Geneva','Geneva'],
  ['Zurich HB, Switzerland','Zurich Airport, Switzerland','Zurich','Zurich'],
  ['Geneva Cornavin, Switzerland','Geneva Airport, Switzerland','Geneva','Geneva'],
];
const dateAt = i => { const d = new Date(`${START_DAY}T12:00:00Z`); d.setUTCDate(d.getUTCDate()+i); return d.toISOString().slice(0,10); };
const uuidFor = (userId, slot) => {const h=createHash('sha256').update(`${RUN}:${userId}:${slot}`).digest('hex');return `${h.slice(0,8)}-${h.slice(8,12)}-4${h.slice(13,16)}-a${h.slice(17,20)}-${h.slice(20,32)}`;};
const sql = async (c, statement, args=[]) => (await c.execute(statement,args))[0];

try {
  const [country] = await query("SELECT id FROM countries WHERE code='CH' AND deleted_at IS NULL ORDER BY id LIMIT 1");
  if (!country) throw Error('Switzerland (CH) was not found in countries');
  const customers = new Map();
  for (const uid of USERS) {
    const profiles = await query(`SELECT c.id,c.full_name,u.email FROM customers c JOIN users u ON u.id=c.user_id
      WHERE u.id=? AND u.role=5 AND u.status=0 AND u.deleted_at IS NULL AND c.deleted_at IS NULL AND c.status=1 ORDER BY c.id DESC LIMIT 1`,[uid]);
    if (!profiles.length) throw Error(`Active customer profile missing for users.id=${uid}; no bookings inserted`);
    customers.set(uid,profiles[0]);
  }
  const jobs = USERS.flatMap((uid,customerIndex)=>Array.from({length:5},(_,slot)=>({
    uid,slot,date:dateAt(customerIndex*5+slot),route:routes[(customerIndex+slot)%routes.length],
    amount:100+(customerIndex%5)*25+slot*10,passengers:2+(slot%2),uuid:uuidFor(uid,slot)
  })));
  if (!process.argv.includes('--write')) {
    console.log(`PREVIEW: ${jobs.length} bookings; ${USERS.length} customers; dates ${jobs[0].date} to ${jobs.at(-1).date}; CHF 100–240. Run with --write to insert.`);
    console.table(jobs.map(j=>({user_id:j.uid,customer_id:customers.get(j.uid).id,date:j.date,amount:j.amount,uuid:j.uuid})));
  } else {
    let created=0,reused=0;
    for (const j of jobs) {
      const result=await transaction(async c=>{
        const existing=await sql(c,'SELECT id,reservation_no FROM reservations WHERE uuid=? FOR UPDATE',[j.uuid]);
        if (existing.length) return {id:existing[0].id,no:existing[0].reservation_no,reused:true};
        const city=await sql(c,'SELECT id FROM cities WHERE country_id=? AND LOWER(name)=LOWER(?) AND deleted_at IS NULL ORDER BY id LIMIT 1',[country.id,j.route[2]]);
        const vehicle=await sql(c,`SELECT v.id,v.vehicle_class_id FROM vehicles v
          JOIN vehicle_service_types vst ON vst.vehicle_id=v.id AND vst.service_type=1
          WHERE v.status=1 AND v.online_booking_status=1 AND v.deleted_at IS NULL
            AND EXISTS (SELECT 1 FROM vehicle_cities vc WHERE vc.vehicle_id=v.id AND vc.country='CH' AND vc.deleted_at IS NULL)
            AND (SELECT CAST(dim.seating_capacity AS UNSIGNED) FROM vehicle_dimensions dim WHERE dim.vehicle_id=v.id ORDER BY dim.id DESC LIMIT 1)>=?
            AND NOT EXISTS (SELECT 1 FROM vehicle_reserved_dates x WHERE x.vehicle_id=v.id AND x.reserved_date=?)
            AND NOT EXISTS (SELECT 1 FROM vehicle_blocks b WHERE b.vehicle_id=v.id AND b.start_date<=? AND b.end_date>=?)
          ORDER BY v.id LIMIT 1`,[j.passengers,j.date,j.date,j.date]);
        if (!vehicle.length) throw Error(`No available Swiss chauffeur vehicle for ${j.date}; transaction rolled back`);
        const r=await sql(c,`INSERT INTO reservations
          (uuid,reservation_no,service_type,service_code,source_channel,customer_id,user_id,created_by_user_id,
           currency,currency_code,status,lifecycle_status,payment_status,payment_method,payment_method_note,
           special_note,created_at,updated_at)
          VALUES (?,'PENDING',1,'CHAUFFEUR',?, ?,?,?,'CHF','CHF',1,'CONFIRMED',20,3,?, ?,NOW(),NOW())`,
          [j.uuid,RUN,customers.get(j.uid).id,j.uid,j.uid,'Test bank transfer; no external payment','TEST DATA: '+RUN]);
        const id=r.insertId,no=`TEST-${id}`;
        await sql(c,'UPDATE reservations SET reservation_no=? WHERE id=?',[no,id]);
        const d=await sql(c,`INSERT INTO reservation_details
          (reservation_id,sequence_no,is_extra_service,days,is_hourly,approximate_distance,
           pick_up_location,drop_off_location,pick_up_date,drop_off_date,pick_up_time,drop_off_time,
           pick_up_country_id,drop_off_country_id,pick_up_city,drop_off_city,pick_up_city_id,drop_off_city_id,
           status,vehicle_class_id,passenger_count,luggage_count,pickup_details,dropoff_details,created_at,updated_at)
          VALUES (?,1,0,2,1,15,?,?,?,?, '10:00:00','12:00:00',?,?,?,?,?,?,1,?,?,1,?,?,NOW(),NOW())`,
          [id,j.route[0],j.route[1],j.date,j.date,country.id,country.id,j.route[2],j.route[3],city[0]?.id??0,city[0]?.id??0,
           vehicle[0].vehicle_class_id,j.passengers,JSON.stringify({address:j.route[0]}),JSON.stringify({address:j.route[1]})]);
        await sql(c,`INSERT INTO reservation_costs
          (reservation_id,reservation_details_id,base_rate,base_tax,optional_cost,one_way_drop_off_charge,
           car_with_driver_extra_cost,insurance_cost,net_cost,total_tax,total_amount,discount,user_id,status,created_at,updated_at)
          VALUES (?,?,?,0,0,0,0,0,?,0,?,0,?,1,NOW(),NOW())`,[id,d.insertId,j.amount,j.amount,j.amount,j.uid]);
        await sql(c,`INSERT INTO reservation_vehicles
          (reservation_id,reservation_details_id,vehicle_id,pick_up_date,drop_off_date,pick_up_time,drop_off_time,status,user_id,created_at,updated_at)
          VALUES (?,?,?, ?,?,'10:00:00','12:00:00',1,?,NOW(),NOW())`,[id,d.insertId,vehicle[0].id,j.date,j.date,j.uid]);
        await sql(c,`INSERT INTO vehicle_reserved_dates
          (vehicle_id,reservation_id,reservation_detail_id,reserved_date,type,created_at,updated_at)
          VALUES (?,?,?,?,1,NOW(),NOW())`,[vehicle[0].id,id,d.insertId,j.date]);
        await sql(c,`INSERT INTO reservation_payments
          (reservation_id,total_due,payment_amount,due_amount,payment_type,note,payment_date,status,user_id,created_at,updated_at)
          VALUES (?,?,?,0,3,?, ?,1,?,NOW(),NOW())`,[id,j.amount,j.amount,`SIMULATED TEST PAYMENT ${RUN}`,j.date,j.uid]);
        return {id,no,reused:false};
      });
      result.reused?reused++:created++;
      console.log(`${result.reused?'EXISTS':'CREATED'} user=${j.uid} reservation_id=${result.id} reservation_no=${result.no} ${j.date} CHF ${j.amount}`);
    }
    console.log(`Finished: ${created} created, ${reused} already existed. Chauffeur assignments: none.`);
  }
} finally { await pool.end(); }
