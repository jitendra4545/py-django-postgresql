import express from 'express';
import request from 'supertest';
import { createHash } from 'node:crypto';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { errorHandler } from '../src/middleware/error-handler.js';
import { AppError } from '../src/common/errors.js';
import { checkoutPaymentResponse } from '../src/services/checkout-payment-response.js';

const mock=vi.hoisted(()=>({auth:{role:5,userId:9,customerId:10},one:vi.fn(),query:vi.fn(),transaction:vi.fn(),draft:vi.fn(),create:vi.fn(),balance:vi.fn(),event:vi.fn(),
  env:{PAYMENT_PROVIDER:'datatrans',DATATRANS_ENVIRONMENT:'sandbox',DATATRANS_MERCHANT_ID:'test-merchant',DATATRANS_API_PASSWORD:'test-password',DATATRANS_RETURN_URL:'https://example.test/return'}}));
vi.mock('../src/db/pool.js',()=>({one:mock.one,query:mock.query,transaction:mock.transaction,pool:{}}));
vi.mock('../src/config/env.js',()=>({env:mock.env}));
vi.mock('../src/common/auth.js',()=>({requireAuth:(req,_res,next)=>{req.auth=mock.auth;next();}, requireRoles:()=> (_req,_res,next)=>next()}));
vi.mock('../src/services/access.js',()=>({getDraftForAccess:mock.draft,assertCustomerAccess:vi.fn(),getReservationForAccess:vi.fn()}));
vi.mock('../src/services/booking-service.js',()=>({createLegacyReservation:mock.create,buildDraftQuote:vi.fn(),draftFingerprint:()=> 'fingerprint'}));
vi.mock('../src/services/native-financials.js',()=>({assertNativePaymentBalance:mock.balance}));
vi.mock('../src/services/mobile-status-events.js',()=>({recordBookingStatusEvent:mock.event}));
vi.mock('../src/services/client-native-store.js',()=>({insertNativeInquiry:vi.fn()}));
vi.mock('../src/services/native-balance-payment.js',()=>({refreshNativeBalancePayment:vi.fn()}));
vi.mock('../src/services/client-booking-details.js',()=>({loadCustomerBookingDetails:vi.fn()}));
vi.mock('../src/services/booking-view.js',()=>({loadBookingView:vi.fn()}));
vi.mock('../src/services/tracking.js',()=>({loadTrackingView:vi.fn()}));
vi.mock('../src/services/invoice-provider.js',()=>({listReservationInvoices:vi.fn()}));

import bookings from '../src/modules/bookings.js';
const app=express();
app.use(express.json());
app.use('/api/v1/bookings',bookings);
app.use(errorHandler);

const transactionId='9f13e6b0-11a2-43c3-8d49-3b3fe451b070';
const body={paymentOption:'PAY_NOW'};
const hash=createHash('sha256').update(JSON.stringify(body)).digest('hex');
const checkout=()=>request(app).post('/api/v1/bookings/drafts/5/checkout').set('Idempotency-Key','checkout-5').send(body);
const quote={currency:'CHF',total:735,__native:{taxPolicy:'OVERALL_EXCLUDING_INSURANCE_V1'}};
let execute,fetcher;

beforeEach(()=>{
  vi.resetAllMocks();
  mock.auth={role:5,userId:9,customerId:10};
  mock.env.PAYMENT_PROVIDER='datatrans';
  mock.one.mockResolvedValue(null);
  mock.query.mockResolvedValue({affectedRows:1});
  mock.draft.mockResolvedValue({id:5,status:'QUOTED',revision:2,quote_snapshot_id:8});
  mock.create.mockResolvedValue({reservationId:201,reservationNo:'DL-201'});
  mock.balance.mockResolvedValue({matches:true,balance:735,currency:'CHF'});
  execute=vi.fn(async sql=>{
    if(sql.includes('FROM app_quote_snapshots'))return [[{id:8,draft_revision:2,request_hash:'fingerprint',quote_data:quote}]];
    if(sql.includes('INSERT INTO app_payment_transactions'))return [{insertId:151}];
    return [{affectedRows:1}];
  });
  mock.transaction.mockImplementation(fn=>fn({execute}));
  fetcher=vi.fn().mockResolvedValue({ok:true,status:201,json:async()=>({transactionId})});
  vi.stubGlobal('fetch',fetcher);
});
afterEach(()=>vi.unstubAllGlobals());

