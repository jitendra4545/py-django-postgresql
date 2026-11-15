import Decimal from 'decimal.js';
import { roundMoney } from './booking-totals.js';

// Native receipts are reservation-level, so allocate them to the original
// booking first. Never infer paid money from a lifecycle/status flag alone.
export function allocateBookingPayments(sections, paidAmount) {
  const primary = sections.filter(s => !s.isExtraService);
  const additional = sections.filter(s => s.isExtraService);
  const sum = items => items.reduce((s, item) => s.plus(item.totals.total), new Decimal(0));
  const primaryTotal = sum(primary), additionalTotal = sum(additional), paid = new Decimal(paidAmount ?? 0);
  const primaryPaid = Decimal.min(primaryTotal, paid);
  const additionalPaid = Decimal.min(additionalTotal, Decimal.max(0, paid.minus(primaryTotal)));
  const primaryDue = Decimal.max(0, primaryTotal.minus(primaryPaid));
  const additionalDue = Decimal.max(0, additionalTotal.minus(additionalPaid));
  const amountDue = primaryDue.plus(additionalDue);
  const collectionMode = amountDue.isZero() ? 'NONE' : primaryTotal.gt(0) && primaryDue.isZero() ? 'SECONDARY' : 'COMBINED';
  return { collectionMode, originalBookingPaid: primaryTotal.gt(0) && primaryDue.isZero(),
    primary: { total: roundMoney(primaryTotal), paid: roundMoney(primaryPaid), amountDue: roundMoney(primaryDue) },
    additional: { total: roundMoney(additionalTotal), paid: roundMoney(additionalPaid), amountDue: roundMoney(additionalDue),
      items: additional.map(s => ({ detailId: s.detailId, title: s.title, amount: s.totals.netCost,
        tax: s.totals.tax, total: s.totals.total, currency: s.currency })) },
    amountDue: roundMoney(amountDue) };
}
