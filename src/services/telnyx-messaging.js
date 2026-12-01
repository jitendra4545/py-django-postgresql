import { env } from '../config/env.js';
import { AppError } from '../common/errors.js';
import { normalizePhone } from './telnyx-masked-calling.js';

export async function sendTelnyxSms(to, text) {
  const destination = normalizePhone(to);
  if (!destination || typeof text !== 'string' || !text.trim() || text.length > 320)
    throw new AppError(422, 'INVALID_SMS', 'A valid recipient and message are required');
  if (!env.TELNYX_API_KEY || !env.TELNYX_MESSAGING_PROFILE_ID)
    throw new AppError(503, 'TELNYX_SMS_NOT_CONFIGURED', 'Telnyx messaging profile is not configured');
  const sender = env.TELNYX_SMS_SENDER;
  if (!/^[A-Za-z0-9]{1,11}$/.test(sender) || !/[A-Za-z]/.test(sender))
    throw new AppError(503, 'TELNYX_SMS_SENDER_INVALID', 'Telnyx SMS sender ID is invalid');
  let response;
  try {
    response = await fetch('https://api.telnyx.com/v2/messages', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.TELNYX_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: sender, to: destination, text, messaging_profile_id: env.TELNYX_MESSAGING_PROFILE_ID }),
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    throw new AppError(502, 'TELNYX_SMS_UNAVAILABLE', 'Telnyx messaging connection failed');
  }
  if (!response.ok) {
    // Do not expose provider response bodies, which may contain phone numbers.
    throw new AppError(502, 'TELNYX_SMS_PROVIDER_ERROR', `Telnyx SMS request failed (HTTP ${response.status})`);
  }
  const result = await response.json();
  return { id: result?.data?.id ?? null, status: result?.data?.to?.[0]?.status ?? 'accepted' };
}
