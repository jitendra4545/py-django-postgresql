import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { fileURLToPath } from 'node:url';
import { asyncHandler } from '../common/async-handler.js';
import { requireAuth,requireRoles } from '../common/auth.js';
import { validate } from '../common/validate.js';
import { AppError, conflict, notFound, validationError } from '../common/errors.js';
import { ROLES } from '../config/constants.js';
import { env } from '../config/env.js';
import { query, transaction } from '../db/pool.js';
import { positiveId,rebookingDetails,issueShareToken,verifyShareToken,activeStatus } from '../services/agent-booking-policy.js';
import { listAgentBookings,getAgentBookingHeader,loadAgentBooking,loadAgentActivity,agentRoutePreview } from '../services/agent-booking-view.js';
import { agentDocumentList,downloadAgentDocument,confirmationPdf,downloadAgentInvoice } from '../services/agent-booking-documents.js';
import { listAgentQuotes,getAgentQuote } from '../services/agent-quotes.js';
import { detailsSchema } from './bookings.js';
import { agentPaymentMethod } from '../services/agent-payment-method.js';
import { loadTrackingView } from '../services/tracking.js';
import { sendTelnyxSms } from '../services/telnyx-messaging.js';
import { idempotent,storeIdempotencyResponse } from '../common/idempotency.js';

