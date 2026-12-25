import { query } from '../db/pool.js';
import { ROLES } from '../config/constants.js';
import { env } from '../config/env.js';
import { AppError } from '../common/errors.js';
import { retrievePaymentIntent, toMinorUnits, isDatatransReference } from './payment-provider.js';
import { parsePaymentPayload } from './booking-payment-policy.js';
import { getDetailedBookingHeader } from './agent-booking-view.js';
const brands={VIS:'Visa',ECA:'Mastercard',AMX:'American Express',DIN:'Diners Club',DIS:'Discover',JCB:'JCB',CUP:'UnionPay',ELO:'Elo'};
// Only the last four digits of an already masked number are allowed out.
// Never return an alias, PAN, expiry date, raw attempt, or receipt URL.
export function maskedCard(method,card){
  const brand=brands[method]??null;
  const value=typeof card?.masked==='string'?card.masked.replace(/[ -]/g,''):'';
  const last4=/^[0-9]{0,8}[xX*\u2022]{4,15}[0-9]{4}$/.test(value)?value.slice(-4):null;
  return brand||last4?{brand,last4}:null;
}
export async function agentPaymentMethod(auth,id){
  const booking=await getDetailedBookingHeader(auth,id);
  const client=auth.role===ROLES.CLIENT;
  const rows=await query(`SELECT id,provider_reference,provider_payload,amount,currency,status FROM app_payment_transactions WHERE reservation_id=? AND provider='datatrans' AND status='PAID' AND provider_reference IS NOT NULL ${client?'AND user_id=?':''} ORDER BY id DESC LIMIT 1`,client?[id,auth.userId]:[id]);
  const p=rows[0];
  if(!p||!isDatatransReference(p.provider_reference))return {provider:null,card:null,available:false};
  if(env.PAYMENT_PROVIDER!=='datatrans'||!env.DATATRANS_MERCHANT_ID||!env.DATATRANS_API_PASSWORD)return {provider:'datatrans',card:null,available:false};
  const stored=parsePaymentPayload(p.provider_payload);
  const result=await retrievePaymentIntent(p.provider_reference),raw=result.raw;
  if(String(raw.merchantId)!==String(env.DATATRANS_MERCHANT_ID)||raw.refno!==(stored.refno??`DL-${p.id}-first`)||String(raw.currency).toUpperCase()!==String(p.currency).toUpperCase()||String(booking.currency).toUpperCase()!==String(p.currency).toUpperCase()||!['settled','transmitted'].includes(String(raw.status).toLowerCase())||Number(raw.settledAmount??raw.detail?.settle?.amount??raw.detail?.authorize?.amount)!==toMinorUnits(p.amount))throw new AppError(409,'PAYMENT_METADATA_UNVERIFIED','Payment card metadata could not be matched to this reservation');
  const successful=Array.isArray(raw.attempts)?raw.attempts.filter(a=>a.type==='payment'&&['settled','transmitted'].includes(String(a.status).toLowerCase())):[];
  if(successful.length>1)return {provider:'datatrans',card:null,available:false};
  const a=successful[0];
  let card=maskedCard(a?.paymentMethod??raw.paymentMethod,a?.card??raw.card);
  if(a&&card?.last4==null&&/^[A-Za-z0-9-]{1,80}$/.test(String(a.attemptId??''))){
    try{const base=env.DATATRANS_ENVIRONMENT==='sandbox'?'https://api.sandbox.datatrans.com':'https://api.datatrans.com';const response=await fetch(`${base}/v2/transactions/${encodeURIComponent(p.provider_reference)}/attempts/${encodeURIComponent(a.attemptId)}`,{headers:{Authorization:`Basic ${Buffer.from(`${env.DATATRANS_MERCHANT_ID}:${env.DATATRANS_API_PASSWORD}`).toString('base64')}`},signal:AbortSignal.timeout(8000)});if(response.ok){const d=await response.json();if(!d.attemptId||String(d.attemptId)===String(a.attemptId))card=maskedCard(a.paymentMethod??d.paymentMethod,d.card??d.detail?.card)??card;}}catch{/* Brand-only metadata is still valid. */}
  }
  return {provider:'datatrans',card,available:card!==null};
}
