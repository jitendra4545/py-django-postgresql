import { transaction } from '../db/pool.js';
import { randomUUID } from 'node:crypto';
import { env } from '../config/env.js';
import { AppError } from '../common/errors.js';
import { createPaymentIntent,retrievePaymentIntent,cancelAbandonedPayment,toMinorUnits } from './payment-provider.js';
import { assertNativePaymentBalance } from './native-financials.js';
import { syncNativeBalancePayment } from './native-balance-payment.js';
import { parsePaymentPayload,updatedProviderPayload } from './booking-payment-policy.js';

export async function initializeNativeBalanceIntent(paymentId,reservationId,userId){
  const payment=await transaction(async connection=>{
    const balance=await syncNativeBalancePayment(connection,reservationId,userId);
    if(balance.blocked)throw new AppError(409,'PAYMENT_RECONCILIATION_REQUIRED',balance.reason);
    const [webPending]=await connection.execute("SELECT id FROM activity_logs WHERE subject_type='Reservation' AND subject_id=? AND feature_name='website_payment' AND action='created' LIMIT 1",[reservationId]);
    if(webPending.length)throw new AppError(409,'WEBSITE_PAYMENT_PENDING','A website payment is still active');
    const [rows]=await connection.execute('SELECT * FROM app_payment_transactions WHERE id=? FOR UPDATE',[paymentId]);
    const current=rows[0];
    if(!current || Number(current.reservation_id)!==Number(reservationId) || current.provider!==env.PAYMENT_PROVIDER)
      throw new AppError(409,'PAYMENT_PROVIDER_MISMATCH','Payment requires operations review');
    if(!['DEFERRED','CREATED','FAILED','REQUIRES_ACTION'].includes(current.status))
      throw new AppError(409,'PAYMENT_NOT_RETRYABLE','Reload the booking for its current payment status');
    const position=await assertNativePaymentBalance(connection,current,{allowMismatch:true});
    const stored=parsePaymentPayload(current.provider_payload);
    if(stored.reconciliationRequired)throw new AppError(409,'PAYMENT_RECONCILIATION_REQUIRED','Review this settlement');
    if(current.provider_reference){
      if(current.provider==='mock' && position.matches)return {...current,reuse:{
        providerReference:current.provider_reference,status:'REQUIRES_ACTION',
        clientSecret:`mock_secret_${current.id}`,publishableKey:null,raw:{reservationId}}};
      // No new Datatrans init while the previous transaction is payable or unknown.
      const old=await retrievePaymentIntent(current.provider_reference);
      const started=new Date(stored.initializedAt??stored.providerAttemptStartedAt).getTime();
      const expired=old.status==='REQUIRES_ACTION' && Number.isFinite(started) &&
        Date.now()-started>35*60_000;
      if(old.status==='REQUIRES_ACTION' && position.matches){
        if(Number.isFinite(started) && Date.now()-started<29*60_000){
          if(!/^\d+$/.test(String(current.provider_reference)))
            throw new AppError(409,'PAYMENT_ATTEMPT_ACTIVE','The current SDK transaction may still be active; use its existing transactionId or wait for Datatrans to report a final status');
          return {...current,reuse:old};
        }
        if(!expired)throw new AppError(409,'PAYMENT_RECONCILIATION_REQUIRED','Payment URL expiry must be verified before a new attempt');
      }
      if(!expired && !['FAILED','CANCELLED'].includes(old.status))
        throw new AppError(409,'PAYMENT_RECONCILIATION_REQUIRED','The previous Datatrans transaction may settle; review it first');
      if(!(await cancelAbandonedPayment(current.provider,current.provider_reference,stored.initializedAt??stored.providerAttemptStartedAt)))
        throw new AppError(409,'PAYMENT_RECONCILIATION_REQUIRED','Previous payment is not safe to replace');
      const retired=[...(stored.retiredProviderReferences??[]),current.provider_reference];
      current.provider_reference=null;
      current.provider_payload=JSON.stringify({...stored,retiredProviderReferences:retired,providerAttemptKey:randomUUID()});
    } else if(current.status!=='DEFERRED'){
      throw new AppError(409,'PAYMENT_RECONCILIATION_REQUIRED','Provider initialization has an unknown result; reconcile by merchant reference');
    } else current.provider_payload=JSON.stringify({...stored,providerAttemptKey:randomUUID()});
    if(!position.matches){
      if(position.balance<=0)throw new AppError(409,'PAYMENT_RECONCILIATION_REQUIRED','No payable native balance');
      current.amount=position.balance;current.currency=position.currency;
    }
    current.status='CREATED';
    current.provider_payload=updatedProviderPayload(current.provider_payload,{providerAttemptStartedAt:new Date().toISOString()});
    await connection.execute("UPDATE app_payment_transactions SET amount=?,currency=?,status='CREATED',provider_reference=NULL,provider_payload=?,updated_at=NOW() WHERE id=?",
      [current.amount,current.currency,current.provider_payload,current.id]);
    return current;
  });
  if(payment.reuse)return payment.reuse;
  const intent=await createPaymentIntent({paymentId:payment.id,reservationId,amount:payment.amount,
    currency:payment.currency,attemptKey:parsePaymentPayload(payment.provider_payload).providerAttemptKey});
  const valid=(!intent.raw?.amount || Number(intent.raw.amount)===toMinorUnits(payment.amount)) &&
    (!intent.raw?.currency || String(intent.raw.currency).toUpperCase()===payment.currency);
  const saved=await transaction(async connection=>{
    await connection.execute('SELECT id FROM reservations WHERE id=? FOR UPDATE',[reservationId]);
    const [rows]=await connection.execute('SELECT * FROM app_payment_transactions WHERE id=? FOR UPDATE',[payment.id]);
    const current=rows[0];
    // Always retain a successful initialization reference even if native staff
    // changed a fare during the network call. This requires manual review.
    const position=await assertNativePaymentBalance(connection,current,{allowMismatch:true});
    await connection.execute(`UPDATE app_payment_transactions SET provider_reference=?,provider_payload=?,
      status=IF(status='CREATED',?,status),updated_at=NOW() WHERE id=?`,
      [intent.providerReference,updatedProviderPayload(current.provider_payload,{...intent.raw,
        ...(!valid||!position.matches?{reconciliationRequired:true}:{})}),intent.status,payment.id]);
    return position.matches && valid && current.status==='CREATED';
  });
  if(!saved)throw new AppError(409,'PAYMENT_RECONCILIATION_REQUIRED','Native balance changed during setup; operations must review the transaction');
  return intent;
}
