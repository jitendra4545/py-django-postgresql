import Decimal from 'decimal.js';

export const toMinorUnits = (amount) =>
  new Decimal(amount).times(100).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toNumber();

