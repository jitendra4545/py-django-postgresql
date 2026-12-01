import 'dotenv/config';
import { sendTelnyxSms } from '../src/services/telnyx-messaging.js';

const [recipient, confirmation] = process.argv.slice(2);
if (!recipient || confirmation !== '--send') {
  console.error('Usage: node scripts/send-telnyx-test-sms.mjs +<country-code-and-number> --send');
  process.exitCode = 2;
} else {
  try {
    const result = await sendTelnyxSms(recipient, 'DriveLuxury SMS delivery test.');
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(error.code ?? 'TELNYX_SMS_ERROR', error.message);
    process.exitCode = 1;
  }
}
