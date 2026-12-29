import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ROLES } from '../src/config/constants.js';
import { errorHandler } from '../src/middleware/error-handler.js';
import { AppError } from '../src/common/errors.js';

const mock=vi.hoisted(()=>({query:vi.fn(),one:vi.fn(),transaction:vi.fn(),sync:vi.fn(),event:vi.fn(),notify:vi.fn(),
  access:vi.fn(),reconcile:vi.fn(),initialize:vi.fn(),refresh:vi.fn()}));
vi.mock('../src/db/pool.js',()=>({query:mock.query,one:mock.one,transaction:mock.transaction,pool:{}}));
vi.mock('../src/common/auth.js',()=>({
  requireAuth:(req,_res,next)=>{req.auth={role:3,userId:5,driverId:7};next();},
  requireRoles:()=> (_req,_res,next)=>next(),
}));
vi.mock('../src/services/client-assignment-sync.js',()=>({syncClientAssignments:mock.sync}));
vi.mock('../src/services/mobile-status-events.js',()=>({recordBookingStatusEvent:mock.event}));
vi.mock('../src/services/notifications.js',()=>({notifyBookingAudienceBestEffort:mock.notify,notifyBookingAudience:mock.notify}));
vi.mock('../src/services/access.js',()=>({getReservationForAccess:mock.access}));
vi.mock('../src/services/datatrans-settlement.js',()=>({reconcileDatatransTransaction:mock.reconcile}));
vi.mock('../src/services/native-balance-intent.js',()=>({initializeNativeBalanceIntent:mock.initialize}));
vi.mock('../src/services/native-balance-payment.js',()=>({refreshNativeBalancePayment:mock.refresh}));
vi.mock('../src/config/env.js',()=>({env:{PAYMENT_PROVIDER:'datatrans',DATATRANS_ENVIRONMENT:'sandbox',NODE_ENV:'test'}}));
import chauffeur from '../src/modules/chauffeur.js';
import payments from '../src/modules/payments.js';

const app=express();
app.use(express.json());
app.use('/chauffeur',chauffeur);
app.use('/payments',payments);
app.use(errorHandler);
beforeEach(()=>vi.resetAllMocks());

describe('chauffeur API regression',()=>{
  const live={id:1,reservationId:10,status:'IN_SERVICE',scheduledStartAt:'2026-12-25 23:00:00'};
  it('includes past active jobs in the original today array and additive ongoing array',async()=>{
    mock.query.mockImplementation(async sql=>{
      if(sql.includes("DATE(ada.scheduled_start_at)=CURRENT_DATE")){
        expect(sql).toContain("DATE(ada.scheduled_start_at)<CURRENT_DATE");
        expect(sql).toContain("'IN_SERVICE'");
        return [live,{id:3,status:'COMPLETED'}];
      }
      expect(sql).toContain("DATE(ada.scheduled_start_at)>CURRENT_DATE");
      return [{id:4,status:'OFFERED'}];
    });
    mock.one.mockResolvedValue({completedToday:1,remainingToday:1});
    const response=await request(app).get('/chauffeur/dashboard');
    expect(response.status).toBe(200);
    expect(response.body.today[0]).toEqual(live);
    expect(response.body.ongoing).toEqual([live]);
    expect(response.body.upcoming).toEqual([{id:4,status:'OFFERED'}]);
    expect(response.headers['cache-control']).toBe('no-store');
  });
  const assignment={id:1,reservation_id:10,reservation_details_id:11,status:'IN_SERVICE',driver_id:7};
  const connect=(status)=>{
    const execute=vi.fn(async sql=>{
      if(sql.includes('SELECT r.id FROM reservations'))return [[{id:10}]];
      if(sql.includes('SELECT ada.id AS id'))return [[{...assignment,status}]];
      if(sql.includes('SELECT service_type'))return [[{service_type:3,is_pick_up_and_collection:0}]];
      if(sql.includes('SELECT rd.id AS native_id'))return [[{native_id:21,driver_id:7,pick_up_driver_id:7,drop_off_driver_id:7,assignment_role:'BOTH',assignment_status:'COMPLETED'}]];
      if(sql.includes('SELECT status,lifecycle_status'))return [[{status:1,lifecycle_status:'IN_SERVICE'}]];
      if(sql.includes('SELECT d.id,'))return [[{id:11,status:'COMPLETED'},{id:12,status:'IN_SERVICE'}]];
      return [{affectedRows:1}];
    });
    mock.transaction.mockImplementation(fn=>fn({execute}));
    return execute;
  };
  it('does not allow a skipped dropoff or write any status when an update fails',async()=>{
    const execute=connect('IN_SERVICE');
    const response=await request(app).post('/chauffeur/assignments/1/status').send({status:'COMPLETED'});
    expect(response.status).toBe(409);
    expect(response.body.error.details).toEqual({currentStatus:'IN_SERVICE',nextAllowedStatuses:['AT_STOP','DROPOFF_REACHED'],assignmentId:1});
    expect(execute.mock.calls.some(([sql])=>sql.includes('UPDATE '))).toBe(false);
    expect(mock.event).not.toHaveBeenCalled();
  });
  it('completes the correct journey while leaving the entire booking in service',async()=>{
    const execute=connect('DROPOFF_REACHED');
    const response=await request(app).post('/chauffeur/assignments/1/status').send({status:'COMPLETED'});
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({id:1,status:'COMPLETED',journeyId:11,journeyStatus:'COMPLETED',bookingStatus:'IN_SERVICE',nextAllowedStatuses:[]});
    expect(mock.event).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({reservationDetailsId:11,journeyStatus:'COMPLETED'}));
    const legWrites=execute.mock.calls.filter(([sql])=>sql.includes('UPDATE reservation_details'));
    expect(legWrites).toHaveLength(1);
    expect(legWrites[0][1]).toEqual(['COMPLETED',11]);
  });
});

