import { recordBookingStatusEvent } from './mobile-status-events.js';
import { query, transaction } from '../db/pool.js';
import { cancelAbandonedPayment } from './payment-provider.js';

export const releasePendingHold = async (connection, reservationId) => {
  const [rows] = await connection.execute(
    `SELECT r.id FROM reservations r
      JOIN reservations arm ON arm.id=r.id
      WHERE r.id=? AND r.status=0 AND r.payment_status=0
        AND arm.lifecycle_status='PAYMENT_PENDING' FOR UPDATE`,
    [reservationId],
  );
  if (!rows.length) return false;
  await connection.execute('DELETE FROM vehicle_reserved_dates WHERE reservation_id=?', [
    reservationId,
  ]);
  await connection.execute(
    'UPDATE reservation_vehicles SET status=2,deleted_at=NOW(),updated_at=NOW() WHERE reservation_id=? AND status=1',
    [reservationId],
  );
  await connection.execute('UPDATE reservations SET status=3,updated_at=NOW() WHERE id=?', [
    reservationId,
  ]);
  await connection.execute(
    `UPDATE reservations SET lifecycle_status='CANCELLED',updated_at=NOW()
      WHERE id=?`,
    [reservationId],
  );
  await recordBookingStatusEvent(connection, {
    reservationId,
    status: 'CANCELLED',
    note: 'Unpaid vehicle hold expired',
  });
  return true;
};

// Never overlap sweeps or release inventory on an unknown provider outcome.
let sweepInProgress=false;
const warned=new Set();

export const sweepExpiredPaymentHolds = async () => {
  if (sweepInProgress) return;
  sweepInProgress = true;
  try {
    const pending = await query(
      `SELECT p.id AS paymentId,p.reservation_id AS reservationId,p.provider,
              p.amount,p.currency,p.created_at AS createdAt,
              p.provider_reference AS providerReference,p.provider_payload AS providerPayload
         FROM app_payment_transactions p
         JOIN reservations arm ON arm.id=p.reservation_id
         JOIN app_quote_snapshots q ON q.id=arm.quote_snapshot_id
        WHERE arm.lifecycle_status='PAYMENT_PENDING' AND q.valid_until<NOW()
          AND p.status NOT IN ('PAID','PROCESSING','REFUNDED')
        ORDER BY p.id LIMIT 100`,
    );
    for (const payment of pending) {
      // Historical Stripe payments cannot be verified after SDK removal.
      if(payment.provider==='stripe')continue;
      try {
        const providerReference=payment.providerReference;
        if(payment.provider==='datatrans' && !providerReference){
          if(!warned.has(payment.paymentId)){
            warned.add(payment.paymentId);
            console.warn('Expired payment has unknown Datatrans init result; manual reconciliation required',
              {paymentId:payment.paymentId,reservationId:payment.reservationId});
          }
          continue;
        }
        if (!(await cancelAbandonedPayment(payment.provider, providerReference))) continue;
        await transaction(async (connection) => {
          await connection.execute('SELECT id FROM reservations WHERE id=? FOR UPDATE',[payment.reservationId]);
          const [rows] = await connection.execute(
            'SELECT status,provider_reference FROM app_payment_transactions WHERE id=? FOR UPDATE',
            [payment.paymentId],
          );
          if (!rows[0] || ['PAID', 'PROCESSING'].includes(rows[0].status) ||
              String(rows[0].provider_reference??'')!==String(providerReference??'')) return;
          const [other] = await connection.execute(`SELECT id FROM app_payment_transactions
            WHERE reservation_id=? AND id<>? AND status NOT IN ('CANCELLED','SUPERSEDED') LIMIT 1 FOR UPDATE`,[payment.reservationId,payment.paymentId]);
          if(other.length)return;
          if (await releasePendingHold(connection, payment.reservationId)) {
            await connection.execute(
              `UPDATE app_payment_transactions SET status='CANCELLED',updated_at=NOW() WHERE id=?`,
              [payment.paymentId],
            );
          }
        });
      } catch (error) {
        console.error('Unable to release an expired unpaid booking hold', {
          paymentId: payment.paymentId, errorType:error?.type??error?.name,
          code:error?.code??'UNKNOWN',
        });
      }
    }
  } finally {
    sweepInProgress = false;
  }
};
