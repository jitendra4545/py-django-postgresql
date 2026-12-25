import { nativeServiceCodeSql, nativeLifecycleSql } from '../services/legacy-reservation-adapter.js';
import rateLimit from 'express-rate-limit';
import { notFound } from '../common/errors.js';
import { positiveId } from '../services/agent-booking-policy.js';
import { loadClientBooking, agentRoutePreview, getClientBookingHeader, loadAgentActivity, clientActivity } from '../services/agent-booking-view.js';
import { loadCustomerBookingDetails } from '../services/client-booking-details.js';
import { agentDocumentList, downloadAgentDocument, downloadAgentInvoice, confirmationPdf } from '../services/agent-booking-documents.js';
import { agentPaymentMethod } from '../services/agent-payment-method.js';
import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../common/async-handler.js';
import { requireAuth, requireRoles } from '../common/auth.js';
import { validate } from '../common/validate.js';
import { ROLES } from '../config/constants.js';
import { one, query, transaction } from '../db/pool.js';
import { getReservationForAccess } from '../services/access.js';
import { loadBookingView } from '../services/booking-view.js';
import { updateProfileTable } from '../services/profile-updates.js';
import { loadTrackingView } from '../services/tracking.js';

const router = Router();
router.use(requireAuth, requireRoles(ROLES.CLIENT));

const loadClientProfile = (customerId) =>
  one(
    `SELECT c.id,c.title,c.full_name AS fullName,c.last_name AS lastName,
            COALESCE(c.email,u.email) AS email,c.phone_no AS phone,
            c.date_of_birth AS dateOfBirth,c.country_id AS countryId,c.city,c.state,
            c.zip_code AS zipCode,c.address_one AS addressOne,c.address_two AS addressTwo,
            COALESCE(c.photo,u.photo) AS photo,u.lang AS language
       FROM customers c JOIN users u ON u.id=c.user_id
      WHERE c.id=? AND c.deleted_at IS NULL`,
    [customerId],
  );

router.get(
  '/dashboard',
  asyncHandler(async (request, response) => {
    const [upcoming, active, recent] = await Promise.all([
      query(
        `SELECT r.id, r.reservation_no AS reservationNo, ${nativeServiceCodeSql()} AS serviceCode,
              ${nativeLifecycleSql()} AS status, MIN(rd.pick_up_date) AS serviceDate
         FROM reservations r JOIN reservations arm ON arm.id=r.id
         JOIN reservation_details rd ON rd.reservation_id=r.id AND rd.status=1 AND COALESCE(rd.is_extra_service,0)=0 AND rd.deleted_at IS NULL
        WHERE r.customer_id=? AND r.deleted_at IS NULL AND rd.pick_up_date >= CURRENT_DATE
          AND ${nativeLifecycleSql()} NOT IN ('COMPLETED','CANCELLED')
        GROUP BY r.id ORDER BY serviceDate LIMIT 5`,
        [request.auth.customerId],
      ),
      one(
        `SELECT r.id, r.reservation_no AS reservationNo, ${nativeServiceCodeSql()} AS serviceCode,
              ${nativeLifecycleSql()} AS status
         FROM reservations r JOIN reservations arm ON arm.id=r.id
        WHERE r.customer_id=? AND ${nativeLifecycleSql()} IN ('PREPARING','ON_THE_WAY','ARRIVED','WAITING','PASSENGER_ONBOARD','IN_SERVICE','AT_STOP','DROPOFF_REACHED')
        ORDER BY r.updated_at DESC LIMIT 1`,
        [request.auth.customerId],
      ),
      query(
        `SELECT r.id, r.reservation_no AS reservationNo, ${nativeServiceCodeSql()} AS serviceCode,
              ${nativeLifecycleSql()} AS status
         FROM reservations r JOIN reservations arm ON arm.id=r.id
        WHERE r.customer_id=? AND ${nativeLifecycleSql()} IN ('COMPLETED','CANCELLED')
        ORDER BY r.updated_at DESC LIMIT 5`,
        [request.auth.customerId],
      ),
    ]);
    // The customer's unpaid and confirmed booking statuses must refresh promptly.
    response.set('Cache-Control', 'no-store');
    response.json({ activeBooking: active, upcomingBookings: upcoming, recentBookings: recent });
  }),
);

router.get(
  '/profile',
  asyncHandler(async (request, response) => {
    response.json(await loadClientProfile(request.auth.customerId));
  }),
);