describe('first-time checkout payment contract',()=>{
  it('returns the verified start action and flat aliases alongside the legacy nested payment after native balance checks',async()=>{
    const res=await checkout();
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({bookingId:201,reservationNo:'DL-201',paymentOption:'PAY_NOW',status:'PAYMENT_PENDING',
      paymentId:151,paymentState:'REQUIRES_ACTION',nextAction:'START_PAYMENT',canRetryPayment:true,
      transactionId,providerReference:transactionId,payment:{id:151,transactionId,status:'REQUIRES_ACTION',
        paymentState:'REQUIRES_ACTION',nextAction:'START_PAYMENT',canRetryPayment:true,raw:{amount:73500,currency:'CHF'}}});
    expect(res.body.paymentUrl).toBe(res.body.payment.paymentUrl);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(mock.balance).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetcher.mock.calls[0][1].body)).toMatchObject({amount:73500,currency:'CHF',option:{autoSettle:true}});
    expect(mock.query.mock.calls.some(([sql,params])=>sql.includes('UPDATE app_idempotency_keys')&&params[0]===201&&JSON.parse(params[1]).nextAction==='START_PAYMENT')).toBe(true);
  });
  it('does not authorize a gateway timeout or failed initialization',async()=>{
    fetcher.mockRejectedValue(new Error('timeout'));
    const res=await checkout();
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({bookingId:201,paymentState:'FAILED',nextAction:'REVIEW_REQUIRED',canRetryPayment:false,
      payment:{id:151,status:'FAILED',code:'DATATRANS_UNREACHABLE',nextAction:'REVIEW_REQUIRED',canRetryPayment:false}});
    expect(res.body.transactionId).toBeUndefined();
    expect(mock.event).toHaveBeenCalled();
  });
  it('does not authorize invalid Datatrans transaction IDs',async()=>{
    fetcher.mockResolvedValue({ok:true,status:201,json:async()=>({transactionId:'12345'})});
    const res=await checkout();
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({paymentState:'FAILED',nextAction:'REVIEW_REQUIRED',canRetryPayment:false,
      payment:{code:'DATATRANS_INVALID_RESPONSE'}});
  });
  it('does not authorize a native balance mismatch before provider setup',async()=>{
    mock.balance.mockRejectedValueOnce(new AppError(409,'PAYMENT_RECONCILIATION_REQUIRED','Changed balance'));
    const res=await checkout();
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({paymentState:'FAILED',nextAction:'REVIEW_REQUIRED',canRetryPayment:false});
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('retains the transaction for reconciliation but blocks SDK launch when the balance changes after initialization',async()=>{
    mock.balance.mockResolvedValueOnce({matches:true}).mockRejectedValueOnce(new AppError(409,'PAYMENT_RECONCILIATION_REQUIRED','Changed balance'));
    const res=await checkout();
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({paymentState:'PROCESSING',nextAction:'REVIEW_REQUIRED',canRetryPayment:false,
      payment:{transactionId,status:'PROCESSING',nextAction:'REVIEW_REQUIRED',canRetryPayment:false}});
    expect(res.body.transactionId).toBeUndefined();
    expect(mock.event).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({status:'PAYMENT_RECONCILIATION_REQUIRED'}));
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('preserves mock checkout support without inventing a Datatrans ID',async()=>{
    mock.env.PAYMENT_PROVIDER='mock';
    const res=await checkout();
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({nextAction:'START_PAYMENT',canRetryPayment:true,payment:{clientSecret:'mock_secret_151',status:'REQUIRES_ACTION'}});
    expect(res.body.transactionId).toBeUndefined();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('does not change invalid draft and quote handling',async()=>{
    mock.draft.mockResolvedValue({id:5,status:'CHECKED_OUT'});
    const res=await checkout();
    expect(res.status).toBe(409);
    expect(fetcher).not.toHaveBeenCalled();
    expect(mock.create).not.toHaveBeenCalled();
  });
  it('does not launch an incomplete setup response even if its status claims requires action',()=>{
    const result=checkoutPaymentResponse({created:{reservationId:201,paymentId:151},paymentOption:'PAY_NOW',
      payment:{status:'REQUIRES_ACTION',providerReference:transactionId},setupVerified:true,provider:'datatrans'});
    expect(result.nextAction).toBe('REVIEW_REQUIRED');
    expect(result.canRetryPayment).toBe(false);
  });
  it.each([false,true])('replays existing booking without authorizing the cached payment (new format: %s)',async modern=>{
    const old={bookingId:201,reservationNo:'DL-201',paymentOption:'PAY_NOW',status:'PAYMENT_PENDING',canRetryPayment:true,
      payment:{id:151,status:'REQUIRES_ACTION',transactionId,providerReference:transactionId}};
    const cached=modern?{...old,nextAction:'START_PAYMENT',transactionId,providerReference:transactionId,paymentId:151,
      payment:{...old.payment,nextAction:'START_PAYMENT'}}:old;
    mock.one.mockResolvedValue({request_hash:hash,response_status:201,response_body:JSON.stringify(cached)});
    const res=await checkout();
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({bookingId:201,paymentId:151,checkoutReplay:true,nextAction:'REFRESH_BOOKING',canRetryPayment:false,
      payment:{id:151,transactionId,nextAction:'REFRESH_BOOKING',canRetryPayment:false}});
    expect(res.body.transactionId).toBeUndefined();
    expect(fetcher).not.toHaveBeenCalled();
    expect(mock.create).not.toHaveBeenCalled();
    expect(mock.transaction).not.toHaveBeenCalled();
  });
});

describe('mixed service HTTP contract',()=>{
  const details={passenger:{fullName:'Test Guest',phone:'+41000000000'},legs:[
    {serviceCode:'TRANSFER',vehicleClassId:60,startAt:'2027-01-05T10:00:00Z',endAt:'2027-01-05T11:00:00Z',pickup:{address:'Airport',countryId:3},dropoff:{address:'Hotel',countryId:3}},
    {serviceCode:'CHAUFFEUR',vehicleClassId:12,startAt:'2027-01-06T09:00:00Z',requestedHours:5,pickup:{address:'Hotel',countryId:3}},
  ]};
  const save=()=>request(app).put('/api/v1/bookings/drafts/5/details').send(details);
  it('accepts typed journeys using the existing agent draft PUT endpoint and normalizes only chauffeur hours',async()=>{
    mock.auth={role:4,userId:9,agentId:20,agencyId:30};
    mock.draft.mockResolvedValue({id:5,service_code:'TRANSFER',created_by_agent_id:20,status:'DRAFT'});
    const res=await save();
    expect(res.status).toBe(200);
    const payload=JSON.parse(mock.query.mock.calls[0][1][0]);
    expect(payload.legs).toMatchObject([{serviceCode:'TRANSFER',isHourly:false},{serviceCode:'CHAUFFEUR',isHourly:true,endAt:'2027-01-06T14:00:00.000Z'}]);
  });
  it('does not allow clients to create mixed-service drafts',async()=>{
    mock.draft.mockResolvedValue({id:5,service_code:'TRANSFER',status:'DRAFT'});
    const res=await save();
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('MIXED_SERVICE_AGENT_REQUIRED');
    expect(mock.query).not.toHaveBeenCalled();
  });
  it('keeps one combined payment transaction and Datatrans initialization for an agent mixed checkout',async()=>{
    mock.auth={role:4,userId:9,agentId:20,agencyId:30};
    mock.draft.mockResolvedValue({id:5,service_code:'TRANSFER',created_by_agent_id:20,status:'QUOTED',revision:2,quote_snapshot_id:8});
    const mixedQuote={...quote,isMixedService:true,serviceCodes:['TRANSFER','CHAUFFEUR'],legs:[{serviceCode:'TRANSFER',lines:{total:235}},{serviceCode:'CHAUFFEUR',lines:{total:500}}]};
    execute.mockImplementation(async sql=>{
      if(sql.includes('FROM app_quote_snapshots'))return [[{id:8,draft_revision:2,request_hash:'fingerprint',quote_data:mixedQuote}]];
      if(sql.includes('INSERT INTO app_payment_transactions'))return [{insertId:151}];
      return [{affectedRows:1}];
    });
    const res=await checkout();
    expect(res.status).toBe(201);
    expect(mock.create).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({quote:mixedQuote}));
    expect(execute.mock.calls.filter(([sql])=>sql.includes('INSERT INTO app_payment_transactions'))).toHaveLength(1);
    expect(JSON.parse(fetcher.mock.calls[0][1].body)).toMatchObject({amount:73500,currency:'CHF'});
    expect(res.body.nextAction).toBe('START_PAYMENT');
  });
});
