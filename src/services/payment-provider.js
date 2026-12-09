import { createHmac, timingSafeEqual } from 'node:crypto';
import { env } from '../config/env.js';
import { AppError } from '../common/errors.js';
import { toMinorUnits } from './payment-core.js';

export { toMinorUnits } from './payment-core.js';
const sandbox = env.DATATRANS_ENVIRONMENT === 'sandbox';
const api = sandbox ? 'https://api.sandbox.datatrans.com' : 'https://api.datatrans.com';
const pay = sandbox ? 'https://pay.sandbox.datatrans.com' : 'https://pay.datatrans.com';
const refno = (paymentId, attemptKey) => `DL-${paymentId}-${String(attemptKey ?? 'first').slice(0, 20)}`;
export const isDatatransReference = reference => /^(?:\d+|[A-Za-z0-9-]{20,80})$/.test(String(reference ?? ''));

const DATATRANS_STATUS_MAP = Object.freeze({
  initialized:'REQUIRES_ACTION', authenticated:'PROCESSING', authorized:'PROCESSING',
  settled:'PAID', transmitted:'PAID', failed:'FAILED', canceled:'CANCELLED',
  cancelled:'CANCELLED', expired:'FAILED', credited:'REFUNDED',
});
export const datatransStatus = status => {
  // An unknown provider value is not evidence that card entry has started.
  const key=String(status??'').trim().toLowerCase();
  return Object.hasOwn(DATATRANS_STATUS_MAP,key)?DATATRANS_STATUS_MAP[key]:null;
};

export class PaymentGatewayError extends AppError {
  constructor(code, httpStatus) { super([409,503].includes(httpStatus)?httpStatus:502,code,'Payment provider request could not be verified'); this.httpStatus=httpStatus; }
}

const call = async (method, path, body) => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch(`${api}${path}`, {
      method,
      headers: {
        Authorization: `Basic ${Buffer.from(`${env.DATATRANS_MERCHANT_ID}:${env.DATATRANS_API_PASSWORD}`).toString('base64')}`,
        'Content-Type': 'application/json',
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: controller.signal,
    });
    const data = response.status === 204 ? {} : await response.json().catch(() => ({}));
    if (!response.ok) throw new PaymentGatewayError(`DATATRANS_HTTP_${response.status}`,response.status);
    return data;
  } catch (error) {
    if (error instanceof PaymentGatewayError) throw error;
    throw new PaymentGatewayError('DATATRANS_UNREACHABLE',503);
  } finally { clearTimeout(timeout); }
};

export const createPaymentIntent = async ({paymentId,amount,currency,reservationId,attemptKey}) => {
  if (env.PAYMENT_PROVIDER === 'mock') return {
    providerReference:`mock_${paymentId}_${attemptKey ?? 'initial'}`, status:'REQUIRES_ACTION',
    clientSecret:`mock_secret_${paymentId}`, publishableKey:null, raw:{reservationId},
  };
  const reference = refno(paymentId,attemptKey);
  const data = await call('POST','/v2/transactions',{
    amount:toMinorUnits(amount),currency:String(currency).toUpperCase(),refno:reference,
    paymentMethods:['VIS','ECA'],option:{autoSettle:true},
    redirect:{successUrl:env.DATATRANS_RETURN_URL,cancelUrl:env.DATATRANS_RETURN_URL,
      errorUrl:env.DATATRANS_RETURN_URL},
  });
  // SDK 4 needs the UUID-based v2 transaction ID, not a v1 numeric ID.
  if (!/^[A-Za-z0-9-]{20,80}$/.test(String(data.transactionId ?? '')) || /^\d+$/.test(String(data.transactionId)))
    throw new PaymentGatewayError('DATATRANS_INVALID_RESPONSE',502);
  const transactionId=String(data.transactionId);
  return {providerReference:transactionId,transactionId,paymentUrl:`${pay}/v1/start/${transactionId}`,
    status:'REQUIRES_ACTION',raw:{transactionId,refno:reference,amount:toMinorUnits(amount),currency:String(currency).toUpperCase(),
      reservationId,initializedAt:new Date().toISOString()}};
};

export const retrievePaymentIntent = async transactionId => {
  // Datatrans v2 also accepts historic v1 numeric references and returns the
  // v2 status shape, so all status polling now uses one endpoint.
  const raw=await call('GET',`/v2/transactions/${encodeURIComponent(transactionId)}`);
  if (String(raw.transactionId)!==String(transactionId)) throw new PaymentGatewayError('DATATRANS_INVALID_RESPONSE',502);
  return {providerReference:String(transactionId),transactionId:String(transactionId),
    status:datatransStatus(raw.status),providerStatus:raw.status,
    paymentUrl:String(raw.status).toLowerCase()==='initialized'?`${pay}/v1/start/${transactionId}`:null,raw};
};

export const createRefund = async ({paymentIntentId,paymentId,amount,currency}) => {
  if (env.PAYMENT_PROVIDER === 'mock') return {id:`mock_refund_${paymentId}_${Date.now()}`,status:'succeeded'};
  if (!paymentIntentId || !currency || !Number.isFinite(Number(amount)))
    throw new PaymentGatewayError('REFUND_PAYMENT_INCOMPLETE',409);
  const data=await call('POST',`/v2/transactions/${encodeURIComponent(paymentIntentId)}/credit`,{
    amount:toMinorUnits(amount),currency,refno:`DL-R-${paymentId}`,
  });
  if(!data.attemptId)throw new PaymentGatewayError('DATATRANS_INVALID_RESPONSE',502);
  return {id:String(paymentIntentId),attemptId:String(data.attemptId),amount:toMinorUnits(amount),status:'pending'};
};

// Do not release inventory without a definite unsuccessful provider status.
export const cancelAbandonedPayment = async (provider,providerReference,initializedAt) => {
  if (provider==='mock') return true;
  if (provider!=='datatrans'||!providerReference) return false;
  const transaction=await retrievePaymentIntent(providerReference);
  if(['FAILED','CANCELLED'].includes(transaction.status))return true;
  const age=Date.now()-new Date(initializedAt).getTime();
  return transaction.status==='REQUIRES_ACTION' && Number.isFinite(age) && age>35*60_000;
};

export const constructWebhookEvent = (payload,signature) => {
  if (env.PAYMENT_PROVIDER==='mock') return JSON.parse(payload.toString('utf8'));
  const match=/^t=(\d{13}),s0=([a-fA-F0-9]{64})$/.exec(String(signature??''));
  if (!match || !/^(?:[a-fA-F0-9]{2})+$/.test(env.DATATRANS_SIGN_KEY))
    throw new PaymentGatewayError('WEBHOOK_SIGNATURE_INVALID',401);
  const timestamp=Number(match[1]);
  if (Math.abs(Date.now()-timestamp)>300000) throw new PaymentGatewayError('WEBHOOK_SIGNATURE_EXPIRED',401);
  const expected=createHmac('sha256',Buffer.from(env.DATATRANS_SIGN_KEY,'hex'))
    .update(match[1]).update(payload).digest();
  const actual=Buffer.from(match[2],'hex');
  if (!timingSafeEqual(expected,actual)) throw new PaymentGatewayError('WEBHOOK_SIGNATURE_INVALID',401);
  return JSON.parse(payload.toString('utf8'));
};
