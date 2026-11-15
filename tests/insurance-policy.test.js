import {describe,it,expect} from 'vitest';
import {resolveInsurance} from '../src/services/insurance-policy.js';
const row={half_insurance_text_en:'Half coverage included',half_insurance_amount:0,
 full_insurance_text_en:'Full coverage upgrade',full_insurance_amount:100};
describe('client portal insurance choices',()=>{
 it('includes free half coverage without billing it',()=>{
  expect(resolveInsurance(row,'CAR_RENTAL')).toMatchObject({type:'HALF',unitAmount:0,included:true});
 });
 it('retains included half coverage with the full upgrade',()=>{
  const policy=resolveInsurance(row,'CAR_RENTAL','FULL');
  expect(policy).toMatchObject({type:'BOTH',unitAmount:100,included:false});
  expect(policy.text.en).toContain('Half coverage included');
  expect(policy.text.en).toContain('Full coverage upgrade');
 });
 it('ignores a legacy paid half amount and charges only the full upgrade',()=>{
  const policy=resolveInsurance({...row,half_insurance_amount:30},'CAR_RENTAL','BOTH');
  expect(policy).toMatchObject({type:'BOTH',unitAmount:100,included:false});
  expect(policy.choices.find(choice=>choice.type==='HALF')).toMatchObject({unitAmount:0,included:true});
 });
 it('rejects a missing full price rather than treating it as free',()=>{
  expect(()=>resolveInsurance({...row,full_insurance_amount:null},'CAR_RENTAL','BOTH')).toThrow('not configured');
 });
 it('retains the existing insurance choice keys',()=>{
  expect(Object.keys(resolveInsurance(row,'CAR_RENTAL').choices[0]).sort()).toEqual(['type','title','unitAmount','billingUnit','included','description'].sort());
 });
});
