import {env} from '../src/config/env.js';
import {verifyEmailTransport} from '../src/services/email.js';
try {
  const reset=new URL(env.PASSWORD_RESET_URL,env.APP_URL);
  if(!['http:','https:'].includes(reset.protocol))throw Error('PASSWORD_RESET_URL must open an HTTP or HTTPS reset page');
  if(env.NODE_ENV==='production'&&(reset.protocol!=='https:'||['localhost','127.0.0.1'].includes(reset.hostname)))
    throw Error('Use the public HTTPS backend /reset-password URL in production');
  await verifyEmailTransport();
  console.log('SMTP connection and authentication passed. No email was sent.');
  console.log('Reset page:',reset.origin+reset.pathname);
} catch(error) {
  console.error('Password reset email check failed:',error.code??error.message);
  process.exitCode=1;
}