const router=Router();
const prefix=env.API_PREFIX.replace(/\/$/,'');
const pageFields={page:z.coerce.number().int().min(1).max(100000).default(1),perPage:z.coerce.number().int().min(1).max(100).default(20),search:z.string().trim().max(191).optional(),clientName:z.string().trim().max(191).optional(),serviceCode:z.enum(['TRANSFER','CHAUFFEUR','CAR_RENTAL','AIRPORT_VIP','CONCIERGE']).optional(),from:z.iso.date().optional(),to:z.iso.date().optional()};
const dateOrder=x=>!x.from||!x.to||x.from<=x.to;
const bookingFilters=z.object({...pageFields,bookingNumber:z.string().trim().max(191).optional(),status:z.string().regex(/^[A-Z_]{1,40}$/).optional(),paymentStatus:z.enum(['PAID','PARTIALLY_PAID','UNPAID','REVIEW_REQUIRED','NO_PAYMENT_REQUIRED','UNKNOWN']).optional()}).refine(dateOrder,{message:'from must not follow to'});
const quoteFilters=z.object({...pageFields,quoteNumber:z.string().trim().max(191).optional(),status:z.enum(['ACTIVE','EXPIRED','SUPERSEDED','CONVERTED','CANCELLED']).optional()}).refine(dateOrder,{message:'from must not follow to'});
const schedules=z.object({journeys:z.array(z.object({startAt:z.iso.datetime({offset:true}),endAt:z.iso.datetime({offset:true}).optional(),requestedHours:z.number().int().min(2).max(720).optional()})).min(1).max(20)});
const smsInput=z.object({journeyId:z.number().int().positive(),chauffeurId:z.number().int().positive().optional()});
const rate=rateLimit({windowMs:60_000,limit:10,standardHeaders:true,legacyHeaders:false});
const sharePage=fileURLToPath(new URL('../../public/agent-shared-booking.html',import.meta.url));
const shareScript=fileURLToPath(new URL('../../public/agent-shared-booking.js',import.meta.url));
const privateHeaders=(_req,res,next)=>{res.set({'Cache-Control':'private, no-store','Referrer-Policy':'no-referrer'});next();};
const pdfResponse=(response,buffer,name)=>response.set({'Content-Type':'application/pdf','Content-Disposition':`attachment; filename="${name}"`}).send(buffer);
const scopedId=request=>positiveId(request.params.reservationId);
const fetchView=request=>loadAgentBooking(request.auth,scopedId(request));
// Public capability is intentionally limited to an itinerary. Token lives in a
// URL fragment (not an HTTP request target) and is redeemed via a POST body.
router.get('/shared-booking',privateHeaders,(_request,response)=>response.sendFile(sharePage));
router.get('/shared-booking.js',privateHeaders,(_request,response)=>response.type('application/javascript').sendFile(shareScript));
router.post('/shared-booking/redeem',privateHeaders,rate,validate(z.object({token:z.string().min(10).max(1024)})),asyncHandler(async(request,response)=>{
  const claims=verifyShareToken(request.body.token,env.JWT_ACCESS_SECRET);
  const auth={agencyId:claims.agencyId,agentId:claims.agentId,userId:claims.userId,role:ROLES.AGENCY_AGENT};
  // Recheck issuing agent, current assignment, customer and agency. Do not
  // use the bearer token as a login credential or expose other booking APIs.
  const view=await loadAgentBooking(auth,claims.reservationId);
  response.json({reservationNo:view.reservationNo,serviceCode:view.serviceCode,serviceCodes:view.serviceCodes,isMixedService:view.isMixedService,status:view.status,journeys:view.journeys.map(j=>({sequenceNo:j.sequenceNo,serviceCode:j.serviceCode,pickup:j.pickup?{address:j.pickup.address,date:j.pickup.date,time:j.pickup.time,timezone:j.pickup.timezone}:null,dropoff:j.dropoff?{address:j.dropoff.address,date:j.dropoff.date,time:j.dropoff.time,timezone:j.dropoff.timezone}:null,vehicleCategory:j.vehicle?.category??null})),expiresAt:new Date(claims.exp*1000).toISOString()});
}));
// Only these new namespaces are intercepted; all pre-existing agent, client,
// chauffeur, payment and operations routes remain unchanged.
router.use(['/bookings','/quotes'],privateHeaders,requireAuth,requireRoles(ROLES.AGENCY_AGENT));
router.get('/bookings',validate(bookingFilters,'query'),asyncHandler(async(request,response)=>response.json(await listAgentBookings(request.auth,request.query))));
router.get('/bookings/:reservationId',asyncHandler(async(request,response)=>{
  const view=await fetchView(request);
  const documents=await agentDocumentList(request.auth,view.id);
  view.documents={...documents,confirmationAvailable:view.actions.canDownloadConfirmation,invoiceAvailable:documents.invoices.some(i=>i.downloadAvailable)};
  view.actions.canDownloadInvoice=view.documents.invoiceAvailable;
  for(const d of view.rentalDrivers)d.documents=documents.items.filter(x=>x.driverIndex===d.index);
  response.json(view);
}));
router.get('/bookings/:reservationId/payment-method',rate,asyncHandler(async(request,response)=>response.json(await agentPaymentMethod(request.auth,scopedId(request)))));
router.get('/bookings/:reservationId/tracking',asyncHandler(async(request,response)=>{const id=scopedId(request);const booking=await getAgentBookingHeader(request.auth,id);if(!activeStatus(booking.status))return response.json({assignment:null,assignments:[],location:null,locationIsStale:true,timeline:[],status:booking.status});response.json(await loadTrackingView(id));}));
router.get('/bookings/:reservationId/activity',asyncHandler(async(request,response)=>{const id=scopedId(request);await getAgentBookingHeader(request.auth,id);response.json({items:await loadAgentActivity(id),limitPerSource:1000});}));
router.get('/bookings/:reservationId/journeys/:journeyId/route',rate,asyncHandler(async(request,response)=>{const view=await fetchView(request);const journey=view.journeys.find(j=>Number(j.id)===positiveId(request.params.journeyId));if(!journey)throw notFound('Journey not found');response.json(await agentRoutePreview(journey));}));
router.get('/bookings/:reservationId/documents',asyncHandler(async(request,response)=>response.json(await agentDocumentList(request.auth,scopedId(request)))));
router.get('/bookings/:reservationId/documents/:documentId/download',asyncHandler(async(request,response)=>downloadAgentDocument(request.auth,scopedId(request),positiveId(request.params.documentId),response)));
router.get('/bookings/:reservationId/confirmation',asyncHandler(async(request,response)=>{const view=await fetchView(request);return pdfResponse(response,confirmationPdf(view),`booking-${view.id}-confirmation.pdf`);}));
router.get('/bookings/:reservationId/invoices/:invoiceId/download',asyncHandler(async(request,response)=>{const id=scopedId(request),invoice=positiveId(request.params.invoiceId);return downloadAgentInvoice(request.auth,id,invoice,response);}));
async function copyBooking(request,response,reverse){
  const view=await fetchView(request),candidate=rebookingDetails(view,request.body.journeys,reverse);
  const parsed=detailsSchema.safeParse(candidate);if(!parsed.success)throw validationError(parsed.error.flatten());
  const details=parsed.data;
  // Draft is intentionally editable, unquoted and unassigned. The existing
  // PUT details -> POST quote -> PAY_NOW checkout flow remains authoritative.
  const result=await query(`INSERT INTO app_booking_drafts (created_by_user_id,created_by_agent_id,customer_id,agency_id,service_code,status,details,revision,expires_at,created_at,updated_at) VALUES (?,?,?,?,?,'READY',?,1,DATE_ADD(NOW(),INTERVAL 24 HOUR),NOW(),NOW())`,[request.auth.userId,request.auth.agentId,view.customer.id,request.auth.agencyId,view.serviceCode,JSON.stringify(details)]);
  response.status(201).json({id:result.insertId,draftId:result.insertId,status:'READY',serviceCode:view.serviceCode,details,requiresFreshQuote:true,requiresPassengerReview:true,requiresInsuranceReview:view.serviceCode==='CAR_RENTAL',next:{edit:`/bookings/drafts/${result.insertId}/details`,quote:`/bookings/drafts/${result.insertId}/quote`,checkout:`/bookings/drafts/${result.insertId}/checkout`}});
}
router.post('/bookings/:reservationId/rebook',validate(schedules),asyncHandler((req,res)=>copyBooking(req,res,false)));
router.post('/bookings/:reservationId/book-return',validate(schedules),asyncHandler((req,res)=>copyBooking(req,res,true)));
router.post('/bookings/:reservationId/share',rate,asyncHandler(async(request,response)=>{
  const view=await fetchView(request);if(!view.actions.canShare)throw conflict('There are no shareable journeys');
  let origin;try{const configured=env.AGENT_SHARE_BASE_URL||env.APP_URL;const u=new URL(configured);if(!['https:','http:'].includes(u.protocol)||u.username||u.password||u.pathname!=='/'||u.search||u.hash||(env.NODE_ENV==='production'&&u.protocol!=='https:'))throw Error();origin=u.origin;}catch{throw new AppError(503,'AGENT_SHARE_URL_NOT_CONFIGURED','Configure the public backend origin for sharing');}
  const token=issueShareToken({reservationId:view.id,userId:request.auth.userId,agentId:request.auth.agentId,agencyId:request.auth.agencyId},env.JWT_ACCESS_SECRET);
  response.json({shareUrl:`${origin}${prefix}/agent/shared-booking#${token}`,expiresInSeconds:3600,scope:'ITINERARY_ONLY'});
}));
// Authorize before the existing idempotency middleware is consulted. A replay
// must not bypass revoked access. Dedup scope includes reservation and journey.
const smsAuthorize=asyncHandler(async(req,res,next)=>{const view=await fetchView(req);if(!activeStatus(view.status))throw conflict('The booking is not active');const j=view.journeys.find(x=>Number(x.id)===req.body.journeyId);if(!j||!activeStatus(j.status)||!j.passenger.phone)throw conflict('Active journey and recorded passenger phone are required');const chauffeur=req.body.chauffeurId?j.chauffeurs.find(x=>Number(x.id)===req.body.chauffeurId):j.chauffeurs[0];if(!chauffeur)throw conflict('No assigned chauffeur is available');req.agentSms={view,j,chauffeur};next();});
const smsIdempotent=(req,res,next)=>{const key=req.get('Idempotency-Key');if(!key||key.length>120||!/^[A-Za-z0-9_.:-]+$/.test(key))return next(new AppError(400,'IDEMPOTENCY_KEY_REQUIRED','A valid Idempotency-Key is required'));return Promise.resolve(idempotent(`agent-sms:${req.params.reservationId}:${req.body.journeyId}`)(req,res,next)).catch(next);};
router.post('/bookings/:reservationId/send-chauffeur-details',rate,validate(smsInput),smsAuthorize,smsIdempotent,asyncHandler(async(request,response)=>{
  const {view,j,chauffeur}=request.agentSms;
  const message=[`Drive Luxury ${view.reservationNo}: Your chauffeur is ${chauffeur.fullName}.`,chauffeur.phone?`Phone: ${chauffeur.phone}.`:null,j.vehicle?.model?`Vehicle: ${j.vehicle.model}.`:null,j.vehicle?.registrationNumber?`Plate: ${j.vehicle.registrationNumber}.`:null].filter(Boolean).join(' ').slice(0,320);
  // Reservation-row lock serializes cooldown reservations across API instances.
  // Record attempt before sending to prevent uncertain network outcomes from
  // causing automatic duplicate messages. No phone or message is stored.
  const attempt=await transaction(async connection=>{
    const [locked]=await connection.execute('SELECT id FROM reservations WHERE id=? AND deleted_at IS NULL FOR UPDATE',[view.id]);if(!locked.length)throw notFound('Booking not found');
    const [recent]=await connection.execute("SELECT id FROM activity_logs WHERE subject_type='Reservation' AND subject_id=? AND feature_name='agent_chauffeur_sms' AND features_id=? AND created_at>DATE_SUB(NOW(),INTERVAL 2 MINUTE) LIMIT 1",[view.id,j.id]);
    if(recent.length)throw new AppError(429,'SMS_COOLDOWN','A chauffeur SMS was recently attempted for this journey');
    const [log]=await connection.execute("INSERT INTO activity_logs(subject_type,subject_id,feature_name,features_id,action,description,user_id,created_at) VALUES ('Reservation',?,'agent_chauffeur_sms',?,'SMS_ATTEMPTED','Chauffeur details SMS requested',?,NOW())",[view.id,j.id,request.auth.userId]);return log.insertId;
  });
  try{const result=await sendTelnyxSms(j.passenger.phone,message);const body={messageId:result.id,status:result.status,journeyId:j.id};await query("UPDATE activity_logs SET action='SMS_ACCEPTED' WHERE id=?",[attempt]);await storeIdempotencyResponse(request,202,body);response.status(202).json(body);}catch(error){await query("UPDATE activity_logs SET action='SMS_UNCONFIRMED' WHERE id=?",[attempt]).catch(()=>{});throw error;}
}));
router.get('/quotes',validate(quoteFilters,'query'),asyncHandler(async(request,response)=>response.json(await listAgentQuotes(request.auth,request.query))));
router.get('/quotes/:quoteId',asyncHandler(async(request,response)=>response.json(await getAgentQuote(request.auth,positiveId(request.params.quoteId)))));
export default router;
