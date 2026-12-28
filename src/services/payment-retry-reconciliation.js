import { one } from '../db/pool.js';
import { AppError, notFound } from '../common/errors.js';
import { reconcileDatatransTransaction } from './datatrans-settlement.js';
import { parsePaymentPayload } from './booking-payment-policy.js';
import { retryDetails } from './payment-retry-policy.js';

const reconcilable = ['CREATED','FAILED','REQUIRES_ACTION','PROCESSING','CANCELLED'];

export function assertRetryState(payment) {
  const payload = parsePaymentPayload(payment.provider_payload);
  if(payment.status==='PAID')
    throw new AppError(409,'PAYMENT_NOT_RETRYABLE','Payment has already been recorded. Refresh the booking.',retryDetails(payment,'ALREADY_PAID'));
  if(payload.reconciliationRequired || payload.unmappedProviderStatus)
    throw new AppError(409,'PAYMENT_RECONCILIATION_REQUIRED','The previous payment requires reconciliation',retryDetails(payment,'REVIEW_REQUIRED'));
  if(payment.status==='PROCESSING')
    throw new AppError(409,'PAYMENT_RECONCILIATION_REQUIRED','The previous payment is being verified. Check its status before retrying.',retryDetails(payment,'WAIT_FOR_SETTLEMENT'));
  if(!['CREATED','FAILED','REQUIRES_ACTION','DEFERRED','CANCELLED'].includes(payment.status) ||
     (payment.status==='CANCELLED' && payment.provider!=='datatrans'))
    throw new AppError(409,'PAYMENT_NOT_RETRYABLE',`Payment in ${payment.status} state cannot be retried`,retryDetails(payment,'REVIEW_REQUIRED'));
}

// Use the existing signed-webhook/polling reconciliation path before starting a
// new attempt. It owns receipt insertion and verifies merchant, currency,
// reference, native outstanding balance and settlement amount.
export async function reconcileBeforePaymentRetry(payment) {
  if(payment.provider==='datatrans' && payment.provider_reference && !payment.refund_reference &&
      reconcilable.includes(payment.status)){
    let result;
    try {
      result=await reconcileDatatransTransaction(payment.provider_reference);
    }catch(error){
      if(error?.status===409)
        throw new AppError(409,'PAYMENT_RECONCILIATION_REQUIRED','The previous Datatrans transaction could not be matched safely',retryDetails(payment,'REVIEW_REQUIRED'));
      throw error;
    }
    const latest=await one('SELECT * FROM app_payment_transactions WHERE id=?',[payment.id]);
    if(!latest)throw notFound('Payment not found');
    if(result.outcome==='ignored' || String(latest.provider_reference)!==String(payment.provider_reference))
      throw new AppError(409,'PAYMENT_RECONCILIATION_REQUIRED','Payment changed during reconciliation. Refresh the booking.',retryDetails(latest,'REVIEW_REQUIRED'));
    if(['unknown','reconciliation'].includes(result.outcome))
      throw new AppError(409,'PAYMENT_RECONCILIATION_REQUIRED','The previous Datatrans transaction requires review',retryDetails(latest,'REVIEW_REQUIRED'));
    payment=latest;
  }
  assertRetryState(payment);
  return payment;
}
