import { describe, it, expect } from 'vitest';
import { calculateBookingTotals } from '../src/services/booking-totals.js';
import { allocateBookingPayments } from '../src/services/payment-allocation.js';

describe('shared booking totals excluding insurance',()=>{
  it('taxes base, add-ons, fees and charges while leaving insurance outside VAT',()=>{
    expect(calculateBookingTotals(100,20,50,10,{additionalFees:10,additionalCharges:5})).toMatchObject({netCost:185,taxableBase:135,totalTax:13.5,total:199});
  });
  it('adding insurance cannot change tax in either supported currency',()=>{
    for(const currency of ['CHF','EUR']){
      const free=calculateBookingTotals(412,7,0,8.1,{currency}),covered=calculateBookingTotals(412,7,135,8.1,{currency});
      expect(covered.totalTax).toBe(free.totalTax);expect(covered.total-free.total).toBe(135);
    }
  });
  it('caps discounts before VAT and never produces a negative payable',()=>{
    expect(calculateBookingTotals(100,20,30,10,{discount:125})).toMatchObject({taxableBase:0,totalTax:0,total:25});
    expect(calculateBookingTotals(100,20,30,10,{discount:999}).total).toBe(0);
  });
  it('handles decimal tolls, CHF VAT steps and whole currency payable',()=>{
    expect(calculateBookingTotals(12.34,0,0,8.1,{currency:'CHF'})).toMatchObject({totalTax:1,total:13,roundingAdjustment:-.34});
  });
  it('rejects malformed monetary inputs',()=>{
    for(const value of [-1,NaN,Infinity])expect(()=>calculateBookingTotals(value,0,0,10)).toThrow();
  });
});
const sections=[{detailId:1,isExtraService:false,totals:{total:100}},
  {detailId:2,isExtraService:true,title:'Toll',currency:'CHF',totals:{netCost:20,tax:1.6,total:22}}];
describe('native receipt payment allocation',()=>{
  it('combines a completely unpaid booking and new charges',()=>expect(allocateBookingPayments(sections,0)).toMatchObject({collectionMode:'COMBINED',amountDue:122,primary:{amountDue:100},additional:{amountDue:22}}));
  it('collects only new charges once the original fare is paid',()=>expect(allocateBookingPayments(sections,100)).toMatchObject({collectionMode:'SECONDARY',originalBookingPaid:true,amountDue:22}));
  it('deducts partial receipts without double collecting the original fare',()=>expect(allocateBookingPayments(sections,40)).toMatchObject({collectionMode:'COMBINED',amountDue:82,primary:{amountDue:60}}));
  it('deducts partial secondary receipts and handles overpayments',()=>{
    expect(allocateBookingPayments(sections,110)).toMatchObject({collectionMode:'SECONDARY',amountDue:12});
    expect(allocateBookingPayments(sections,150)).toMatchObject({collectionMode:'NONE',amountDue:0});
  });
  it('collects a zero-price original booking and unpaid extras together',()=>{
    expect(allocateBookingPayments([{...sections[0],totals:{total:0}},sections[1]],0)).toMatchObject({collectionMode:'COMBINED',originalBookingPaid:false,amountDue:22});
  });
});
