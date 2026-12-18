import mobileEnhancementsRouter from './modules/mobile-enhancements.js';
import bookingFinanceRouter from './modules/booking-finance.js';
import compression from 'compression';
import cors from 'cors';
import express from 'express';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import morgan from 'morgan';
import swaggerUi from 'swagger-ui-express';
import { readFileSync } from 'node:fs';
import { fileURLToPath, URL } from 'node:url';
import { env } from './config/env.js';
import authRouter from './modules/auth.js';
import catalogRouter from './modules/catalog.js';
import bookingRouter from './modules/bookings.js';
import clientRouter from './modules/client.js';
import agentRouter from './modules/agency-agent.js';
import agentBookingsRouter from './modules/agent-bookings.js';
import chauffeurRouter from './modules/chauffeur.js';
import communicationRouter from './modules/communication.js';
import telnyxWebhookRouter from './modules/telnyx-webhook.js';
import paymentRouter from './modules/payments.js';
import operationsRouter from './modules/operations.js';
import notificationRouter from './modules/notifications.js';
import documentRouter from './modules/documents.js';
import { errorHandler, notFoundHandler } from './middleware/error-handler.js';
import { createApiAuditMiddleware } from './middleware/api-audit.js';
import { enqueueApiAuditLog } from './services/api-audit-log.js';

const openapi = JSON.parse(readFileSync(new URL('../docs/openapi.json', import.meta.url), 'utf8'));
Object.assign(openapi.paths,JSON.parse(readFileSync(new URL('../docs/agent-bookings-openapi.json',import.meta.url),'utf8')).paths);
const operationsAddon=JSON.parse(readFileSync(new URL('../docs/operations-workspace-openapi.json',import.meta.url),'utf8'));
Object.assign(openapi.paths,operationsAddon.paths);
Object.assign(openapi.paths,JSON.parse(readFileSync(new URL('../docs/mobile-enhancements-openapi.json',import.meta.url),'utf8')).paths);
for(const [path,methods] of Object.entries(JSON.parse(readFileSync(new URL('../docs/booking-finance-openapi.json',import.meta.url),'utf8')).paths))
  openapi.paths[path]={...openapi.paths[path],...methods};
openapi.components.schemas.BookingDetails.properties.insuranceType={type:'string',enum:['NONE','HALF','FULL','BOTH']};
openapi.components.schemas.BookingDetails.required=openapi.components.schemas.BookingDetails.required.filter(x=>x!=='vehicleClassId');
openapi.components.schemas.BookingDetails.properties.vehicleClassId.description='Optional default class for all journey legs';
openapi.components.schemas.BookingLeg.properties.vehicleClassId={type:'integer',description:'Class for this journey; overrides the default'};
openapi.components.schemas.BookingLeg.properties.vehicleId={type:'integer',description:'Optional available physical vehicle for this journey'};
openapi.components.schemas.BookingLeg.properties.passengerCount={type:'integer',minimum:1,maximum:50,description:'Passengers on this journey; defaults to passenger.count'};
openapi.components.schemas.BookingLeg.properties.luggageCount={type:'integer',minimum:0,maximum:100,description:'Bags on this journey; defaults to passenger.luggageCount'};
openapi.components.schemas.BookingLeg.properties.options={type:'array',maxItems:50,description:'Extras for this journey; [] means none and omission inherits optional draft defaults',items:{type:'object',required:['optionId'],properties:{optionId:{type:'integer'},quantity:{type:'integer',minimum:1,maximum:20,default:1}}}};
openapi.components.schemas.BookingLeg.properties.insuranceType={type:'string',enum:['NONE','HALF','FULL','BOTH'],description:'Coverage for this journey; overrides optional draft default'};
openapi.components.schemas.BookingDetails.properties.options.description='Optional default extras for journeys that omit options';
openapi.paths['/bookings/drafts/{draftId}/checkout'].post.requestBody.content['application/json'].schema.properties.paymentOption.enum=['PAY_NOW'];
openapi.paths['/bookings/drafts/{draftId}/checkout'].post.description='One draft may contain several same-service journeys. Checkout creates one reservation with a detail per leg and one PAY_NOW payment for the combined quote. Verified Datatrans settlement confirms it; PAY_LATER is rejected.';
openapi.paths['/payments/webhook'].post.parameters=[{name:'Datatrans-Signature',in:'header',required:true,schema:{type:'string'}}];
const publicDirectory = fileURLToPath(new URL('../public', import.meta.url));
const resetPasswordPage = fileURLToPath(new URL('../public/reset-password.html', import.meta.url));
const androidAssetLinks = fileURLToPath(new URL('../public/.well-known/assetlinks.json', import.meta.url));
const app = express();

