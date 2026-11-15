import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../common/async-handler.js';
import { requireAuth, requireRoles } from '../common/auth.js';
import { validate } from '../common/validate.js';
import { getReservationForAccess } from '../services/access.js';
import { listDriverExpenses, loadDriverExpense } from '../services/expense-review.js';
import { loadBookingView } from '../services/booking-view.js';
import { loadReservationPaymentBreakdown } from '../services/payment-breakdown.js';

const router=Router();
const filters=z.object({status:z.string().transform(s=>s.toUpperCase()).pipe(z.enum(['PENDING','SUBMITTED','APPROVED','REJECTED','REIMBURSED'])).optional(),
  reservationId:z.coerce.number().int().positive().optional(),assignmentId:z.coerce.number().int().positive().optional(),
  page:z.coerce.number().int().positive().max(100000).default(1),perPage:z.coerce.number().int().positive().max(100).default(20)});
const id=z.object({expenseId:z.coerce.number().int().positive()});
const bookingId=z.object({reservationId:z.coerce.number().int().positive()});
router.get('/chauffeur/expenses/status',requireAuth,requireRoles(3),validate(filters,'query'),asyncHandler(async(req,res)=>{
  res.set('Cache-Control','no-store');res.json(await listDriverExpenses(req.query,req.auth.driverId));
}));
router.get('/operations/expenses',requireAuth,requireRoles(1,2),validate(filters,'query'),asyncHandler(async(req,res)=>{
  res.set('Cache-Control','no-store');res.json(await listDriverExpenses(req.query));
}));
router.get('/operations/expenses/:expenseId',requireAuth,requireRoles(1,2),validate(id,'params'),asyncHandler(async(req,res)=>{
  res.set('Cache-Control','no-store');res.json(await loadDriverExpense(req.params.expenseId));
}));
router.get('/bookings/:reservationId/additional-charges',requireAuth,requireRoles(1,2,4,5),validate(bookingId,'params'),asyncHandler(async(req,res)=>{
  await getReservationForAccess(req.auth,req.params.reservationId);
  res.set('Cache-Control','no-store');res.json(await loadReservationPaymentBreakdown(req.params.reservationId));
}));
router.get('/operations/bookings/:reservationId',requireAuth,requireRoles(1,2),validate(bookingId,'params'),asyncHandler(async(req,res)=>{
  await getReservationForAccess(req.auth,req.params.reservationId);
  const breakdown=await loadReservationPaymentBreakdown(req.params.reservationId);
  const [booking,expenses]=await Promise.all([loadBookingView(req.params.reservationId),listDriverExpenses({reservationId:req.params.reservationId})]);
  res.set('Cache-Control','no-store');res.json({...booking,paymentBreakdown:breakdown,expenses});
}));
export default router;
