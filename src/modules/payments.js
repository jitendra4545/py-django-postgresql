import { refreshNativeBalancePayment } from '../services/native-balance-payment.js';
import { nativeLifecycleSql } from '../services/legacy-reservation-adapter.js';
import { assertNativePaymentBalance,markNativeFinancialChange } from '../services/native-financials.js';
import { ACTIVE_PAYMENT_STATES, SAVED_UNPAID_STATES } from '../services/booking-payment-policy.js';
import { initializeNativeBalanceIntent } from '../services/native-balance-intent.js';
import { Router } from 'express';
import { asyncHandler } from '../common/async-handler.js';
import { requireAuth } from '../common/auth.js';
import { AppError, notFound } from '../common/errors.js';
import { env } from '../config/env.js';
import { one, transaction } from '../db/pool.js';
import { getReservationForAccess } from '../services/access.js';
import { notifyBookingAudience } from '../services/notifications.js';
import { constructWebhookEvent,isDatatransReference } from '../services/payment-provider.js';
import { reconcileDatatransTransaction } from '../services/datatrans-settlement.js';

const router=Router();
router.post('/webhook',asyncHandler(async(request,response)=>{
  let event;
  try {
    if(!Buffer.isBuffer(request.rawBody))throw new Error('RAW_BODY_MISSING');
    event=constructWebhookEvent(request.rawBody,request.get('datatrans-signature'));
  } catch {
    throw new AppError(401,'WEBHOOK_SIGNATURE_INVALID','Datatrans webhook signature is invalid');
  }
  const reference=String(event.transactionId??'');
  if(!isDatatransReference(reference))return response.json({received:true,ignored:true});
  const result=await reconcileDatatransTransaction(reference,{webhookPayload:request.rawBody.toString('utf8')});
  if(['paid','refunded','updated'].includes(result.outcome)){
    try { await notifyBookingAudience(result.reservationId,{type:'PAYMENT',title:'Payment updated',
      body:`Payment status: ${result.status}`,data:{reservationId:result.reservationId,paymentId:result.paymentId,status:result.status}}); }
    catch(error){console.error('Payment notification failed after commit',{paymentId:result.paymentId,errorType:error?.name});}
  }
  response.json({received:true,...(result.outcome==='ignored'?{ignored:true}:{}),
    ...(result.outcome==='duplicate'?{duplicate:true}:{})});
}));

router.use(requireAuth);

router.get(
  '/:paymentId',
  asyncHandler(async (request, response) => {
    let payment = await one(
      `SELECT
         id,
         reservation_id AS reservationId,
         provider,
         provider_reference AS providerReference,
         amount,
         currency,
         status,
         created_at AS createdAt
       FROM app_payment_transactions
       WHERE id=?`,
      [request.params.paymentId],
    );

    if (!payment) {
      throw notFound('Payment not found');
    }

    await getReservationForAccess(request.auth, payment.reservationId);

    if(payment.provider==='datatrans'){
      const native=await one('SELECT provider_reference AS reference,refund_reference AS refundReference FROM app_payment_transactions WHERE id=?',[payment.id]);
      if(native?.refundReference)await reconcileDatatransTransaction(native.refundReference);
      else if(native?.reference && ['CREATED','FAILED','REQUIRES_ACTION','PROCESSING'].includes(payment.status))
        await reconcileDatatransTransaction(native.reference);
    }
    await refreshNativeBalancePayment(payment.reservationId,request.auth.userId);
    payment=await one(`SELECT id,reservation_id AS reservationId,provider,
      provider_reference AS providerReference,amount,currency,status,created_at AS createdAt
      FROM app_payment_transactions WHERE id=?`,[request.params.paymentId]);
    // Prevent stale payment statuses during polling.
    response.set('Cache-Control', 'no-store');

    response.json(payment);
  }),
);

