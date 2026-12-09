import {beforeEach,describe,it,expect,vi} from 'vitest';
const gateway=vi.hoisted(()=>({retrieve:vi.fn(),one:vi.fn(),transaction:vi.fn(),balance:vi.fn(),event:vi.fn(),mark:vi.fn()}));
vi.mock('../src/db/pool.js',()=>({one:gateway.one,transaction:gateway.transaction}));
vi.mock('../src/config/env.js',()=>({env:{DATATRANS_MERCHANT_ID:'12345',LEGACY_PAID_PAYMENT_STATUS:20}}));
vi.mock('../src/services/payment-provider.js',()=>({
 retrievePaymentIntent:gateway.retrieve,toMinorUnits:n=>Math.round(Number(n)*100),
 PaymentGatewayError:class extends Error{constructor(code){super(code);this.code=code;}},
}));
vi.mock('../src/services/native-financials.js',()=>({assertNativePaymentBalance:gateway.balance,markNativeFinancialChange:gateway.mark}));
vi.mock('../src/services/mobile-status-events.js',()=>({recordBookingStatusEvent:gateway.event}));
vi.mock('../src/services/legacy-reservation-adapter.js',()=>({nativeLifecycleSql:()=>"r.lifecycle_status"}));
import {reconcileDatatransTransaction} from '../src/services/datatrans-settlement.js';
const makePayment=()=>({id:7,reservation_id:9,user_id:4,provider:'datatrans',provider_reference:'123',
 amount:50,currency:'CHF',status:'REQUIRES_ACTION',provider_payload:JSON.stringify({refno:'DL-7-attempt',reservationId:9})});
const raw=(status='settled')=>({transactionId:'123',merchantId:'12345',refno:'DL-7-attempt',currency:'CHF',
 status,detail:{authorize:{amount:5000}}});
describe('Datatrans native settlement',()=>{
 let payment,sql;
 beforeEach(()=>{
  vi.clearAllMocks();payment=makePayment();sql=[];
  gateway.one.mockImplementation(async()=>payment);
  gateway.retrieve.mockImplementation(async()=>({raw:raw(),status:'PAID'}));
  gateway.balance.mockResolvedValue({matches:true,total:50,balance:50,currency:'CHF'});
  gateway.transaction.mockImplementation(async fn=>fn({execute:async(statement,params)=>{
   sql.push(statement);
   if(statement.includes('SELECT * FROM app_payment_transactions'))return [[payment]];
   if(statement.includes('SELECT r.status'))return [[{status:0,lifecycle_status:'PAYMENT_PENDING'}]];
   if(statement.includes('UPDATE app_payment_transactions SET status='))payment.status=params[0];
   return [[{id:9}]];
  }}));
 });
 it('records a verified settlement exactly once',async()=>{
  expect((await reconcileDatatransTransaction('123')).outcome).toBe('paid');
  expect(payment.status).toBe('PAID');
  expect(sql.filter(s=>s.includes('INSERT INTO reservation_payments'))).toHaveLength(1);
  expect((await reconcileDatatransTransaction('123')).outcome).toBe('duplicate');
  expect(sql.filter(s=>s.includes('INSERT INTO reservation_payments'))).toHaveLength(1);
 });
 it('does not mark an authorization as paid',async()=>{
  gateway.retrieve.mockResolvedValue({raw:raw('authorized'),status:'PROCESSING'});
  expect((await reconcileDatatransTransaction('123')).outcome).toBe('updated');
  expect(sql.some(s=>s.includes('INSERT INTO reservation_payments'))).toBe(false);
 });
 it('keeps the SDK launch state when Datatrans returns an unknown status',async()=>{
  gateway.retrieve.mockResolvedValue({raw:raw('new-provider-enum'),status:null});
  expect((await reconcileDatatransTransaction('123')).outcome).toBe('unknown');
  expect(payment.status).toBe('REQUIRES_ACTION');
  expect(sql.some(s=>s.includes('INSERT INTO reservation_payments'))).toBe(false);
 });
 it('repairs a stale PROCESSING status when Datatrans still reports initialized',async()=>{
  payment.status='PROCESSING';
  gateway.retrieve.mockResolvedValue({raw:raw('initialized'),status:'REQUIRES_ACTION'});
  expect((await reconcileDatatransTransaction('123')).outcome).toBe('pending');
  expect(payment.status).toBe('REQUIRES_ACTION');
 });
 it('preserves reconciliation review on a settled transaction',async()=>{
  payment.status='PROCESSING';
  payment.provider_payload=JSON.stringify({refno:'DL-7-attempt',reservationId:9,reconciliationRequired:true});
  gateway.retrieve.mockResolvedValue({raw:raw('initialized'),status:'REQUIRES_ACTION'});
  expect((await reconcileDatatransTransaction('123')).outcome).toBe('reconciliation');
  expect(payment.status).toBe('PROCESSING');
 });
 it('verifies v2 settledAmount and settles once with a UUID reference',async()=>{
  payment.provider_reference='9f13e6b0-11a2-43c3-8d49-3b3fe451b070';
  gateway.retrieve.mockResolvedValue({raw:{transactionId:payment.provider_reference,merchantId:'12345',
    refno:'DL-7-attempt',currency:'CHF',status:'settled',settledAmount:5000},status:'PAID'});
  expect((await reconcileDatatransTransaction(payment.provider_reference)).outcome).toBe('paid');
  expect(sql.filter(s=>s.includes('INSERT INTO reservation_payments'))).toHaveLength(1);
 });
 it('requires the matching settled v2 credit attempt before marking a refund',async()=>{
  payment.provider_reference='9f13e6b0-11a2-43c3-8d49-3b3fe451b070';
  payment.refund_reference=payment.provider_reference;payment.status='REFUND_PENDING';
  payment.provider_payload=JSON.stringify({refno:'DL-7-attempt',reservationId:9,refundAttemptId:'9876',refundRequestedAmount:2500});
  const status={transactionId:payment.provider_reference,merchantId:'12345',refno:'DL-7-attempt',
    currency:'CHF',status:'settled',settledAmount:5000,refundedAmount:0,attempts:[]};
  gateway.retrieve.mockImplementation(async()=>({raw:status,status:'PAID'}));
  expect((await reconcileDatatransTransaction(payment.provider_reference)).outcome).toBe('pending');
  status.refundedAmount=2500;status.attempts=[{attemptId:'9876',type:'credit',status:'settled',settledAmount:2500}];
  expect((await reconcileDatatransTransaction(payment.provider_reference)).outcome).toBe('refunded');
  expect(payment.status).toBe('PARTIALLY_REFUNDED');
 });
 it('rejects a mismatched merchant, booking, amount, or currency before native writes',async()=>{
  for(const change of [{merchantId:'other'},{refno:'other'},{currency:'EUR'},{detail:{authorize:{amount:4999}}}]){
   gateway.retrieve.mockResolvedValueOnce({raw:{...raw(),...change},status:'PAID'});
   await expect(reconcileDatatransTransaction('123')).rejects.toThrow();
  }
  expect(gateway.transaction).not.toHaveBeenCalled();
 });
});
