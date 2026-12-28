import { beforeEach, describe, expect, it, vi } from 'vitest';
import { previousAttemptAction } from '../src/services/payment-retry-policy.js';
import { paymentAction } from '../src/services/booking-payment-policy.js';

const mocked=vi.hoisted(()=>({one:vi.fn(),transaction:vi.fn(),reconcile:vi.fn(),balance:vi.fn(),sync:vi.fn(),retrieve:vi.fn(),create:vi.fn(),cancel:vi.fn()}));
vi.mock('../src/db/pool.js',()=>({one:mocked.one,transaction:mocked.transaction}));
vi.mock('../src/config/env.js',()=>({env:{PAYMENT_PROVIDER:'datatrans',DATATRANS_MERCHANT_ID:'merchant'}}));
vi.mock('../src/services/datatrans-settlement.js',()=>({reconcileDatatransTransaction:mocked.reconcile}));
vi.mock('../src/services/native-financials.js',()=>({assertNativePaymentBalance:mocked.balance}));
vi.mock('../src/services/native-balance-payment.js',()=>({syncNativeBalancePayment:mocked.sync}));
vi.mock('../src/services/payment-provider.js',()=>({retrievePaymentIntent:mocked.retrieve,createPaymentIntent:mocked.create,cancelAbandonedPayment:mocked.cancel,toMinorUnits:n=>Math.round(Number(n)*100)}));
import { reconcileBeforePaymentRetry } from '../src/services/payment-retry-reconciliation.js';
import { initializeNativeBalanceIntent } from '../src/services/native-balance-intent.js';

const reference='9f13e6b0-11a2-43c3-8d49-3b3fe451b070';
const makePayment=(status='REQUIRES_ACTION',extra={})=>({id:151,reservation_id:42,provider:'datatrans',status,
  provider_reference:reference,amount:100,currency:'CHF',provider_payload:JSON.stringify({refno:'DL-151-first',initializedAt:new Date(Date.now()-60_000).toISOString()}),...extra});

describe('Datatrans retry decisions',()=>{
  const now=Date.now(), recent=new Date(now-60_000), old=new Date(now-60*60_000);
  it.each(['FAILED','CANCELLED'])('permits replacement of provider-confirmed %s',status=>{
    expect(previousAttemptAction({status,balanceMatches:false,initializedAt:old,now})).toBe('RETRY_NEW');
  });
  it.each([['PAID','ALREADY_PAID'],['PROCESSING','WAIT_FOR_SETTLEMENT'],[null,'REVIEW_REQUIRED']])('protects status %s', (status,action)=>{
    expect(previousAttemptAction({status,balanceMatches:true,initializedAt:recent,now})).toBe(action);
  });
  it('resumes only a matching, recent initialized attempt',()=>{
    expect(previousAttemptAction({status:'REQUIRES_ACTION',balanceMatches:true,initializedAt:recent,now})).toBe('RESUME_EXISTING');
    expect(previousAttemptAction({status:'REQUIRES_ACTION',balanceMatches:false,initializedAt:recent,now})).toBe('REVIEW_REQUIRED');
    expect(previousAttemptAction({status:'REQUIRES_ACTION',balanceMatches:true,initializedAt:old,now})).toBe('REVIEW_REQUIRED');
  });
  it('does not show stale retry availability for a flagged payment',()=>{
    expect(paymentAction({payment:makePayment('FAILED',{provider_payload:'{"reconciliationRequired":true}'}),lifecycleStatus:'PAYMENT_DUE',legacyStatus:1,quoteIsValid:1}).canRetryPayment).toBe(false);
    expect(paymentAction({payment:makePayment('REQUIRES_ACTION',{provider_payload:'{"unmappedProviderStatus":"unknown"}'}),lifecycleStatus:'PAYMENT_DUE',legacyStatus:1,quoteIsValid:1}).canRetryPayment).toBe(false);
  });
});

