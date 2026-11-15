import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import app from '../src/app.js';
import { pool,query,one } from '../src/db/pool.js';
import { signAccessToken } from '../src/services/tokens.js';
import { syncClientAssignments } from '../src/services/client-assignment-sync.js';
if(process.env.CLIENT_DB_TEST_DISPOSABLE!=='true'||process.env.PAYMENT_PROVIDER!=='mock')throw Error('Disposable schema and mock payments required');
let count=0;const check=(value,label)=>{assert.ok(value,label);count++;console.log('PASS',label);};
async function row(table,input={}){
  const cols=await query('SELECT COLUMN_NAME,DATA_TYPE,COLUMN_TYPE,IS_NULLABLE,COLUMN_DEFAULT,EXTRA FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?',[table]);
  const data={...input};
  for(const c of cols){if(c.COLUMN_NAME in data||c.IS_NULLABLE==='YES'||c.COLUMN_DEFAULT!==null||c.EXTRA.includes('auto_increment'))continue;
    data[c.COLUMN_NAME]=['int','bigint','tinyint','smallint','double','decimal','float'].includes(c.DATA_TYPE)?1:c.DATA_TYPE==='date'?'2027-12-01':c.DATA_TYPE==='time'?'10:00:00':['datetime','timestamp'].includes(c.DATA_TYPE)?'2027-12-01 10:00:00':c.DATA_TYPE==='enum'?c.COLUMN_TYPE.match(/'([^']+)'/)[1]:randomUUID().slice(0,20);}
  const keys=Object.keys(data),result=await query(`INSERT INTO \`${table}\` (${keys.map(k=>'`'+k+'`').join(',')}) VALUES (${keys.map(()=>'?').join(',')})`,Object.values(data));return result.insertId;
}
const users={},profiles={},tokens={};
async function account(name,role){
  const email=randomUUID()+'@finance.test',uid=await row('users',{user_name:email,email,full_name:name,role,status:0});
  users[name]=uid;tokens[name]=signAccessToken({id:uid,role});
  if(role===5)profiles[name]=await row('customers',{user_id:uid,uuid:randomUUID(),full_name:name,email,created_by:uid,status:1,is_registered:1});
  if(role===3)profiles[name]=await row('drivers',{user_id:uid,full_name:name});
}
async function api(method,path,body,status=200,who='admin',key=randomUUID()){
  const response=await request(app)[method]('/api/v1'+path).set('Authorization','Bearer '+tokens[who]).set('Idempotency-Key',key).send(body);
  assert.equal(response.status,status,path+': '+JSON.stringify(response.body));return response.body;
}
try{
  const schema=await query('SELECT TABLE_NAME,COLUMN_NAME,COLUMN_TYPE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME,ORDINAL_POSITION');
  await account('admin',1);await account('staff',2);await account('client',5);await account('otherClient',5);await account('driver',3);await account('otherDriver',3);
  const country=await row('countries',{code:'CH',name:'Finance Test',status:1});
  async function booking(paid=0){
    const id=await row('reservations',{uuid:randomUUID(),reservation_no:'FIN-'+randomUUID(),customer_id:profiles.client,user_id:users.admin,service_type:1,currency:'CHF',status:1,payment_status:paid===100?20:0});
    const leg=await row('reservation_details',{reservation_id:id,status:1,is_extra_service:0,days:2,pick_up_country_id:country,drop_off_country_id:country,pick_up_date:'2027-12-01',drop_off_date:'2027-12-01',pick_up_time:'10:00:00',drop_off_time:'12:00:00',pick_up_location:'Geneva',drop_off_location:'Zurich'});
    await row('reservation_costs',{reservation_id:id,reservation_details_id:leg,status:1,base_rate:100,optional_cost:0,insurance_cost:0,total_tax:0,total_amount:100,discount:0});
    await row('reservation_taxes',{reservation_id:id,reservation_details_id:leg,tax:8.1,status:1});
    if(paid)await row('reservation_payments',{reservation_id:id,total_due:100,payment_amount:paid,due_amount:100-paid,status:1,payment_type:3,user_id:users.admin});
    return {id,leg};
  }
  const paid=await booking(100),unpaid=await booking(),partial=await booking(40);
  const rd=await row('reservation_drivers',{reservation_id:paid.id,reservation_details_id:paid.leg,pick_up_driver_id:profiles.driver,status:1,user_id:users.admin});
  await syncClientAssignments({reservationId:paid.id});
  const assignment=await one('SELECT id FROM app_mobile_assignment_ids WHERE reservation_driver_id=? AND driver_id=? AND current_slot=1',[rd,profiles.driver]);
  const expense=await api('post',`/chauffeur/assignments/${assignment.id}/expenses`,{category:'TOLL',amount:20,currency:'CHF',description:'Motorway toll',incurredAt:new Date().toISOString()},201,'driver');
  check(expense.status==='SUBMITTED','chauffeur submission starts pending');
  const own=await api('get',`/chauffeur/expenses/status?status=pending&reservationId=${paid.id}`,undefined,200,'driver');
  check(own.meta.total===1&&own.items[0].id===expense.id&&own.items[0].statusLabel==='pending','JWT chauffeur reads own trip expense and pending alias');
  const other=await api('get',`/chauffeur/expenses/status?reservationId=${paid.id}&driverId=${profiles.driver}`,undefined,200,'otherDriver');
  check(other.items.length===0,'another driver cannot use an external driverId to view these expenses');
  await api('get','/operations/expenses',undefined,403,'driver');
  await api('patch',`/operations/expenses/${expense.id}`,{status:'APPROVED'},403,'client');
  await api('post',`/operations/bookings/${paid.id}/customer-charges`,{title:'Toll',amount:20,expenseId:expense.id},409);
  await api('patch',`/operations/expenses/${expense.id}`,{status:'REIMBURSED'},409);
  check((await api('get','/operations/expenses?status=SUBMITTED',undefined,200,'staff')).items.some(e=>e.id===expense.id),'staff sees pending review queue');
  await api('patch',`/operations/expenses/${expense.id}`,{status:'APPROVED',reviewNote:'Receipt verified'});
  const approved=await api('get',`/chauffeur/expenses/status?status=APPROVED&reservationId=${paid.id}`,undefined,200,'driver');
  check(approved.items[0].reviewNote==='Receipt verified','admin decision and review note appear in chauffeur API');
  check((await api('get',`/bookings/${paid.id}/additional-charges`,undefined,200,'client')).summary.amountDue===0,'expense approval alone never changes customer fare');
  const key=randomUUID(),body={title:'Motorway toll',amount:20,expenseId:expense.id};
  const charge=await api('post',`/operations/bookings/${paid.id}/customer-charges`,body,201,'admin',key);
  check(charge.tax===1.6&&charge.totalAmount===22,'customer charge uses saved 8.1 percent VAT and currency rounding');
  const again=await api('post',`/operations/bookings/${paid.id}/customer-charges`,body,200,'admin',key);
  check(again.reused&&again.chargeLegId===charge.chargeLegId,'idempotency avoids duplicate billable charge');
  await api('post',`/operations/bookings/${paid.id}/customer-charges`,body,409);
  await api('post',`/operations/bookings/${paid.id}/customer-charges`,{...body,amount:21},409,'admin',key);
  let d=await api('get',`/bookings/${paid.id}/additional-charges`,undefined,200,'client');
  check(d.allocation.collectionMode==='SECONDARY'&&d.summary.paid===100&&d.summary.amountDue===22&&d.allocation.additional.items[0].title==='Motorway toll','paid initial fare exposes a separate named secondary charge only');
  check(d.sections.find(s=>s.isExtraService).tax.basis==='OVERALL_EXCLUDING_INSURANCE','charge breakdown uses current VAT policy');
  await api('get',`/bookings/${paid.id}/additional-charges`,undefined,403,'otherClient');
  const admin=await api('get',`/operations/bookings/${paid.id}`);
  check(admin.paymentBreakdown.summary.amountDue===22&&admin.expenses.items.some(e=>e.id===expense.id),'admin booking endpoint shares customer totals and expense state');
  const workspace=await api('get',`/operations/workspace?view=booking&reservationId=${paid.id}`);
  check(workspace.paymentBreakdown.allocation.collectionMode==='SECONDARY','existing admin workspace includes matching split-payment details');
  await api('post',`/payments/${d.payment.paymentId}/retry`,{},200,'client');
  await api('post',`/payments/${d.payment.paymentId}/mock-confirm`,{},200,'client');
  d=await api('get',`/bookings/${paid.id}/additional-charges`,undefined,200,'client');
  check(d.summary.paid===122&&d.summary.amountDue===0&&d.allocation.collectionMode==='NONE','secondary payment records only 22 and clears outstanding balance');
  await api('patch',`/operations/expenses/${expense.id}`,{status:'REIMBURSED',reviewNote:'Paid to chauffeur'});
  check((await api('get',`/chauffeur/expenses/status?status=REIMBURSED`,undefined,200,'driver')).items.some(e=>e.id===expense.id),'reimbursement status syncs independently of customer payment');
  await api('patch',`/operations/expenses/${expense.id}`,{status:'REJECTED'},409);
  for(const [b,expected] of [[unpaid,122],[partial,82]]){
    await api('post',`/operations/bookings/${b.id}/customer-charges`,{title:'Waiting time',amount:20},201);
    const v=await api('get',`/bookings/${b.id}/payment-breakdown`,undefined,200,'client');
    check(v.allocation.collectionMode==='COMBINED'&&v.summary.amountDue===expected,'unpaid or partial booking combines only outstanding original fare plus new taxed charges: '+expected);
    await api('post',`/payments/${v.payment.paymentId}/retry`,{},200,'client');
    await api('post',`/payments/${v.payment.paymentId}/mock-confirm`,{},200,'client');
    check((await api('get',`/bookings/${b.id}/additional-charges`,undefined,200,'client')).summary.amountDue===0,'combined payment fully settles reservation');
  }
  const rejected=await api('post',`/chauffeur/assignments/${assignment.id}/expenses`,{category:'OTHER',amount:5,currency:'CHF',incurredAt:new Date().toISOString()},201,'driver');
  await api('patch',`/operations/expenses/${rejected.id}`,{status:'REJECTED',reviewNote:'Duplicate receipt'});
  check((await api('get',`/chauffeur/expenses/status?status=REJECTED`,undefined,200,'driver')).items.some(e=>e.id===rejected.id&&e.reviewNote==='Duplicate receipt'),'rejected expenses and reasons are visible to submitting driver');
  await api('post',`/operations/bookings/${paid.id}/customer-charges`,{title:'Rejected cost',amount:5,expenseId:rejected.id},409);
  assert.deepEqual(await query('SELECT TABLE_NAME,COLUMN_NAME,COLUMN_TYPE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME,ORDINAL_POSITION'),schema);
  check(true,'all finance flows preserve every existing table and column');
  console.log(`BOOKING FINANCE INTEGRATION: ${count} checks passed`);
}finally{await pool.end();}
