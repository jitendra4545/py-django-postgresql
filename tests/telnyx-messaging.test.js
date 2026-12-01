import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/config/env.js', () => ({ env: {
  TELNYX_API_KEY: 'test-key',
  TELNYX_MESSAGING_PROFILE_ID: 'test-profile',
  TELNYX_SMS_SENDER: 'DriveLuxury',
  TELNYX_ALLOWED_DESTINATIONS: '',
} }));
import { sendTelnyxSms } from '../src/services/telnyx-messaging.js';

afterEach(() => vi.unstubAllGlobals());

describe('Telnyx messaging', () => {
  it('sends through the profile using the alphanumeric sender', async () => {
    const provider = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ data: { id: 'test-id' } }) });
    vi.stubGlobal('fetch', provider);
    expect(await sendTelnyxSms('+41221234567', 'Test message')).toEqual({ id: 'test-id', status: 'accepted' });
    expect(provider).toHaveBeenCalledTimes(1);
    const [url, options] = provider.mock.calls[0];
    expect(url).toBe('https://api.telnyx.com/v2/messages');
    expect(JSON.parse(options.body)).toEqual({ from: 'DriveLuxury', to: '+41221234567', text: 'Test message', messaging_profile_id: 'test-profile' });
  });
  it('rejects invalid destination without calling Telnyx', async () => {
    const provider = vi.fn();
    vi.stubGlobal('fetch', provider);
    await expect(sendTelnyxSms('not-a-phone', 'Test')).rejects.toMatchObject({ code: 'INVALID_SMS' });
    expect(provider).not.toHaveBeenCalled();
  });
});