describe('payment retry reconciliation before initialization',()=>{
  beforeEach(()=>vi.resetAllMocks());
  it.each([['PAID','paid','ALREADY_PAID'],['PROCESSING','updated','WAIT_FOR_SETTLEMENT']])('returns safe action when previous attempt is %s',async(status,outcome,nextAction)=>{
    mocked.reconcile.mockResolvedValue({outcome,status});
    mocked.one.mockResolvedValue(makePayment(status));
    await expect(reconcileBeforePaymentRetry(makePayment('FAILED'))).rejects.toMatchObject({status:409,details:{paymentId:151,paymentState:status,canRetryPayment:false,nextAction}});
    expect(mocked.create).not.toHaveBeenCalled();
  });
  it.each(['unknown','reconciliation'])('requires review for %s',async outcome=>{
    mocked.reconcile.mockResolvedValue({outcome});
    mocked.one.mockResolvedValue(makePayment());
    await expect(reconcileBeforePaymentRetry(makePayment())).rejects.toMatchObject({code:'PAYMENT_RECONCILIATION_REQUIRED',details:{nextAction:'REVIEW_REQUIRED'}});
  });
  it('allows a confirmed failure to proceed',async()=>{
    mocked.reconcile.mockResolvedValue({outcome:'updated',status:'FAILED'});
    mocked.one.mockResolvedValue(makePayment('FAILED'));
    expect(await reconcileBeforePaymentRetry(makePayment())).toMatchObject({status:'FAILED'});
  });
  it('blocks a changed reference from a concurrent retry',async()=>{
    mocked.reconcile.mockResolvedValue({outcome:'ignored'});
    mocked.one.mockResolvedValue(makePayment('CREATED',{provider_reference:null}));
    await expect(reconcileBeforePaymentRetry(makePayment())).rejects.toMatchObject({details:{nextAction:'REVIEW_REQUIRED'}});
  });
  it('does not check the provider for an untouched deferred payment',async()=>{
    expect(await reconcileBeforePaymentRetry(makePayment('DEFERRED',{provider_reference:null}))).toMatchObject({status:'DEFERRED'});
    expect(mocked.reconcile).not.toHaveBeenCalled();
  });
});

describe('locked native balance payment intent',()=>{
  let payment, execute;
  beforeEach(()=>{
    vi.resetAllMocks();payment=makePayment();
    mocked.balance.mockResolvedValue({matches:true,total:100,paid:0,balance:100,currency:'CHF'});
    mocked.sync.mockResolvedValue({blocked:false});
    execute=vi.fn(async(sql,params)=>{
      if(sql.includes('FROM activity_logs'))return [[]];
      if(sql.includes('SELECT * FROM app_payment_transactions'))return [[payment]];
      if(sql.includes("SET amount=?,currency=?,status='CREATED'")){
        payment={...payment,amount:params[0],currency:params[1],status:'CREATED',provider_reference:null,provider_payload:params[2]};
      }
      return [{affectedRows:1}];
    });
    mocked.transaction.mockImplementation(fn=>fn({execute}));
    mocked.retrieve.mockResolvedValue({providerReference:reference,transactionId:reference,status:'REQUIRES_ACTION',providerStatus:'initialized',
      paymentUrl:'https://example.test/pay',raw:{merchantId:'merchant',refno:'DL-151-first',currency:'CHF',amount:10000,privateCardData:'hidden'}});
  });
  it('reuses the original SDK transaction without creating a second intent or exposing gateway metadata',async()=>{
    const result=await initializeNativeBalanceIntent(151,42,1);
    expect(result).toMatchObject({providerReference:reference,transactionId:reference,status:'REQUIRES_ACTION'});
    expect(result.raw.privateCardData).toBeUndefined();
    expect(mocked.create).not.toHaveBeenCalled();
  });
  it('never replaces an initialized payment merely because its URL is old',async()=>{
    payment.provider_payload=JSON.stringify({refno:'DL-151-first',initializedAt:'2020-01-01T00:00:00Z'});
    await expect(initializeNativeBalanceIntent(151,42,1)).rejects.toMatchObject({code:'PAYMENT_RECONCILIATION_REQUIRED'});
    expect(mocked.cancel).not.toHaveBeenCalled();
    expect(mocked.create).not.toHaveBeenCalled();
  });
  it('never resumes a changed native fare',async()=>{
    mocked.balance.mockResolvedValue({matches:false,balance:125,currency:'CHF'});
    await expect(initializeNativeBalanceIntent(151,42,1)).rejects.toMatchObject({code:'PAYMENT_RECONCILIATION_REQUIRED'});
    expect(mocked.create).not.toHaveBeenCalled();
  });
  it('replaces an explicitly unsuccessful reference and records a new merchant reference and attempt clock',async()=>{
    const intent={providerReference:'new-uuid',transactionId:'new-uuid',status:'REQUIRES_ACTION',raw:{amount:10000,currency:'CHF'}};
    mocked.retrieve.mockResolvedValue({status:'FAILED',raw:{merchantId:'merchant',refno:'DL-151-first',currency:'CHF'}});
    mocked.cancel.mockResolvedValue(true);
    mocked.create.mockResolvedValue(intent);
    expect(await initializeNativeBalanceIntent(151,42,1)).toEqual(intent);
    const payload=JSON.parse(payment.provider_payload);
    expect(payload.retiredProviderReferences).toEqual([reference]);
    expect(payload.refno).not.toBe('DL-151-first');
    expect(payload.initializedAt).toBeUndefined();
    expect(mocked.create).toHaveBeenCalledTimes(1);
  });
  it('blocks a second initialization while merchant reference is unresolved',async()=>{
    payment=makePayment('CREATED',{provider_reference:null});
    await expect(initializeNativeBalanceIntent(151,42,1)).rejects.toMatchObject({code:'PAYMENT_RECONCILIATION_REQUIRED'});
    expect(mocked.create).not.toHaveBeenCalled();
  });
});
