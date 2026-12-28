// Only an explicitly unsuccessful transaction may be replaced. A provider
// clock/URL age is not evidence that settlement is impossible.
export const isTerminalUnsuccessful = status => ['FAILED','CANCELLED'].includes(status);

export function previousAttemptAction({status, balanceMatches, initializedAt, now = Date.now()}) {
  if (isTerminalUnsuccessful(status)) return 'RETRY_NEW';
  if (status === 'PAID') return 'ALREADY_PAID';
  if (status === 'PROCESSING') return 'WAIT_FOR_SETTLEMENT';
  const started = new Date(initializedAt ?? '').getTime();
  const age = now - started;
  if (status === 'REQUIRES_ACTION' && balanceMatches &&
      Number.isFinite(age) && age >= 0 && age < 29*60_000) return 'RESUME_EXISTING';
  return 'REVIEW_REQUIRED';
}

export function retryDetails(payment, nextAction, extra = {}) {
  return {paymentId:payment.id, paymentState:payment.status, canRetryPayment:nextAction==='RETRY_NEW'||nextAction==='RESUME_EXISTING',
    nextAction, ...extra};
}
