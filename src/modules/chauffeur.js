import { nativeJourneyServiceCodeSql } from '../services/journey-service-policy.js';
import { ensureNativeAssignmentIdentity } from '../services/native-assignment-identity.js';
import { NATIVE_DOCUMENTS } from '../services/legacy-read-adapters.js';
import { syncClientAssignments } from '../services/client-assignment-sync.js';
import { recordBookingStatusEvent } from '../services/mobile-status-events.js';
import { OPEN_ASSIGNMENT_SQL, STARTED_ASSIGNMENT_SQL, nextAllowedStatuses, calculateJourneyStatus, updateBookingJourneyAggregate } from '../services/journey-status.js';
import { addMobileDriverExpense } from '../services/mobile-driver-expenses.js';
import { Router } from 'express';
import { MOBILE_DRIVER_ASSIGNMENTS } from '../services/driver-assignment-storage.js';
import { z } from 'zod';
import { asyncHandler } from '../common/async-handler.js';
import { requireAuth, requireRoles } from '../common/auth.js';
import { AppError, conflict, notFound } from '../common/errors.js';
import { pageResponse, pagination } from '../common/pagination.js';
import { assertAssignmentTransition } from '../common/state-machine.js';
import { validate } from '../common/validate.js';
import { ROLES, TERMINAL_ASSIGNMENT_STATUSES } from '../config/constants.js';
import { one, query, transaction } from '../db/pool.js';
import { notifyBookingAudienceBestEffort as notifyBookingAudience } from '../services/notifications.js';
import { updateProfileTable } from '../services/profile-updates.js';
import { emitToUser } from '../services/realtime.js';
import { env } from '../config/env.js';
import { locationIntervalDecision } from '../services/tracking.js';

const router = Router();
router.use(requireAuth, requireRoles(ROLES.CHAUFFEUR));
router.use(async (req,res,next)=>{try{await syncClientAssignments({driverId:req.auth.driverId});next();}catch(e){next(e);}});

const assignmentFor = async (auth, assignmentId, connection = null, lock = false) => {
  const executor = connection ?? {
    execute: (sql, params) => query(sql, params).then((rows) => [rows]),
  };
  // Parent first: serialize status writes across assignments of the same reservation.
  if(lock){
    const [parents]=await executor.execute(`SELECT r.id FROM reservations r
      JOIN reservation_drivers rd ON rd.reservation_id=r.id
      JOIN app_mobile_assignment_ids a ON a.reservation_driver_id=rd.id
      WHERE a.id=? AND a.driver_id=? FOR UPDATE`,[assignmentId,auth.driverId]);
    if(!parents.length)throw notFound('Assignment not found');
  }
  const [rows] = await executor.execute(
    `SELECT ada.id AS id, ada.reservation_id,
            ada.reservation_details_id,
            ada.legacy_reservation_driver_id AS legacy_reservation_driver_id,
            ada.driver_id AS driver_id,
            ada.status AS status,
            ada.scheduled_start_at, ada.scheduled_end_at,
            ada.acknowledged_at, ada.declined_at, ada.decline_reason,
            ada.started_at, ada.completed_at, ada.assigned_by_user_id,
            ada.created_at, ada.updated_at,
            r.reservation_no, ${nativeJourneyServiceCodeSql('rd')} AS serviceCode, rd.pick_up_location, rd.drop_off_location,
            rd.pick_up_date, rd.pick_up_time, rd.drop_off_date, rd.drop_off_time,
            r.customer_id, c.full_name AS customer_name,
            rlm.pickup_details, rlm.dropoff_details, rlm.passenger_count, rlm.luggage_count,
            COALESCE((SELECT fn.flight_number FROM reservation_flight_numbers fn WHERE fn.reservation_details_id=rd.id ORDER BY fn.id DESC LIMIT 1),rlm.flight_number) AS flight_number
       FROM ${MOBILE_DRIVER_ASSIGNMENTS} ada
       JOIN reservations r ON r.id=ada.reservation_id
       JOIN reservation_details rd ON rd.id=ada.reservation_details_id
       JOIN reservation_details rlm ON rlm.id=rd.id
       JOIN customers c ON c.id=r.customer_id
      WHERE ada.id=? AND ada.driver_id=? ${lock ? 'FOR UPDATE' : ''}`,
    [assignmentId, auth.driverId],
  );
  if (!rows[0]) throw notFound('Assignment not found');
  return { ...rows[0], nextAllowedStatuses: nextAllowedStatuses(rows[0].status) };
};

