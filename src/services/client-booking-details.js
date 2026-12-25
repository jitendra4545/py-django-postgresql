import { loadBookingView } from './booking-view.js';
import { loadClientBooking } from './agent-booking-view.js';
import { agentDocumentList } from './agent-booking-documents.js';
import { getReservationForAccess } from './access.js';
import { ROLES } from '../config/constants.js';
import { forbidden, notFound } from '../common/errors.js';
import { positiveId, activeStatus } from './agent-booking-policy.js';
import { one } from '../db/pool.js';

export async function loadCustomerBookingDetails(auth,reservationId){
  if(auth.role!==ROLES.CLIENT)throw forbidden();
  const id=positiveId(reservationId);
  await getReservationForAccess(auth,id);
  // Preserve native payment refresh, legacy response fields and retry eligibility.
  const legacy=await loadBookingView(id);
  const [view,documents,pendingChange,pendingCancellation]=await Promise.all([
    loadClientBooking(auth,id),agentDocumentList(auth,id),
    one("SELECT id FROM app_booking_change_requests WHERE reservation_id=? AND status='PENDING' LIMIT 1",[id]),
    one("SELECT id FROM app_booking_cancellation_requests WHERE reservation_id=? AND status='PENDING' LIMIT 1",[id]),
  ]);
  if(Number(legacy.customerId)!==Number(auth.customerId)||Number(view.customer.id)!==Number(auth.customerId))throw notFound('Booking not found');
  const base=`/bookings/${id}`;
  const canRequest=activeStatus(legacy.status);
  const confirmationAvailable=view.actions.canDownloadConfirmation&&
    !['PAYMENT_PENDING','PAYMENT_FAILED','PAYMENT_DUE','CHANGE_PAYMENT_PENDING','CANCELLED','REJECTED'].includes(legacy.status)&&
    view.payment.status==='PAID';
  const invoiceAvailable=documents.invoices.some(i=>i.downloadAvailable);
  for(const driver of view.rentalDrivers)driver.documents=documents.items.filter(d=>d.driverIndex===driver.index);
  const {paymentStatus:paymentStatusText,...detail}=view;
  return {
    ...detail,...legacy,paymentStatusText,activityPath:`/client/bookings/${id}/activity`,
    payment:{...view.payment,paymentId:legacy.paymentId,paymentState:legacy.paymentState,
      paymentOption:legacy.paymentOption,canRetryPayment:legacy.canRetryPayment},
    documents:{...documents,confirmationAvailable,invoiceAvailable},
    actions:{...view.actions,canDownloadConfirmation:confirmationAvailable,canDownloadInvoice:invoiceAvailable,
      canCancel:canRequest&&!pendingCancellation,canRequestChange:canRequest&&!pendingChange,
      canRetryPayment:legacy.canRetryPayment},
    actionPaths:{changeRequest:`${base}/change-requests`,cancellationRequest:`${base}/cancellation-requests`,
      paymentBreakdown:`${base}/payment-breakdown`,additionalCharges:`${base}/additional-charges`,
      retryPayment:legacy.canRetryPayment&&legacy.paymentId?`/payments/${legacy.paymentId}/retry`:null,
      maskedCall:`/communication/bookings/${id}/masked-call`},
  };
}