// DigitalOcean App Platform forwards public requests through one trusted proxy hop. This lets
// Express and express-rate-limit use the real client IP from X-Forwarded-For.
app.set('trust proxy', 1);
app.disable('x-powered-by');
// Register before body parsers and routers: captures 401/422/429/500/304 without
// affecting request bodies, Datatrans/Telnyx raw signatures, or normal responses.
if (env.API_AUDIT_LOG_ENABLED) {
  app.use(
    createApiAuditMiddleware({
      enqueue: enqueueApiAuditLog,
      apiPrefix: env.API_PREFIX,
      maxPayloadBytes: env.API_AUDIT_LOG_MAX_BODY_BYTES,
    }),
  );
}
app.use(helmet({ crossOriginResourcePolicy: { policy: 'same-site' } }));
app.use(cors({ origin: env.corsOrigins, credentials: true }));
app.use(compression());
app.use(
  express.json({
    limit: '1mb',
    verify: (request, _response, buffer) => {
      const routePath = request.originalUrl.split('?')[0].replace(/\/+$/, '');
      if (
        routePath.endsWith('/payments/webhook') ||
        routePath.endsWith('/communication/telnyx/webhook')
      )
        request.rawBody = buffer;
    },
  }),
);
app.use(express.urlencoded({ extended: false, limit: '1mb' }));
// Android fetches this from the origin root during App Links verification.
// Keep it public and outside the API prefix; a redirect or authentication breaks verification.
app.get('/.well-known/assetlinks.json', (_request, response) => {
  response.type('application/json').sendFile(androidAssetLinks, { dotfiles: 'allow' });
});
// The Android app claims this URL. If it opens in a browser, leave payment
// reconciliation to the signed webhook or authenticated status polling.
app.get('/datatrans/callback', (_request, response) => {
  response.set('Cache-Control', 'no-store');
  response.type('html').send('<!doctype html><html lang="en"><meta charset="utf-8"><title>Drive Luxury payment</title><p>Return to the Drive Luxury app to check your payment status.</p></html>');
});
morgan.token('url',request=>{const value=request.originalUrl||request.url;
  const path=value.split('?')[0];
  return path==='/reset-password'||/\/agent\/(?:bookings|quotes|shared-booking)(?:\/|$)/.test(path)?path:value;});
app.use(morgan(env.NODE_ENV === 'production' ? 'combined' : 'dev'));
app.use(rateLimit({ windowMs: 60_000, limit: 300, standardHeaders: true, legacyHeaders: false }));

app.get('/health', (_request, response) => response.json({ status: 'ok', version: '2.8.0' }));
app.use(
  '/reset-assets',
  express.static(publicDirectory, {
    dotfiles: 'deny',
    index: false,
    maxAge: env.NODE_ENV === 'production' ? '1d' : 0,
  }),
);
app.get('/reset-password', (_request, response) => {
  response.set({
    'Cache-Control': 'no-store',
    Pragma: 'no-cache',
    'Referrer-Policy': 'no-referrer',
  });
  response.sendFile(resetPasswordPage);
});
app.use('/docs', swaggerUi.serve, swaggerUi.setup(openapi));
app.get('/openapi.json', (_request, response) => response.json(openapi));

app.use(`${env.API_PREFIX}/auth`, rateLimit({ windowMs: 15 * 60_000, limit: 50 }), authRouter);
app.use(`${env.API_PREFIX}/catalog`, catalogRouter);
app.use(`${env.API_PREFIX}/bookings`, bookingRouter);
app.use(`${env.API_PREFIX}/client`, clientRouter);
app.use(`${env.API_PREFIX}/agent`, agentBookingsRouter);
app.use(`${env.API_PREFIX}/agent`, agentRouter);
app.use(`${env.API_PREFIX}/chauffeur`, chauffeurRouter);
app.use(`${env.API_PREFIX}/communication/telnyx`, telnyxWebhookRouter);
app.use('/communication/telnyx', telnyxWebhookRouter);
app.use(`${env.API_PREFIX}/communication`, communicationRouter);
app.use(`${env.API_PREFIX}/payments`, paymentRouter);
app.use(`${env.API_PREFIX}/operations`, operationsRouter);
app.use(`${env.API_PREFIX}/notifications`, notificationRouter);
app.use(`${env.API_PREFIX}/documents`, documentRouter);

app.use(`${env.API_PREFIX}`,mobileEnhancementsRouter);
app.use(`${env.API_PREFIX}`,bookingFinanceRouter);

app.use(notFoundHandler);
app.use(errorHandler);

export default app;