const loadChauffeurProfile = (driverId) =>
  one(
    `SELECT d.id,d.title,d.full_name AS fullName,d.last_name AS lastName,
            u.email,d.phone,d.country_id AS countryId,d.city_id AS cityId,
            d.state,d.street,d.city,d.zip,d.address,
            COALESCE(d.photo,u.photo) AS photo,u.lang AS language
       FROM drivers d JOIN users u ON u.id=d.user_id
      WHERE d.id=? AND d.deleted_at IS NULL`,
    [driverId],
  );

router.get(
  '/profile',
  asyncHandler(async (request, response) => {
    response.json(await loadChauffeurProfile(request.auth.driverId));
  }),
);

router.patch(
  '/profile',
  validate(
    z
      .object({
        title: z.string().max(190).nullable().optional(),
        fullName: z.string().min(2).max(191).optional(),
        lastName: z.string().max(190).nullable().optional(),
        phone: z.string().min(6).max(191).nullable().optional(),
        countryId: z.number().int().positive().optional(),
        cityId: z.number().int().positive().nullable().optional(),
        state: z.string().max(191).nullable().optional(),
        street: z.string().max(190).nullable().optional(),
        city: z.string().max(191).nullable().optional(),
        zip: z.string().max(50).nullable().optional(),
        address: z.string().max(2000).nullable().optional(),
        language: z.string().min(2).max(10).optional(),
      })
      .refine((value) => Object.keys(value).length > 0, {
        message: 'At least one profile field is required',
      }),
  ),
  asyncHandler(async (request, response) => {
    await transaction(async (connection) => {
      await updateProfileTable(connection, 'drivers', request.auth.driverId, request.body, {
        title: 'title',
        fullName: 'full_name',
        lastName: 'last_name',
        phone: 'phone',
        countryId: 'country_id',
        cityId: 'city_id',
        state: 'state',
        street: 'street',
        city: 'city',
        zip: 'zip',
        address: 'address',
      });
      await updateProfileTable(connection, 'users', request.auth.userId, request.body, {
        fullName: 'full_name',
        language: 'lang',
      });
    });
    response.json({
      message: 'Profile updated',
      profile: await loadChauffeurProfile(request.auth.driverId),
    });
  }),
);

router.get(
  '/dashboard',
  asyncHandler(async (request, response) => {
    const [today, upcoming, summary] = await Promise.all([
      query(
        `SELECT ada.id,ada.reservation_id AS reservationId,ada.reservation_details_id AS journeyId,${nativeJourneyServiceCodeSql('rd')} AS serviceCode,ada.status,ada.scheduled_start_at AS scheduledStartAt,rd.pick_up_location AS pickupAddress,rd.drop_off_location AS dropoffAddress,c.full_name AS customerName FROM ${MOBILE_DRIVER_ASSIGNMENTS} ada JOIN reservation_details rd ON rd.id=ada.reservation_details_id JOIN reservations r ON r.id=ada.reservation_id JOIN customers c ON c.id=r.customer_id WHERE ada.driver_id=? AND (DATE(ada.scheduled_start_at)=CURRENT_DATE OR (DATE(ada.scheduled_start_at)<CURRENT_DATE AND ada.status IN ${OPEN_ASSIGNMENT_SQL}) OR ada.status IN ${STARTED_ASSIGNMENT_SQL}) AND ada.status NOT IN ('DECLINED','CANCELLED') ORDER BY ada.scheduled_start_at`,
        [request.auth.driverId],
      ),
      query(
        `SELECT ada.id,ada.reservation_id AS reservationId,ada.reservation_details_id AS journeyId,${nativeJourneyServiceCodeSql('rd')} AS serviceCode,ada.status,ada.scheduled_start_at AS scheduledStartAt,rd.pick_up_location AS pickupAddress FROM ${MOBILE_DRIVER_ASSIGNMENTS} ada JOIN reservation_details rd ON rd.id=ada.reservation_details_id JOIN reservations r ON r.id=ada.reservation_id WHERE ada.driver_id=? AND DATE(ada.scheduled_start_at)>CURRENT_DATE AND ada.status NOT IN ${STARTED_ASSIGNMENT_SQL} AND ada.status NOT IN ('DECLINED','CANCELLED') ORDER BY ada.scheduled_start_at LIMIT 10`,
        [request.auth.driverId],
      ),
      one(
        `SELECT COUNT(CASE WHEN status='COMPLETED' AND DATE(updated_at)=CURRENT_DATE THEN 1 END) AS completedToday,COUNT(CASE WHEN status IN ${OPEN_ASSIGNMENT_SQL} AND (DATE(scheduled_start_at)<=CURRENT_DATE OR status IN ${STARTED_ASSIGNMENT_SQL}) THEN 1 END) AS remainingToday FROM ${MOBILE_DRIVER_ASSIGNMENTS} mobile_assignment WHERE driver_id=?`,
        [request.auth.driverId],
      ),
    ]);
    // Also keep overdue unfinished jobs in the legacy today array for older apps.
    const ongoing = today.filter(item => nextAllowedStatuses(item.status).length > 0);
    response.set('Cache-Control', 'no-store');
    response.json({ today, upcoming, summary, ongoing });
  }),
);

