import { storedJourneyService } from './journey-service-policy.js';
import { LEGACY_SERVICE_TYPES } from './legacy-pricing-rules.js';
import {createHash} from 'node:crypto';
import Decimal from 'decimal.js';
import {transaction} from '../db/pool.js';
import {AppError,notFound} from '../common/errors.js';
import {writeActivityLog} from './activity-log.js';
import {markNativeFinancialChange} from './native-financials.js';
import { calculateBookingTotals, roundMoney } from './booking-totals.js';
import { syncNativeBalancePayment } from './native-balance-payment.js';

const digest=value=>createHash('sha256').update(value).digest('hex');
const parse=value=>typeof value==='string'?JSON.parse(value):value;
export async function addCustomerCharge({reservationId,actorUserId,title,amount,expenseId=null,reservationDetailsId=null,idempotencyKey}){
  const amountWhole=roundMoney(amount);
  if(amountWhole<=0)throw new AppError(422,'INVALID_CUSTOMER_CHARGE','Charge must be positive');
  const reference=digest(idempotencyKey),requestHash=digest(JSON.stringify({title,amount:amountWhole,expenseId,reservationDetailsId}));
  return transaction(async connection=>{
    // Serialize all balance-changing charge creation for this reservation.
    const [parents]=await connection.execute('SELECT id,currency,status,payment_status,service_type FROM reservations WHERE id=? AND deleted_at IS NULL FOR UPDATE',[reservationId]);
    const parent=parents[0];if(!parent)throw notFound('Booking not found');
    if(Number(parent.status)===3)throw new AppError(409,'BOOKING_CANCELLED','A cancelled booking needs financial review before adding charges');
    const [logs]=await connection.execute("SELECT new_values FROM activity_logs WHERE subject_type='Reservation' AND subject_id=? AND feature_name='customer_charge' AND action='created' ORDER BY id",[reservationId]);
    for(const log of logs){
      const entry=parse(log.new_values);
      if(entry.reference===reference){
        if(entry.requestHash!==requestHash)throw new AppError(409,'IDEMPOTENCY_CONFLICT','This key already refers to a different charge');
        return {...entry.result,reused:true};
      }
      if(expenseId&&Number(entry.expenseId)===Number(expenseId))throw new AppError(409,'EXPENSE_ALREADY_BILLED','This driver expense already has a customer charge');
    }
    if(expenseId){
      const [expenses]=await connection.execute('SELECT * FROM app_driver_expenses WHERE id=? AND reservation_id=? FOR UPDATE',[expenseId,reservationId]);
      const expense=expenses[0];if(!expense)throw notFound('Driver expense not found for this booking');
      if(!['APPROVED','REIMBURSED'].includes(expense.status))throw new AppError(409,'EXPENSE_NOT_APPROVED','Review and approve the driver expense before billing it');
      const currency=parent.currency==='€'?'EUR':parent.currency;
      if(expense.currency!==currency)throw new AppError(409,'EXPENSE_CURRENCY_MISMATCH','Expense currency differs from the booking');
      if(new Decimal(amountWhole).gt(expense.amount))throw new AppError(422,'CHARGE_EXCEEDS_EXPENSE','Customer charge before tax cannot exceed the approved expense');
    }
    const [legs]=await connection.execute(`SELECT d.id,d.pickup_details,d.pick_up_country_id,d.drop_off_country_id,d.pick_up_date,d.pick_up_time,
      (SELECT t.tax FROM reservation_taxes t WHERE t.reservation_details_id=d.id AND t.status=1 ORDER BY t.id DESC LIMIT 1) AS tax_rate
      FROM reservation_details d WHERE d.reservation_id=? AND d.status=1 AND d.deleted_at IS NULL
        AND COALESCE(d.is_extra_service,0)=0 AND (? IS NULL OR d.id=?) ORDER BY d.id`,[reservationId,reservationDetailsId,reservationDetailsId]);
    const leg=legs[0];if(!leg)throw new AppError(409,'BOOKING_LEG_REQUIRED','A native booking leg is required for this charge');
    const primary=Object.keys(LEGACY_SERVICE_TYPES).find(code=>LEGACY_SERVICE_TYPES[code]===Number(parent.service_type));
    const serviceCode=storedJourneyService(primary,leg.pickup_details);
    if(!reservationDetailsId&&legs.some(d=>storedJourneyService(primary,d.pickup_details)!==serviceCode||Number(d.pick_up_country_id)!==Number(leg.pick_up_country_id)||Number(d.tax_rate)!==Number(leg.tax_rate)))
      throw new AppError(422,'CHARGE_LEG_REQUIRED','Choose reservationDetailsId for a booking with different services, countries or tax rates');
    let taxRate=leg.tax_rate;
    if(taxRate==null){
      const [configured]=await connection.execute(`SELECT COALESCE(SUM(amount),0) AS rate FROM tax_surecharges
        WHERE country_id=? AND service_type=? AND status=1 AND deleted_at IS NULL`,[leg.pick_up_country_id,LEGACY_SERVICE_TYPES[serviceCode]??parent.service_type]);
      taxRate=Number(configured[0].rate);
    }
    if(!Number.isFinite(Number(taxRate))||Number(taxRate)<0)throw new AppError(409,'TAX_RATE_REVIEW_REQUIRED','The booking tax rate needs operations review');
    const currency=parent.currency==='€'?'EUR':String(parent.currency).trim().toUpperCase();
    const totals=calculateBookingTotals(amountWhole,0,0,taxRate,{currency});
    const [detail]=await connection.execute(`INSERT INTO reservation_details
      (reservation_id,is_extra_service,days,approximate_distance,pick_up_location,drop_off_location,pick_up_date,drop_off_date,
       pick_up_time,drop_off_time,pick_up_country_id,drop_off_country_id,service_details,status,created_at,updated_at)
      VALUES (?,1,1,0,'--','--',DATE(?),DATE(?),?,?,?, ?,?,1,NOW(),NOW())`,
      [reservationId,leg.pick_up_date,leg.pick_up_date,leg.pick_up_time,leg.pick_up_time,leg.pick_up_country_id,leg.drop_off_country_id,title]);
    await connection.execute(`INSERT INTO reservation_costs
      (reservation_id,reservation_details_id,discount,base_rate,base_tax,optional_cost,one_way_drop_off_charge,
       car_with_driver_extra_cost,insurance_cost,net_cost,total_tax,total_amount,user_id,status,created_at,updated_at)
      VALUES (?,?,0,?,?,0,0,0,0,?,?,?,?,1,NOW(),NOW())`,
      [reservationId,detail.insertId,amountWhole,totals.totalTax,
        Number(parent.service_type)===2?totals.total:totals.netCost,totals.totalTax,totals.total,actorUserId]);
    await connection.execute(`INSERT INTO reservation_taxes (reservation_id,reservation_details_id,tax,status,created_at,updated_at)
      VALUES (?,?,?,1,NOW(),NOW())`,[reservationId,detail.insertId,taxRate]);
    const result={reservationId,chargeLegId:detail.insertId,amount:amountWhole,currency,
      tax:totals.totalTax,totalAmount:totals.total,taxRate:Number(taxRate),sourceExpenseId:expenseId};
    await markNativeFinancialChange(connection,reservationId);
    const balance=await syncNativeBalancePayment(connection,reservationId,actorUserId);
    result.paymentId=balance.payment?.id??null;result.paymentReview=balance.blocked?balance.reason:null;
    await writeActivityLog(connection,{subjectType:'Reservation',subjectId:reservationId,featureName:'customer_charge',featureId:detail.insertId,
      action:'created',description:title,newValues:{reference,requestHash,expenseId,result},userId:actorUserId});
    return {...result,reused:false};
  });
}
