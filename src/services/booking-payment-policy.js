/**
 * Payment state policy for existing reservations and payment transactions.
 * Uses existing VARCHAR/JSON columns; no database migration is required.
 * PAY_LATER and a genuine payment failure retain the vehicle reservation;
 * unattempted PAY_NOW holds remain subject to the existing expiry worker.
 */
export const PAYMENT_OPTIONS = Object.freeze({
  PAY_NOW: 'PAY_NOW',
  PAY_LATER: 'PAY_LATER',
});

export const SAVED_UNPAID_STATES = Object.freeze(['PAYMENT_DUE', 'PAYMENT_FAILED','CHANGE_PAYMENT_PENDING','CONFIRMED','ASSIGNED',
  'PREPARING','ON_THE_WAY','ARRIVED','WAITING','PASSENGER_ONBOARD','IN_SERVICE','AT_STOP','DROPOFF_REACHED','COMPLETED','NO_SHOW']);
export const ACTIVE_PAYMENT_STATES = Object.freeze([
  'PAYMENT_PENDING',
  'CHANGE_PAYMENT_PENDING',
  ...SAVED_UNPAID_STATES,
]);

export const RETRYABLE_PAYMENT_STATES = Object.freeze([
  'CREATED',
  'FAILED',
  'REQUIRES_ACTION',
  'DEFERRED',
]);

export const parsePaymentPayload = (value) => {
  if (!value) return {};
  try {
    const data = typeof value === 'string' || Buffer.isBuffer(value)
      ? JSON.parse(value.toString())
      : value;
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
};

export const checkoutPaymentOption = (payload) => {
  const option = parsePaymentPayload(payload).checkoutPaymentOption;
  return option === PAYMENT_OPTIONS.PAY_LATER ? PAYMENT_OPTIONS.PAY_LATER : PAYMENT_OPTIONS.PAY_NOW;
};

// Preserve the checkout selection when provider SDK/webhook payloads are refreshed.
export const updatedProviderPayload = (previous, latest) => {
  const before = parsePaymentPayload(previous);
  const after = parsePaymentPayload(latest);
  const retained = Object.fromEntries(['purpose','nativeTotal','nativePaid','providerAttemptStartedAt','initializedAt','refno','reconciliationRequired','providerAttemptKey','retiredProviderReferences','refundAttemptId','refundRequestedAmount']
    .filter(key => Object.hasOwn(before,key)).map(key=>[key,before[key]]));
  return JSON.stringify({ ...retained, ...after, ...(before.checkoutPaymentOption
    ? { checkoutPaymentOption: checkoutPaymentOption(before) }
    : {}) });
};

export const canRetryPayment = ({
  lifecycleStatus,
  legacyStatus,
  paymentStatus,
  quoteIsValid,
  providerReference,
}) => {
  if (Number(legacyStatus) === 3 || !ACTIVE_PAYMENT_STATES.includes(lifecycleStatus)) return false;
  if (!RETRYABLE_PAYMENT_STATES.includes(paymentStatus)) return false;
  if (!SAVED_UNPAID_STATES.includes(lifecycleStatus) && !Number(quoteIsValid)) {
    return false;
  }
  // An unknown Datatrans init result must be reconciled by merchant reference.
  if (!providerReference && paymentStatus !== 'DEFERRED') {
    return false;
  }
  return true;
};

export const paymentAction = ({ payment, lifecycleStatus, legacyStatus, quoteIsValid }) => {
  if (!payment) return {
    paymentId: null,
    paymentState: null,
    paymentOption: null,
    canRetryPayment: false,
  };
  const payload = parsePaymentPayload(payment.providerPayload ?? payment.provider_payload);
  const reviewRequired = Boolean(payload.reconciliationRequired || payload.unmappedProviderStatus);
  return {
    paymentId: payment.id,
    paymentState: payment.status,
    paymentOption: checkoutPaymentOption(payment.providerPayload ?? payment.provider_payload),
    canRetryPayment: !reviewRequired && payment.provider !== 'stripe' && canRetryPayment({
      lifecycleStatus,
      legacyStatus,
      paymentStatus: payment.status,
      quoteIsValid,
      createdAt: parsePaymentPayload(payment.providerPayload ?? payment.provider_payload).providerAttemptStartedAt ?? payment.createdAt ?? payment.created_at,
      providerReference: payment.providerReference ?? payment.provider_reference,
    }),
  };
};