router.get(
  '/assignments/:assignmentId',
  asyncHandler(async (request, response) => {
    response.set('Cache-Control', 'no-store');
    response.json(await assignmentFor(request.auth, request.params.assignmentId));
  }),
);

router.post(
  '/assignments/:assignmentId/acknowledge',
  asyncHandler(async (request, response) => {
    const assignment = await transaction(async (connection) => {
      const item = await assignmentFor(request.auth, request.params.assignmentId, connection, true);
      const changed = assertAssignmentTransition(item.status, 'ACKNOWLEDGED');
      if (changed) {
        await connection.execute(
          `UPDATE app_mobile_assignment_ids SET assignment_status='ACKNOWLEDGED',acknowledged_at=NOW(),updated_at=NOW() WHERE id=?`,
          [item.id],
        );
        await recordBookingStatusEvent(connection, {
          reservationId: item.reservation_id,
          reservationDetailsId: item.reservation_details_id,
          assignmentId: item.id,
          status: 'ACKNOWLEDGED',
          actorUserId: request.auth.userId,
        });
      }
      return item;
    });
    response.json({ id: assignment.id, status: 'ACKNOWLEDGED' });
  }),
);

router.post(
  '/assignments/:assignmentId/decline',
  validate(z.object({ reason: z.string().min(5).max(1000) })),
  asyncHandler(async (request, response) => {
    const assignment = await transaction(async (connection) => {
      const item = await assignmentFor(request.auth, request.params.assignmentId, connection, true);
      assertAssignmentTransition(item.status, 'DECLINED');
      await connection.execute(
        `UPDATE app_mobile_assignment_ids SET assignment_status='DECLINED',declined_at=NOW(),decline_reason=?,updated_at=NOW() WHERE id=?`,
        [request.body.reason, item.id],
      );
      await recordBookingStatusEvent(connection, {
        reservationId: item.reservation_id,
        reservationDetailsId: item.reservation_details_id,
        assignmentId: item.id,
        status: 'DECLINED',
        actorUserId: request.auth.userId,
        note: request.body.reason,
      });
      return item;
    });
    response.json({ id: assignment.id, status: 'DECLINED' });
  }),
);