describe('payment retry API regression',()=>{
  const old={id:151,reservation_id:10,provider:'datatrans',provider_reference:'old-reference',status:'FAILED',currency:'CHF',amount:100,provider_payload:'{}'};
  it('reconciles a stale failed payment which actually settled; does not launch another charge',async()=>{
    mock.one.mockResolvedValueOnce(old).mockResolvedValueOnce({...old,status:'PAID'});
    mock.reconcile.mockResolvedValue({outcome:'paid',status:'PAID'});
    const response=await request(app).post('/payments/151/retry').send({});
    expect(response.status).toBe(409);
    expect(response.body.error.details).toMatchObject({paymentId:151,paymentState:'PAID',nextAction:'ALREADY_PAID',canRetryPayment:false});
    expect(mock.access).toHaveBeenCalledWith(expect.objectContaining({role:ROLES.CHAUFFEUR}),10);
    expect(mock.initialize).not.toHaveBeenCalled();
  });
  it('returns processing instructions instead of creating another charge',async()=>{
    mock.one.mockResolvedValueOnce(old).mockResolvedValueOnce({...old,status:'PROCESSING'});
    mock.reconcile.mockResolvedValue({outcome:'updated',status:'PROCESSING'});
    const response=await request(app).post('/payments/151/retry').send({});
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('PAYMENT_RECONCILIATION_REQUIRED');
    expect(response.body.error.details.nextAction).toBe('WAIT_FOR_SETTLEMENT');
    expect(mock.initialize).not.toHaveBeenCalled();
  });
  it('retains successful retry response fields for a payment which really failed',async()=>{
    mock.one.mockResolvedValueOnce(old).mockResolvedValueOnce(old)
      .mockResolvedValueOnce({reservationStatus:1,lifecycleStatus:'PAYMENT_FAILED',quoteIsValid:0});
    mock.reconcile.mockResolvedValue({outcome:'updated',status:'FAILED'});
    mock.initialize.mockResolvedValue({providerReference:'new-reference',transactionId:'new-reference',status:'REQUIRES_ACTION',paymentUrl:'https://example.test/pay'});
    const response=await request(app).post('/payments/151/retry').send({});
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({id:151,providerReference:'new-reference',transactionId:'new-reference',status:'REQUIRES_ACTION',nextAction:'START_PAYMENT'});
  });
  it('retains the resume action for a still-valid previous Datatrans transaction',async()=>{
    const current={...old,status:'REQUIRES_ACTION'};
    mock.one.mockResolvedValueOnce(current).mockResolvedValueOnce(current)
      .mockResolvedValueOnce({reservationStatus:0,lifecycleStatus:'PAYMENT_PENDING',quoteIsValid:1});
    mock.reconcile.mockResolvedValue({outcome:'pending',status:'REQUIRES_ACTION'});
    mock.initialize.mockResolvedValue({providerReference:'old-reference',transactionId:'old-reference',status:'REQUIRES_ACTION',paymentUrl:'https://example.test/pay'});
    const response=await request(app).post('/payments/151/retry').send({});
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({id:151,transactionId:'old-reference',paymentState:'REQUIRES_ACTION',nextAction:'RESUME_EXISTING',canRetryPayment:true});
  });
  it('returns the current payment ID when a verified cancelled attempt is replaced',async()=>{
    const cancelled={...old,status:'CANCELLED'};
    mock.one.mockResolvedValueOnce(old).mockResolvedValueOnce(cancelled)
      .mockResolvedValueOnce({reservationStatus:1,lifecycleStatus:'PAYMENT_DUE',quoteIsValid:0});
    mock.reconcile.mockResolvedValue({outcome:'updated',status:'CANCELLED'});
    mock.refresh.mockResolvedValue({blocked:false,payment:{...old,id:152,status:'DEFERRED',provider_reference:null}});
    mock.initialize.mockResolvedValue({providerReference:'new-reference',transactionId:'new-reference',status:'REQUIRES_ACTION'});
    const response=await request(app).post('/payments/151/retry').send({});
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({id:152,transactionId:'new-reference',nextAction:'START_PAYMENT',canRetryPayment:true});
    expect(mock.initialize).toHaveBeenCalledWith(152,10,5);
  });
  it('does not touch gateway when a caller lacks booking access',async()=>{
    mock.one.mockResolvedValue(old);
    mock.access.mockRejectedValue(new AppError(403,'FORBIDDEN','Forbidden'));
    const response=await request(app).post('/payments/151/retry').send({});
    expect(response.status).toBe(403);
    expect(mock.reconcile).not.toHaveBeenCalled();
    expect(mock.initialize).not.toHaveBeenCalled();
  });
});