router.patch(
  '/profile',
  validate(
    z
      .object({
        title: z.string().max(191).nullable().optional(),
        fullName: z.string().min(2).max(191).optional(),
        lastName: z.string().max(255).nullable().optional(),
        phone: z.string().min(6).max(30).optional(),
        dateOfBirth: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .nullable()
          .optional(),
        countryId: z.number().int().positive().nullable().optional(),
        city: z.string().max(191).nullable().optional(),
        state: z.string().max(191).nullable().optional(),
        zipCode: z.string().max(50).nullable().optional(),
        addressOne: z.string().max(191).nullable().optional(),
        addressTwo: z.string().max(191).nullable().optional(),
        language: z.string().min(2).max(10).optional(),
      })
      .refine((value) => Object.keys(value).length > 0, {
        message: 'At least one profile field is required',
      }),
  ),
  asyncHandler(async (request, response) => {
    const b = request.body;
    await transaction(async (connection) => {
      await updateProfileTable(connection, 'customers', request.auth.customerId, b, {
        title: 'title',
        fullName: 'full_name',
        lastName: 'last_name',
        phone: 'phone_no',
        dateOfBirth: 'date_of_birth',
        countryId: 'country_id',
        city: 'city',
        state: 'state',
        zipCode: 'zip_code',
        addressOne: 'address_one',
        addressTwo: 'address_two',
      });
      await updateProfileTable(connection, 'users', request.auth.userId, b, {
        fullName: 'full_name',
        language: 'lang',
      });
    });
    response.json({
      message: 'Profile updated',
      profile: await loadClientProfile(request.auth.customerId),
    });
  }),
);

router.get(
  '/bookings/:reservationId/tracking',
  asyncHandler(async (request, response) => {
    await getReservationForAccess(request.auth, request.params.reservationId);
    response.json(await loadTrackingView(request.params.reservationId));
  }),
);

router.get(
  '/bookings/:reservationId/receipt',
  asyncHandler(async (request, response) => {
    await getReservationForAccess(request.auth, request.params.reservationId);
    const booking = await loadBookingView(request.params.reservationId);
    response.json({
      reservationNo: booking.reservationNo,
      currency: booking.currency,
      costs: booking.costs,
      payments: booking.payments,
    });
  }),
);

// Every route uses the router's CLIENT-only authentication and a fresh
// owner-scoped header before reading any journey, payment or private document.
const detailRate=rateLimit({windowMs:60_000,limit:10,standardHeaders:true,legacyHeaders:false});
const privateResponse=(_req,res,next)=>{res.set({'Cache-Control':'private, no-store','Referrer-Policy':'no-referrer'});next();};
const idOf=req=>positiveId(req.params.reservationId);
router.get('/bookings/:reservationId/activity',privateResponse,asyncHandler(async(req,res)=>{
  const id=idOf(req);
  await getClientBookingHeader(req.auth,id);
  res.json({items:clientActivity(await loadAgentActivity(id)),limitPerSource:1000});
}));
router.get('/bookings/:reservationId/journeys/:journeyId/route',privateResponse,detailRate,asyncHandler(async(req,res)=>{
  const view=await loadClientBooking(req.auth,idOf(req));
  const journey=view.journeys.find(j=>Number(j.id)===positiveId(req.params.journeyId));
  if(!journey)throw notFound('Journey not found');
  res.json(await agentRoutePreview(journey));
}));
router.get('/bookings/:reservationId/payment-method',privateResponse,detailRate,asyncHandler(async(req,res)=>{
  res.json(await agentPaymentMethod(req.auth,idOf(req)));
}));
router.get('/bookings/:reservationId/documents',privateResponse,asyncHandler(async(req,res)=>{
  res.json(await agentDocumentList(req.auth,idOf(req)));
}));
router.get('/bookings/:reservationId/documents/:documentId/download',privateResponse,asyncHandler(async(req,res)=>{
  return downloadAgentDocument(req.auth,idOf(req),positiveId(req.params.documentId),res);
}));
router.get('/bookings/:reservationId/confirmation',privateResponse,asyncHandler(async(req,res)=>{
  const view=await loadCustomerBookingDetails(req.auth,idOf(req));
  res.set({'Content-Type':'application/pdf','Content-Disposition':`attachment; filename="booking-${view.id}-confirmation.pdf"`}).send(confirmationPdf(view));
}));
router.get('/bookings/:reservationId/invoices/:invoiceId/download',privateResponse,asyncHandler(async(req,res)=>{
  return downloadAgentInvoice(req.auth,idOf(req),positiveId(req.params.invoiceId),res);
}));
export default router;