router.post(
  '/assignments/:assignmentId/status',
  validate(
    z.object({
      status: z.enum([
        'PREPARING',
        'ON_THE_WAY',
        'ARRIVED',
        'WAITING',
        'PASSENGER_ONBOARD',
        'IN_SERVICE',
        'AT_STOP',
        'DROPOFF_REACHED',
        'COMPLETED',
        'NO_SHOW',
      ]),
      note: z.string().max(1000).optional(),
      latitude: z.number().min(-90).max(90).optional(),
      longitude: z.number().min(-180).max(180).optional(),
      occurredAt: z.string().datetime().optional(),
    }),
  ),
  asyncHandler(async (request, response) => {
    const result = await transaction(async (connection) => {
      const assignment = await assignmentFor(
        request.auth,
        request.params.assignmentId,
        connection,
        true,
      );
      if (assignment.status !== request.body.status && !nextAllowedStatuses(assignment.status).includes(request.body.status))
        throw new AppError(409,'CONFLICT',`Assignment cannot move from ${assignment.status} to ${request.body.status}`,
          {currentStatus:assignment.status,nextAllowedStatuses:nextAllowedStatuses(assignment.status),assignmentId:assignment.id});
      const changed = assertAssignmentTransition(assignment.status, request.body.status);
      if (!changed) return { ...assignment, notificationChanged: false };
      const occurredAt = request.body.occurredAt?.slice(0, 19).replace('T', ' ') ?? null;
      await connection.execute(
        `UPDATE app_mobile_assignment_ids SET assignment_status=?,started_at=IF(?='ON_THE_WAY',COALESCE(started_at,NOW()),started_at),completed_at=IF(?='COMPLETED',NOW(),completed_at),updated_at=NOW() WHERE id=?`,
        [request.body.status, request.body.status, request.body.status, assignment.id],
      );
      const journeyStatus = await calculateJourneyStatus(connection, assignment);
      await connection.execute(
        'UPDATE reservation_details SET mobile_leg_status=?,updated_at=NOW() WHERE id=?',
        [journeyStatus, assignment.reservation_details_id],
      );
      await recordBookingStatusEvent(connection, {
        reservationId: assignment.reservation_id,
        reservationDetailsId: assignment.reservation_details_id,
        assignmentId: assignment.id,
        status: request.body.status,
        journeyStatus,
        actorUserId: request.auth.userId,
        note: request.body.note ?? null,
        latitude: request.body.latitude ?? null,
        longitude: request.body.longitude ?? null,
        occurredAt,
      });
      const bookingStatus = await updateBookingJourneyAggregate(connection, assignment.reservation_id);
      return { ...assignment, status: request.body.status, journeyStatus, bookingStatus, notificationChanged: true };
    });
    if (result.notificationChanged) {
      await notifyBookingAudience(
        result.reservation_id,
        {
          type: 'RIDE_STATUS',
          title: 'Ride status updated',
          body: `Your service is now ${result.journeyStatus.toLowerCase().replaceAll('_', ' ')}`,
          data: {
            reservationId: result.reservation_id,
            assignmentId: result.id,
            status: result.status,
            journeyId: result.reservation_details_id,
            journeyStatus: result.journeyStatus,
            bookingStatus: result.bookingStatus,
          },
        },
        null,
        { excludeUserIds: [request.auth.userId] },
      );
    }
    response.json({ id: result.id, status: result.status,
      nextAllowedStatuses: nextAllowedStatuses(result.status),
      ...(result.notificationChanged ? {journeyId:result.reservation_details_id,journeyStatus:result.journeyStatus,bookingStatus:result.bookingStatus} : {}),
    });
  }),
);