router.post(
  '/:paymentId/retry',
  asyncHandler(async (request, response) => {
    const payment = await one(
      `SELECT *
       FROM app_payment_transactions
       WHERE id=?`,
      [request.params.paymentId],
    );

    if (!payment) {
      throw notFound('Payment not found');
    }

    await getReservationForAccess(request.auth, payment.reservation_id);

    if (payment.provider !== env.PAYMENT_PROVIDER) {
      throw new AppError(
        409,
        'PAYMENT_PROVIDER_MISMATCH',
        'This payment belongs to a different configured provider; do not retry it automatically.',
      );
    }

    if (!['CREATED', 'FAILED', 'REQUIRES_ACTION', 'DEFERRED'].includes(payment.status)) {
      throw new AppError(
        409,
        'PAYMENT_NOT_RETRYABLE',
        `Payment in ${payment.status} state cannot be retried`,
      );
    }

    const hold = await one(
      `SELECT
         r.status AS reservationStatus,
         ${nativeLifecycleSql()} AS lifecycleStatus,
         (q.valid_until > NOW()) AS quoteIsValid
       FROM reservations r
       JOIN reservations arm ON arm.id=r.id
       LEFT JOIN app_quote_snapshots q
         ON q.id=arm.quote_snapshot_id
       WHERE r.id=?`,
      [payment.reservation_id],
    );

    if (
      !hold ||
      Number(hold.reservationStatus) === 3 ||
      !ACTIVE_PAYMENT_STATES.includes(hold.lifecycleStatus)
    ) {
      throw new AppError(
        409,
        'PAYMENT_HOLD_NOT_ACTIVE',
        'This reservation is no longer awaiting payment; check booking status.',
      );
    }

    if (!SAVED_UNPAID_STATES.includes(hold.lifecycleStatus) && !Number(hold.quoteIsValid)) {
      throw new AppError(
        409,
        'PAYMENT_HOLD_EXPIRED',
        'The reservation quote has expired. Do not retry a payment for this hold.',
      );
    }

    if (!payment.provider_reference && payment.status !== 'DEFERRED') {
      throw new AppError(409,'PAYMENT_RECONCILIATION_REQUIRED',
        'A payment initialization has an unknown result. Check the Datatrans merchant reference before retry.');
    }

    let intent;

    try {
      intent = await initializeNativeBalanceIntent(payment.id,payment.reservation_id,request.auth.userId);
    } catch (error) {
      if(error instanceof AppError) throw error;
      const code = error?.code ?? 'DATATRANS_SETUP_FAILED';

      console.error('Datatrans payment setup/recovery failed', {
        paymentId: payment.id,
        errorType: error?.type ?? error?.name,
        code,
      });

      throw new AppError(
        code === 'DATATRANS_UNREACHABLE' ? 503 : 502,
        code,
        'Payment setup could not be confirmed. Check the Datatrans merchant reference before another attempt.',
      );
    }

    response.json({
      id: payment.id,
      ...intent,
    });
  }),
);

router.post(
  '/:paymentId/mock-confirm',
  asyncHandler(async (request, response) => {
    if (env.NODE_ENV === 'production' || env.PAYMENT_PROVIDER !== 'mock') {
      throw notFound();
    }

    const payment = await one(
      `SELECT *
       FROM app_payment_transactions
       WHERE id=?`,
      [request.params.paymentId],
    );

    if (!payment) {
      throw notFound('Payment not found');
    }

    await getReservationForAccess(request.auth, payment.reservation_id);

    if (payment.status === 'PAID') {
      return response.json({ id: payment.id, status: 'PAID' });
    }
    if (!['REQUIRES_ACTION', 'FAILED', 'CREATED'].includes(payment.status)) {
      throw new AppError(409, 'PAYMENT_NOT_CONFIRMABLE', 'Initiate payment before confirming it');
    }
    const payableBooking = await one(
      `SELECT r.status, ${nativeLifecycleSql()} AS lifecycleStatus FROM reservations r WHERE r.id=?`,
      [payment.reservation_id],
    );
    if (!payableBooking || Number(payableBooking.status) === 3 ||
        !ACTIVE_PAYMENT_STATES.includes(payableBooking.lifecycleStatus)) {
      throw new AppError(409, 'PAYMENT_HOLD_NOT_ACTIVE', 'This reservation is not payable');
    }
    if (payment.status !== 'PAID') {
      await transaction(async (connection) => {
        await connection.execute('SELECT id FROM reservations WHERE id=? FOR UPDATE',[payment.reservation_id]);
        const [locked]=await connection.execute('SELECT status FROM app_payment_transactions WHERE id=? FOR UPDATE',[payment.id]);
        if(locked[0]?.status==='PAID')return;
        await assertNativePaymentBalance(connection,payment);
        await connection.execute(
          `UPDATE app_payment_transactions
           SET status='PAID',
               updated_at=NOW()
           WHERE id=?`,
          [payment.id],
        );

        await connection.execute(
          `UPDATE reservations
           SET payment_status=?,
               status=IF(status=2,2,1),
               updated_at=NOW()
           WHERE id=?`,
          [env.LEGACY_PAID_PAYMENT_STATUS, payment.reservation_id],
        );

        await connection.execute(
          `UPDATE reservations
           SET lifecycle_status=IF(status=2,'COMPLETED',IF(lifecycle_status IN ('PAYMENT_PENDING','PAYMENT_DUE','PAYMENT_FAILED','CHANGE_PAYMENT_PENDING'),'CONFIRMED',lifecycle_status)),
               updated_at=NOW()
           WHERE id=?`,
          [payment.reservation_id],
        );

        await connection.execute(
          `INSERT INTO reservation_payments
           (
             reservation_id,
             total_due,
             payment_amount,
             due_amount,
             payment_type,
             note,
             payment_date,
             status,
             user_id,
             created_at,
             updated_at
           )
           VALUES
           (?, ?, ?, ?, 2, 'Mock mobile payment', NOW(), 1, ?, NOW(), NOW())`,
          [payment.reservation_id, payment.amount, payment.amount, 0, request.auth.userId],
        );
        await markNativeFinancialChange(connection,payment.reservation_id);
      });
    }

    response.json({
      id: payment.id,
      status: 'PAID',
    });
  }),
);

export default router;
