import { one,transaction } from '../db/pool.js';
import { env } from '../config/env.js';
import { retrievePaymentIntent,toMinorUnits,PaymentGatewayError } from './payment-provider.js';
import { parsePaymentPayload,updatedProviderPayload,ACTIVE_PAYMENT_STATES } from './booking-payment-policy.js';
import { assertNativePaymentBalance,markNativeFinancialChange } from './native-financials.js';
import { recordBookingStatusEvent } from './mobile-status-events.js';
import { nativeLifecycleSql } from './legacy-reservation-adapter.js';

const safeGatewayDetails = raw => ({transactionId:raw.transactionId,merchantId:raw.merchantId,
  refno:raw.refno,status:raw.status,currency:raw.currency,
  amount:raw.settledAmount ?? raw.detail?.authorize?.amount ?? raw.detail?.settle?.amount ?? null});
const successful = status => ['settled','transmitted'].includes(String(status).toLowerCase());
const successfulRefund = status => ['settled','transmitted','credited'].includes(String(status).toLowerCase());

// Called both by the signed webhook and by authenticated status polling. The
// gateway GET, native balance, and provider reference are checked every time.
export async function reconcileDatatransTransaction(reference,{webhookPayload=null}={}) {
  const payment=await one('SELECT * FROM app_payment_transactions WHERE provider=? AND (provider_reference=? OR refund_reference=?)',
    ['datatrans',reference,reference]);
  if(!payment)return {outcome:'ignored'};
  const isRefund=String(payment.refund_reference)===String(reference);
  const gateway=await retrievePaymentIntent(reference);
  const raw=gateway.raw;
  const stored=parsePaymentPayload(payment.provider_payload);
  if(stored.reservationId && Number(stored.reservationId)!==Number(payment.reservation_id))
    throw new PaymentGatewayError('DATATRANS_BOOKING_MISMATCH',409);
  const v2Refund=isRefund && String(payment.provider_reference)===String(reference) && Boolean(stored.refundAttemptId);
  const expectedRef=isRefund&&!v2Refund?`DL-R-${payment.id}`:(stored.refno??`DL-${payment.id}-first`);
  if(String(raw.merchantId)!==String(env.DATATRANS_MERCHANT_ID) || raw.refno!==expectedRef ||
      String(raw.currency).toUpperCase()!==String(payment.currency).toUpperCase())
    throw new PaymentGatewayError('DATATRANS_REFERENCE_MISMATCH',409);
  const refundAttempt=v2Refund?raw.attempts?.find(attempt=>String(attempt.attemptId)===String(stored.refundAttemptId)&&attempt.type==='credit'):null;
  const refundComplete=v2Refund?Boolean(refundAttempt && successfulRefund(refundAttempt.status)):
    (isRefund && successfulRefund(raw.status));
  const amount=Number(v2Refund?(refundAttempt?.settledAmount ?? refundAttempt?.amount):
    isRefund?(raw.detail?.credit?.amount ?? raw.detail?.authorize?.amount):
      (raw.settledAmount ?? raw.detail?.authorize?.amount ?? raw.detail?.settle?.amount));
  if((isRefund?refundComplete:successful(raw.status)) && (!Number.isSafeInteger(amount) || amount<=0 ||
      (!isRefund && amount!==toMinorUnits(payment.amount)) || (isRefund && (amount>toMinorUnits(payment.amount) ||
        (v2Refund && (amount!==Number(stored.refundRequestedAmount) || Number(raw.refundedAmount)<amount))))))
    throw new PaymentGatewayError('DATATRANS_AMOUNT_MISMATCH',409);
  const outcome=await transaction(async connection=>{
    await connection.execute('SELECT id FROM reservations WHERE id=? FOR UPDATE',[payment.reservation_id]);
    const [rows]=await connection.execute('SELECT * FROM app_payment_transactions WHERE id=? FOR UPDATE',[payment.id]);
    const current=rows[0];
    if(!current || String(isRefund?current.refund_reference:current.provider_reference)!==String(reference))return 'ignored';
    if(webhookPayload){
      const eventId=`${reference}:${isRefund?`credit:${stored.refundAttemptId??'legacy'}`:'payment'}:${raw.status}`;
      try {
        await connection.execute(`INSERT INTO app_payment_webhook_events
          (provider,provider_event_id,payload,received_at) VALUES (?,?,?,NOW())`,
          ['datatrans',eventId,JSON.stringify({transactionId:reference,status:raw.status}),]);
      }catch(error){if(error?.code!=='ER_DUP_ENTRY')throw error;}
    }
    if(isRefund){
      if(!refundComplete)return 'pending';
      if(['REFUNDED','PARTIALLY_REFUNDED'].includes(current.status))return 'duplicate';
      const full=amount===toMinorUnits(current.amount);
      await connection.execute("UPDATE app_payment_transactions SET status=?,updated_at=NOW() WHERE id=?",
        [full?'REFUNDED':'PARTIALLY_REFUNDED',payment.id]);
      // Native refund accounting is handled by the client's refund workflow;
      // never invent a negative card payment in reservation_payments.
      if(full){
        const [other]=await connection.execute(`SELECT id FROM app_payment_transactions WHERE reservation_id=? AND id<>?
          AND status IN ('PAID','PARTIALLY_REFUNDED','REFUND_PENDING') LIMIT 1`,[payment.reservation_id,payment.id]);
        if(!other.length){
          await connection.execute('UPDATE reservations SET payment_status=0,updated_at=NOW() WHERE id=?',[payment.reservation_id]);
          const [requests]=await connection.execute("SELECT id FROM app_booking_cancellation_requests WHERE reservation_id=? AND status='APPROVED_REFUND_PENDING' LIMIT 1 FOR UPDATE",[payment.reservation_id]);
          if(requests.length){
            await connection.execute("UPDATE app_booking_cancellation_requests SET status='APPROVED',updated_at=NOW() WHERE id=?",[requests[0].id]);
            await connection.execute("UPDATE reservations SET status=3,lifecycle_status='CANCELLED',updated_at=NOW() WHERE id=?",[payment.reservation_id]);
            await connection.execute('DELETE FROM vehicle_reserved_dates WHERE reservation_id=?',[payment.reservation_id]);
            await connection.execute("UPDATE reservation_vehicles SET status=2,deleted_at=NOW(),updated_at=NOW() WHERE reservation_id=? AND status=1",[payment.reservation_id]);
          }
        }
      }
      await markNativeFinancialChange(connection,payment.reservation_id);
      return 'refunded';
    }
    const previous=current.status;
    const state=gateway.status;
    if(previous==='PAID' || ['REFUND_PENDING','REFUNDED','PARTIALLY_REFUNDED'].includes(previous))return 'duplicate';
    if(!state){
      // Keep the last known state for new/unknown Datatrans enum values.
      await connection.execute('UPDATE app_payment_transactions SET provider_payload=?,updated_at=NOW() WHERE id=?',
        [updatedProviderPayload(current.provider_payload,{...safeGatewayDetails(raw),
          unmappedProviderStatus:String(raw.status??'')}),payment.id]);
      return 'unknown';
    }
    if(state==='PAID'){
      if(parsePaymentPayload(current.provider_payload).reconciliationRequired)return 'reconciliation';
      const position=await assertNativePaymentBalance(connection,current,{allowMismatch:true});
      if(!position.matches){
        await connection.execute('UPDATE app_payment_transactions SET status=?,provider_payload=?,updated_at=NOW() WHERE id=?',
          ['PROCESSING',updatedProviderPayload(current.provider_payload,{...safeGatewayDetails(raw),reconciliationRequired:true}),payment.id]);
        await recordBookingStatusEvent(connection,{reservationId:payment.reservation_id,status:'PAYMENT_RECONCILIATION_REQUIRED',actorUserId:payment.user_id,
          note:'Datatrans settled after native balance changed; manual ledger reconciliation required'});
        return 'reconciliation';
      }
      const [bookings]=await connection.execute(`SELECT r.status,${nativeLifecycleSql()} AS lifecycle_status FROM reservations r
        JOIN reservations arm ON arm.id=r.id WHERE r.id=? FOR UPDATE`,[payment.reservation_id]);
      if(!bookings.length || Number(bookings[0].status)===3 || !ACTIVE_PAYMENT_STATES.includes(bookings[0].lifecycle_status)){
        await connection.execute('UPDATE app_payment_transactions SET status=?,provider_payload=?,updated_at=NOW() WHERE id=?',
          ['PROCESSING',updatedProviderPayload(current.provider_payload,{...safeGatewayDetails(raw),reconciliationRequired:true}),payment.id]);
        return 'reconciliation';
      }
      await connection.execute(`INSERT INTO reservation_payments
        (reservation_id,total_due,payment_amount,due_amount,payment_type,note,payment_date,status,user_id,created_at,updated_at)
        VALUES (?,?,?,?,2,?,NOW(),1,?,NOW(),NOW())`,
        [payment.reservation_id,position.total,payment.amount,Math.max(0,position.balance-Number(payment.amount)),
          `Datatrans payment ${reference}`,payment.user_id]);
      const fullyPaid=position.balance-Number(payment.amount)<0.005;
      await connection.execute('UPDATE reservations SET payment_status=IF(?, ?,payment_status),status=IF(status=2,2,1),updated_at=NOW() WHERE id=?',
        [fullyPaid,env.LEGACY_PAID_PAYMENT_STATUS,payment.reservation_id]);
      await connection.execute(`UPDATE reservations SET lifecycle_status=CASE WHEN lifecycle_status IN
        ('PAYMENT_PENDING','CHANGE_PAYMENT_PENDING','PAYMENT_DUE','PAYMENT_FAILED') THEN ? ELSE lifecycle_status END,
        updated_at=NOW() WHERE id=?`,[fullyPaid?'CONFIRMED':'PAYMENT_DUE',payment.reservation_id]);
      await connection.execute('UPDATE app_payment_transactions SET status=?,provider_payload=?,updated_at=NOW() WHERE id=?',
        ['PAID',updatedProviderPayload(current.provider_payload,safeGatewayDetails(raw)),payment.id]);
      await recordBookingStatusEvent(connection,{reservationId:payment.reservation_id,status:fullyPaid?'CONFIRMED':'PAYMENT_DUE',actorUserId:payment.user_id,
        note:'Datatrans payment verified'});
      await markNativeFinancialChange(connection,payment.reservation_id);
      return 'paid';
    }
    if(previous==='PROCESSING' && state==='PROCESSING')return 'pending';
    // A previous unknown status may have been stored as PROCESSING. The
    // provider's explicit initialized state restores the SDK launch state.
    if(previous==='PROCESSING' && state==='REQUIRES_ACTION' &&
        parsePaymentPayload(current.provider_payload).reconciliationRequired)return 'reconciliation';
    await connection.execute('UPDATE app_payment_transactions SET status=?,provider_payload=?,updated_at=NOW() WHERE id=?',
      [state,updatedProviderPayload(current.provider_payload,safeGatewayDetails(raw)),payment.id]);
    if(state==='FAILED' && previous!=='FAILED'){
      await connection.execute("UPDATE reservations SET lifecycle_status='PAYMENT_FAILED',updated_at=NOW() WHERE id=? AND lifecycle_status IN ('PAYMENT_PENDING','PAYMENT_DUE')",[payment.reservation_id]);
    }
    return state==='REQUIRES_ACTION'?'pending':'updated';
  });
  return {outcome,paymentId:payment.id,reservationId:payment.reservation_id,status:gateway.status};
}