router.post(
  '/assignments/:assignmentId/location',
  validate(
    z.object({
      latitude: z.number().min(-90).max(90),
      longitude: z.number().min(-180).max(180),
      heading: z.number().min(0).max(360).optional(),
      speed: z.number().nonnegative().max(400).optional(),
      accuracy: z.number().nonnegative().max(5000).optional(),
      recordedAt: z.string().datetime(),
    }),
  ),
  asyncHandler(async (request, response) => {
    const recordedAt = new Date(request.body.recordedAt);
    if (
      recordedAt > new Date(Date.now() + 5 * 60_000) ||
      recordedAt < new Date(Date.now() - 24 * 60 * 60_000)
    )
      throw conflict('Location timestamp is outside the accepted range');
    const assignment = await transaction(async (connection) => {
      const lockedAssignment = await assignmentFor(
        request.auth,
        request.params.assignmentId,
        connection,
        true,
      );
      if (
        TERMINAL_ASSIGNMENT_STATUSES.includes(lockedAssignment.status) ||
        lockedAssignment.status === 'OFFERED'
      ) {
        throw conflict('Location sharing is not active for this assignment');
      }
      const [locations] = await connection.execute(
        `SELECT recorded_at AS recordedAt FROM app_driver_locations
          WHERE assignment_id=? ORDER BY recorded_at DESC LIMIT 1`,
        [lockedAssignment.id],
      );
      const decision = locationIntervalDecision(locations[0]?.recordedAt, recordedAt);
      if (!decision.accepted && decision.reason === 'NOT_NEWER') {
        throw new AppError(
          409,
          'LOCATION_NOT_NEWER',
          'The GPS sample is older than the latest sample',
        );
      }
      if (!decision.accepted) {
        throw new AppError(429, 'LOCATION_THROTTLED', 'GPS updates are arriving too frequently', {
          retryAfterSeconds: decision.retryAfterSeconds,
        });
      }
      

      await connection.execute(
        `INSERT INTO app_driver_locations
          (assignment_id,driver_id,latitude,longitude,heading,speed,accuracy,recorded_at,created_at)
         VALUES (?,?,?,?,?,?,?,?,NOW())`,
        [
          lockedAssignment.id,
          request.auth.driverId,
          request.body.latitude,
          request.body.longitude,
          request.body.heading ?? null,
          request.body.speed ?? null,
          request.body.accuracy ?? null,
          request.body.recordedAt.slice(0, 19).replace('T', ' '),
        ],
      );
      return lockedAssignment;
    });
    const viewers = await query(
      `SELECT DISTINCT u.id AS userId
         FROM reservations r JOIN customers c ON c.id=r.customer_id JOIN users u ON u.id=c.user_id
        WHERE r.id=?
       UNION
       SELECT DISTINCT a.user_id
         FROM reservations r JOIN app_agent_customer_assignments aca ON aca.customer_id=r.customer_id AND aca.status='ACTIVE'
         JOIN agents a ON a.id=aca.agent_id WHERE r.id=?`,
      [assignment.reservation_id, assignment.reservation_id],
    );
    for (const viewer of viewers) {
      emitToUser(viewer.userId, 'assignment.location', {
        assignmentId: assignment.id,
        reservationId: assignment.reservation_id,
        staleAfterSeconds: env.GPS_STALE_AFTER_SECONDS,
        ...request.body,
      });
    }
    response.status(202).json({
      accepted: true,
      minimumIntervalSeconds: env.GPS_MIN_INTERVAL_SECONDS,
      staleAfterSeconds: env.GPS_STALE_AFTER_SECONDS,
    });
  }),
);

router.post(
  '/assignments/:assignmentId/expenses',
  validate(
    z.object({
      category: z.enum(['FUEL', 'TOLL', 'PARKING', 'MAINTENANCE', 'OTHER']),
      amount: z.number().positive(),
      currency: z.string().length(3).default('EUR'),
      description: z.string().max(1000).optional(),
      documentId: z.number().int().positive().optional(),
      incurredAt: z.string().datetime(),
    }),
  ),
  asyncHandler(async (request, response) => {
    const assignment = await assignmentFor(request.auth, request.params.assignmentId);
    const result = await transaction((connection) =>
      addMobileDriverExpense(connection, {
        assignmentId: assignment.id,
        reservationId: assignment.reservation_id,
        reservationDetailsId: assignment.reservation_details_id,
        driverId: request.auth.driverId,
        submittedByUserId: request.auth.userId,
        category: request.body.category,
        amount: request.body.amount,
        currency: request.body.currency,
        description: request.body.description ?? null,
        documentId: request.body.documentId ?? null,
        incurredAt: request.body.incurredAt.slice(0, 19).replace('T', ' '),
      }),
    );
    response.status(201).json({ id: result.insertId, status: 'SUBMITTED' });
  }),
);

