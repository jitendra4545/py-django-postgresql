import Decimal from 'decimal.js';
import { BOOKING_POLICY } from './booking-policy.js';

export const roundMoney = value => new Decimal(value ?? 0).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber();
export const roundTax = (value, currency = 'EUR') => {
  const step = BOOKING_POLICY.taxRounding[currency] ?? BOOKING_POLICY.taxRounding.other;
  return new Decimal(value).div(step).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).times(step).toNumber();
};

// All amounts come from server-side prices. Discount reduces taxable charges
// first, then any remaining insurance amount. Insurance is never in the VAT base.
export function calculateBookingTotals(base, addOns, insurance, taxRate, {
  additionalFees = 0, additionalCharges = 0, discount = 0, currency = 'EUR',
} = {}) {
  const amount = value => {
    const n = new Decimal(value ?? 0);
    if (!n.isFinite() || n.isNegative()) throw new RangeError('Booking amounts and tax rates must be finite and non-negative');
    return n;
  };
  const feeTotal = amount(base).plus(amount(addOns)).plus(amount(additionalFees)).plus(amount(additionalCharges));
  const insuranceCost = amount(insurance), reduction = amount(discount), rate = amount(taxRate);
  const net = feeTotal.plus(insuranceCost);
  const taxableBase = Decimal.max(0, feeTotal.minus(reduction));
  const tax = new Decimal(roundTax(taxableBase.times(rate).div(100), currency));
  const beforeRounding = Decimal.max(0, net.minus(reduction)).plus(tax);
  const total = beforeRounding.div(BOOKING_POLICY.totalRounding).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).times(BOOKING_POLICY.totalRounding);
  return { netCost: roundMoney(net), taxableBase: roundMoney(taxableBase), insuranceCost: roundMoney(insuranceCost),
    totalTax: roundMoney(tax), roundingAdjustment: roundMoney(total.minus(beforeRounding)), total: roundMoney(total) };
}
