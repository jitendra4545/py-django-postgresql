// Offline verification using real Stripe SDK signing, no gateway or database I/O.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import Stripe from 'stripe';
import request from 'supertest';
Object.assign(process.env,{NODE_ENV:'test',PAYMENT_PROVIDER:'stripe',API_AUDIT_LOG_ENABLED:'false',
  JWT_ACCESS_SECRET:'offline-signature-access-secret-at-least-32',JWT_REFRESH_SECRET:'offline-signature-refresh-secret-at-least-32',
  STRIPE_SECRET_KEY:'sk_test_offline_signature_test_only',STRIPE_PUBLISHABLE_KEY:'pk_test_offline_signature_test_only',
  STRIPE_WEBHOOK_SECRET:'whsec_'+randomUUID()});
const { default:app }=await import('../src/app.js');
const stripe=new Stripe(process.env.STRIPE_SECRET_KEY),payload=JSON.stringify({id:'evt_offline',type:'test.ping',data:{object:{object:'test_payload',title:'Swiss CHF – original bytes'}}},null,2);
const sign=(data,timestamp=Math.floor(Date.now()/1000))=>stripe.webhooks.generateTestHeaderString({payload:data,secret:process.env.STRIPE_WEBHOOK_SECRET,timestamp});
const send=(path,data,header)=>{const req=request(app).post(path).set('Content-Type','application/json');if(header)req.set('Stripe-Signature',header);return req.send(data);};
for(const path of ['/api/v1/payments/webhook','/api/v1/payments/webhook/','/api/v1/payments/webhook?delivery=test']){
  const response=await send(path,payload,sign(payload));assert.equal(response.status,200);assert.equal(response.body.ignored,true);
}
for(const [data,header] of [[payload,undefined],[payload,sign(payload,1)],[payload+' ',sign(payload)],[payload,sign(payload).replace(/v1=./,'v1=f0')]]){
  const response=await send('/api/v1/payments/webhook',data,header);assert.equal(response.status,401);assert.equal(response.body.error.code,'WEBHOOK_SIGNATURE_INVALID');
}
console.log('PASS 7 real Stripe signature checks: exact raw bytes, slash/query paths, missing/expired/altered signatures');