router.post(
  '/assignments/:assignmentId/incidents',
  validate(
    z.object({
      type: z.enum(['ACCIDENT', 'DELAY', 'VEHICLE_ISSUE', 'PASSENGER_ISSUE', 'SAFETY', 'OTHER']),
      severity: z.enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']),
      description: z.string().min(10).max(5000),
      latitude: z.number().min(-90).max(90).optional(),
      longitude: z.number().min(-180).max(180).optional(),
      documentIds: z.array(z.number().int().positive()).max(10).default([]),
      vehicleDamageId: z.number().int().positive().optional(),
    }),
  ),
  asyncHandler(async (request, response) => {
    const assignment = await assignmentFor(request.auth, request.params.assignmentId);
    if (request.body.vehicleDamageId != null) {
      if (!['ACCIDENT', 'VEHICLE_ISSUE'].includes(request.body.type)) {
        throw new AppError(422, 'INVALID_DAMAGE_LINK', 'Only vehicle-related incidents can link a damage report');
      }
      const damage = await one(
        `SELECT id FROM reservation_vehicle_damages
          WHERE id=? AND reservation_id=? AND reservation_details_id=? AND deleted_at IS NULL`,
        [request.body.vehicleDamageId, assignment.reservation_id, assignment.reservation_details_id],
      );
      if (!damage) throw notFound('Vehicle damage report not found for this assignment');
    }
    const result = await transaction(async connection => {
      await ensureNativeAssignmentIdentity(connection,assignment.id);
      const [created]=await connection.execute(
      `INSERT INTO reservation_service_incidents
         (assignment_id,reservation_id,reported_by_user_id,type,severity,description,
          latitude,longitude,document_ids,status,reported_at,created_at,updated_at,vehicle_damage_id)
       VALUES (?,?,?,?,?,?,?,?,?,'OPEN',NOW(),NOW(),NOW(),?)`,
      [
        assignment.id,
        assignment.reservation_id,
        request.auth.userId,
        request.body.type,
        request.body.severity,
        request.body.description,
        request.body.latitude ?? null,
        request.body.longitude ?? null,
        JSON.stringify(request.body.documentIds),
        request.body.vehicleDamageId ?? null,
      ],
    );
      return created;
    });
    await notifyBookingAudience(assignment.reservation_id, {
      type: 'INCIDENT',title: 'Service incident reported',
      body: 'Operations has been notified about an incident.',
      data: {reservationId:assignment.reservation_id,incidentId:result.insertId},
    });
    response.status(201).json({ id: result.insertId, status: 'OPEN' });
  }),
);

router.get(
  '/history',
  asyncHandler(async (request, response) => {
    const { page, perPage, offset } = pagination(request.query);
    const items = await query(
      `SELECT ada.id,ada.reservation_id AS reservationId,ada.status,ada.scheduled_start_at AS scheduledStartAt,ada.completed_at AS completedAt,ada.reservation_details_id AS journeyId,${nativeJourneyServiceCodeSql('rd')} AS serviceCode,rd.pick_up_location AS pickupAddress,rd.drop_off_location AS dropoffAddress,(COALESCE(rdv.pick_up_driver_cost,0)+COALESCE(rdv.drop_off_driver_cost,0)) AS earnings FROM ${MOBILE_DRIVER_ASSIGNMENTS} ada JOIN reservation_details rd ON rd.id=ada.reservation_details_id JOIN reservations r ON r.id=ada.reservation_id LEFT JOIN reservation_drivers rdv ON rdv.id=ada.legacy_reservation_driver_id WHERE ada.driver_id=? AND ada.status IN ('COMPLETED','NO_SHOW','CANCELLED') ORDER BY ada.updated_at DESC LIMIT ? OFFSET ?`,
      [request.auth.driverId, perPage, offset],
    );
    const total = await one(
      `SELECT COUNT(*) AS total FROM ${MOBILE_DRIVER_ASSIGNMENTS} mobile_assignment WHERE driver_id=? AND status IN ('COMPLETED','NO_SHOW','CANCELLED')`,
      [request.auth.driverId],
    );
    response.json(pageResponse(items, Number(total.total), page, perPage));
  }),
);

router.get(
  '/documents',
  asyncHandler(async (request, response) => {
    const items = await query(
      `SELECT id,category,original_name AS name,mime_type AS mimeType,expires_at AS expiresAt,created_at AS createdAt FROM ${NATIVE_DOCUMENTS} native_app_documents WHERE owner_user_id=? AND deleted_at IS NULL ORDER BY created_at DESC`,
      [request.auth.userId],
    );
    response.json({ items });
  }),
);

export default router;
