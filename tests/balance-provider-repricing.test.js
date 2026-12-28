import {beforeEach,describe,it,expect,vi} from 'vitest';
vi.mock('../src/config/env.js',()=>({env:{PAYMENT_PROVIDER:'datatrans',DATATRANS_ENVIRONMENT:'sandbox',
  DATATRANS_MERCHANT_ID:'12345',DATATRANS_API_PASSWORD:'test',DATATRANS_SIGN_KEY:'aa'.repeat(32),
  DATATRANS_RETURN_URL:'https://example.test/payment-return'}}));
import {cancelAbandonedPayment,createPaymentIntent,createRefund,retrievePaymentIntent} from '../src/services/payment-provider.js';
import {updatedProviderPayload} from '../src/services/booking-payment-policy.js';
const reply=(body,status=200)=>({ok:status<400,status,json:async()=>body});
describe('Datatrans attempt safety',()=>{
 beforeEach(()=>{vi.restoreAllMocks();});
 it.each(['initialized','authorized','settled','transmitted'])('does not release a %s transaction',async status=>{
   vi.stubGlobal('fetch',vi.fn().mockResolvedValue(reply({transactionId:'123',status})));
   expect(await cancelAbandonedPayment('datatrans','123')).toBe(false);
 });
 it('does not treat an old initialized URL as a terminal payment failure',async()=>{
   vi.stubGlobal('fetch',vi.fn().mockResolvedValue(reply({transactionId:'123',status:'initialized'})));
   expect(await cancelAbandonedPayment('datatrans','123','2020-01-01T00:00:00Z')).toBe(false);
 });
 it.each(['failed','canceled'])('releases only definite %s transactions',async status=>{
   vi.stubGlobal('fetch',vi.fn().mockResolvedValue(reply({transactionId:'123',status})));
   expect(await cancelAbandonedPayment('datatrans','123')).toBe(true);
 });
 it('uses a distinct reference for a new attempt and auto-settles',async()=>{
   const fetcher=vi.fn().mockResolvedValue(reply({transactionId:'9f13e6b0-11a2-43c3-8d49-3b3fe451b070'},201));
   vi.stubGlobal('fetch',fetcher);
   const result=await createPaymentIntent({paymentId:7,reservationId:9,amount:150,currency:'CHF',attemptKey:'revision-2'});
   expect(result.paymentUrl).toBe('https://pay.sandbox.datatrans.com/v1/start/9f13e6b0-11a2-43c3-8d49-3b3fe451b070');
   expect(result.transactionId).toBe(result.providerReference);
   expect(fetcher.mock.calls[0][0]).toBe('https://api.sandbox.datatrans.com/v2/transactions');
   expect(JSON.parse(fetcher.mock.calls[0][1].body)).toMatchObject({amount:15000,currency:'CHF',refno:'DL-7-revision-2',paymentMethods:['VIS','ECA'],option:{autoSettle:true}});
   expect(JSON.parse(updatedProviderPayload(JSON.stringify({providerAttemptKey:'revision-2',retiredProviderReferences:['old']}),result.raw)))
     .toMatchObject({providerAttemptKey:'revision-2',retiredProviderReferences:['old']});
 });
 it('uses v2 status and credit attempts for SDK transactions, retaining v1 status support',async()=>{
   const reference='9f13e6b0-11a2-43c3-8d49-3b3fe451b070';
   const fetcher=vi.fn().mockResolvedValueOnce(reply({transactionId:reference,status:'settled',settledAmount:1000}))
     .mockResolvedValueOnce(reply({attemptId:'123456'},201)).mockResolvedValueOnce(reply({transactionId:'123',status:'settled'}));
   vi.stubGlobal('fetch',fetcher);
   expect((await retrievePaymentIntent(reference)).status).toBe('PAID');
   expect((await createRefund({paymentIntentId:reference,paymentId:7,amount:5,currency:'CHF'}))).toMatchObject({id:reference,attemptId:'123456',amount:500});
   await retrievePaymentIntent('123');
   expect(fetcher.mock.calls.map(([url])=>url)).toEqual([
     `https://api.sandbox.datatrans.com/v2/transactions/${reference}`,
     `https://api.sandbox.datatrans.com/v2/transactions/${reference}/credit`,
     'https://api.sandbox.datatrans.com/v2/transactions/123',
   ]);
 });
});
