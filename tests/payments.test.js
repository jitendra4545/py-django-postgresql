import fs from 'node:fs';
import {createHmac} from 'node:crypto';
import { describe, expect, it,vi } from 'vitest';
vi.mock('../src/config/env.js',()=>({env:{PAYMENT_PROVIDER:'datatrans',DATATRANS_ENVIRONMENT:'sandbox',
 DATATRANS_MERCHANT_ID:'12345',DATATRANS_API_PASSWORD:'test',DATATRANS_SIGN_KEY:'aa'.repeat(32),DATATRANS_RETURN_URL:'https://example.test/payment-return'}}));
import { toMinorUnits } from '../src/services/payment-core.js';
import {datatransStatus,constructWebhookEvent,isDatatransReference} from '../src/services/payment-provider.js';
describe('Datatrans payment adapter', () => {
  it('converts decimal amounts to minor units without drift', () => {
    expect(toMinorUnits('10.01')).toBe(1001);
    expect(toMinorUnits('7.999')).toBe(800);
  });
  it('maps hosted payment states without treating authorization as settlement', () => {
    expect(datatransStatus('initialized')).toBe('REQUIRES_ACTION');
    expect(datatransStatus('authenticated')).toBe('PROCESSING');
    expect(datatransStatus('authorized')).toBe('PROCESSING');
    expect(datatransStatus('settled')).toBe('PAID');
    expect(datatransStatus('unknown-new-status')).toBeNull();
    expect(datatransStatus(null)).toBeNull();
  });
  it('verifies the signed raw webhook and rejects tampering', () => {
    const payload=Buffer.from('{"transactionId":"123"}');
    const timestamp=String(Date.now());
    const signature=createHmac('sha256',Buffer.from('aa'.repeat(32),'hex')).update(timestamp).update(payload).digest('hex');
    expect(constructWebhookEvent(payload,`t=${timestamp},s0=${signature}`)).toEqual({transactionId:'123'});
    expect(()=>constructWebhookEvent(Buffer.from('{"transactionId":"456"}'),`t=${timestamp},s0=${signature}`)).toThrow();
    expect(()=>constructWebhookEvent(payload,`t=${Date.now()-600000},s0=${signature}`)).toThrow();
  });
  it('accepts v2 SDK transaction IDs and legacy numeric references',()=>{
    expect(isDatatransReference('9f13e6b0-11a2-43c3-8d49-3b3fe451b070')).toBe(true);
    expect(isDatatransReference('261202031632699293')).toBe(true);
    expect(isDatatransReference('../invalid')).toBe(false);
  });
  it('documents empty credential placeholders', () => {
    const template=fs.readFileSync('.env.example','utf8');
    expect(template).toMatch(/DATATRANS_SIGN_KEY=\r?\n/);
  });
});
