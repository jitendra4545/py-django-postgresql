// Keep the legacy checkout shape and expose the same payment actions as
// /payments/:paymentId/retry. Do not grant permission on an uncertain setup.
export function checkoutPaymentResponse({created, paymentOption, payment, setupVerified, provider}) {
  const canStart = setupVerified && payment.status === 'REQUIRES_ACTION' && !payment.error &&
    Boolean(payment.providerReference) &&
    (provider === 'mock' ? Boolean(payment.clientSecret) :
      typeof payment.transactionId === 'string' && payment.transactionId.length > 0 &&
      payment.transactionId === payment.providerReference);
  const action = {
    paymentState: payment.status,
    nextAction: canStart ? 'START_PAYMENT' : 'REVIEW_REQUIRED',
    canRetryPayment: Boolean(canStart),
  };
  return {
    bookingId: created.reservationId,
    reservationNo: created.reservationNo,
    paymentOption,
    status: payment.status === 'FAILED' ? 'PAYMENT_FAILED' : 'PAYMENT_PENDING',
    paymentId: created.paymentId,
    ...action,
    // Add launch aliases only for a verified fresh checkout. Existing callers
    // still receive all original fields under payment.
    ...(canStart && payment.transactionId ? {
      transactionId: payment.transactionId,
      providerReference: payment.providerReference,
      paymentUrl: payment.paymentUrl,
    } : {}),
    payment: { id: created.paymentId, ...payment, ...action },
  };
}

// An idempotent replay (including from older releases) is a saved receipt,
// not proof that the provider transaction remains payable. Recover using the
// current payment and booking APIs instead of launching the cached intent.
export function checkoutPaymentReplay(body) {
  if (!body?.payment || !body.bookingId) return body;
  const {transactionId: _transactionId, providerReference: _providerReference, paymentUrl: _paymentUrl, ...receipt} = body;
  const action = {
    paymentState: body.payment.status,
    nextAction: 'REFRESH_BOOKING',
    canRetryPayment: false,
  };
  return {
    ...receipt,
    paymentId: body.payment.id,
    ...action,
    checkoutReplay: true,
    payment: {...body.payment, ...action},
  };
}
