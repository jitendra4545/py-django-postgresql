import { Router } from 'express';
import { z } from 'zod';
import rateLimit from 'express-rate-limit';
import { asyncHandler } from '../common/async-handler.js';
import { validate } from '../common/validate.js';
import { query } from '../db/pool.js';
import {
  capacitySql,
  clientAvailabilityDateParams,
  clientVehiclePredicate,
} from '../services/vehicle-availability.js';
import { LEGACY_SERVICE_TYPES } from '../services/legacy-pricing-rules.js';
import { websiteServiceToCatalogItem } from '../services/service-catalog.js';
import { autocompletePlace, getPlaceDetails, getRoutePreview } from '../services/google-maps.js';
import { listRentalVehicleClasses } from '../services/rental-catalog.js';

const router = Router();
const rentTypeByService = LEGACY_SERVICE_TYPES;
const placesLimiter = rateLimit({
  windowMs: 60_000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
});
const sessionToken = z.string().uuid().optional();

// A location selected through Places can be sent by Place ID, or by coordinates
// when the frontend already has them. Do not accept arbitrary addresses here.
const routePreviewPoint = z
  .object({
    placeId: z.string().trim().regex(/^[A-Za-z0-9_:-]{3,191}$/).optional(),
    latitude: z.number().finite().min(-90).max(90).optional(),
    longitude: z.number().finite().min(-180).max(180).optional(),
  })
  .refine(
    (point) => Boolean(point.placeId) || (point.latitude !== undefined && point.longitude !== undefined),
    'Provide a Google placeId or both latitude and longitude',
  );
const routePreviewLimiter = rateLimit({
  windowMs: 60_000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
});

router.get(
  '/services',
  asyncHandler(async (_request, response) => {
    const services = await query(
      `SELECT id, title, slug, image, description_en
         FROM services
        ORDER BY id`,
    );
    response.json({
      items: services.map((service) => websiteServiceToCatalogItem(service, rentTypeByService)),
    });
  }),
);

router.get(
  '/countries',
  validate(
    z.object({
      serviceCode: z.enum(['CHAUFFEUR', 'TRANSFER', 'CAR_RENTAL']).optional(),
    }),
    'query',
  ),
  asyncHandler(async (request, response) => {
    if (!request.query.serviceCode) {
      const items = await query(
        `SELECT id,name,UPPER(code) AS code
           FROM countries
          WHERE status=1 AND deleted_at IS NULL
          ORDER BY name`,
      );
      return response.json({ items });
    }

    const items = await query(
      `SELECT DISTINCT c.id,c.name,UPPER(c.code) AS code
         FROM countries c
         JOIN vehicle_class_countries vcc
           ON vcc.country_id=c.id AND vcc.deleted_at IS NULL
         JOIN vehicle_classes vc
           ON vc.id=vcc.vehicle_class_id AND vc.status=1 AND vc.deleted_at IS NULL
           AND vc.rental_type=?
         LEFT JOIN vehicle_class_price_rates pr
           ON pr.vehicle_class_id=vc.id AND pr.country_id IN (c.id,0)
          AND pr.rent_type=? AND pr.status=1
         JOIN vehicles v
           ON v.vehicle_class_id=vc.id AND v.status=1 AND v.online_booking_status=1
          AND v.deleted_at IS NULL
          AND EXISTS (SELECT 1 FROM vehicle_dimensions seats WHERE seats.vehicle_id=v.id
            AND seats.id=(SELECT MAX(latest.id) FROM vehicle_dimensions latest WHERE latest.vehicle_id=v.id)
            AND TRIM(seats.seating_capacity) REGEXP '^[0-9]+$'
            AND CAST(TRIM(seats.seating_capacity) AS UNSIGNED)>0)
        WHERE c.status=1 AND c.deleted_at IS NULL
          AND (pr.id IS NOT NULL OR (vc.rental_type=3 AND (
            EXISTS (SELECT 1 FROM vehicle_class_city_wise_base_rates cr WHERE cr.vehicle_class_id=vc.id AND cr.country_id=c.id AND cr.deleted_at IS NULL)
            OR EXISTS (SELECT 1 FROM transfer_city_wise_prices tr JOIN cities tc ON tc.id=tr.city_1 OR tc.id=tr.city_2 WHERE tr.vehicle_class_id=vc.id AND tr.deleted_at IS NULL AND tc.country_id=c.id))))
          AND EXISTS (SELECT 1 FROM vehicle_service_types vst
                       WHERE vst.vehicle_id=v.id AND vst.service_type=?)
          AND EXISTS (
            SELECT 1 FROM vehicle_cities country_vehicle_city
            LEFT JOIN cities country_city ON country_city.id=country_vehicle_city.city_id
             AND country_city.status=1 AND country_city.deleted_at IS NULL
           WHERE country_vehicle_city.vehicle_id=v.id
             AND country_vehicle_city.deleted_at IS NULL
             AND UPPER(TRIM(country_vehicle_city.country))=UPPER(c.code)
          )
        ORDER BY c.name`,
      [
        rentTypeByService[request.query.serviceCode],
        rentTypeByService[request.query.serviceCode],
        rentTypeByService[request.query.serviceCode],
      ],
    );
    return response.json({ items });
  }),
);

router.get(
  '/cities',
  validate(
    z.object({
      countryId: z.coerce.number().int().positive(),
      search: z.string().trim().max(100).optional(),
    }),
    'query',
  ),
  asyncHandler(async (request, response) => {
    const search = `%${request.query.search ?? ''}%`;
    const items = await query(
      `SELECT id,country_id AS countryId,name,
              CAST(lat AS DECIMAL(10,7)) AS latitude,
              CAST(lng AS DECIMAL(10,7)) AS longitude
         FROM cities
        WHERE country_id=? AND status=1 AND deleted_at IS NULL
          AND (name LIKE ? OR additional_name_1 LIKE ? OR additional_name_2 LIKE ?
               OR additional_name_3 LIKE ? OR additional_name_4 LIKE ?)
        ORDER BY name
        LIMIT 200`,
      [request.query.countryId, search, search, search, search, search],
    );
    response.json({ items });
  }),
);

router.get(
  '/location/resolve',
  validate(
    z.object({
      countryCode: z
        .string()
        .trim()
        .length(2)
        .transform((value) => value.toUpperCase()),
      city: z.string().trim().min(1).max(191).optional(),
    }),
    'query',
  ),
  asyncHandler(async (request, response) => {
    const countries = await query(
      `SELECT id,name,UPPER(code) AS code
         FROM countries
        WHERE UPPER(code)=? AND status=1 AND deleted_at IS NULL
        LIMIT 1`,
      [request.query.countryCode],
    );
    const country = countries[0] ?? null;
    if (!country) return response.json({ country: null, city: null, exactCityMatch: false });
    if (!request.query.city) {
      return response.json({ country, city: null, exactCityMatch: false });
    }
    const cities = await query(
      `SELECT id,country_id AS countryId,name,
              CAST(lat AS DECIMAL(10,7)) AS latitude,
              CAST(lng AS DECIMAL(10,7)) AS longitude
         FROM cities
        WHERE country_id=? AND status=1 AND deleted_at IS NULL
          AND (LOWER(name)=LOWER(?) OR LOWER(additional_name_1)=LOWER(?)
               OR LOWER(additional_name_2)=LOWER(?) OR LOWER(additional_name_3)=LOWER(?)
               OR LOWER(additional_name_4)=LOWER(?))
        ORDER BY CASE WHEN LOWER(name)=LOWER(?) THEN 0 ELSE 1 END, name
        LIMIT 1`,
      [country.id, ...Array(6).fill(request.query.city)],
    );
    response.json({ country, city: cities[0] ?? null, exactCityMatch: Boolean(cities[0]) });
  }),
);

router.get(
  '/places/autocomplete',
  placesLimiter,
  validate(z.object({ input: z.string().trim().min(3).max(120), sessionToken }), 'query'),
  asyncHandler(async (request, response) => {
    response.json({
      items: await autocompletePlace(request.query.input, request.query.sessionToken),
    });
  }),
);

router.get(
  '/places/:placeId',
  placesLimiter,
  validate(z.object({ placeId: z.string().regex(/^[A-Za-z0-9_:-]{3,191}$/) }), 'params'),
  validate(z.object({ sessionToken }), 'query'),
  asyncHandler(async (request, response) => {
    const place = await getPlaceDetails(request.params.placeId, request.query.sessionToken);
    const component = (kind) => place.addressComponents?.find((item) => item.types?.includes(kind));
    const countryCode = component('country')?.shortText;
    const cityName =
      component('locality')?.longText ??
      component('postal_town')?.longText ??
      component('administrative_area_level_2')?.longText;
    const country = countryCode
      ? ((
          await query(
            'SELECT id,name,code FROM countries WHERE UPPER(code)=? AND status=1 AND deleted_at IS NULL LIMIT 1',
            [countryCode.toUpperCase()],
          )
        )[0] ?? null)
      : null;
    const city =
      country && cityName
        ? ((
            await query(
              `SELECT id,name,country_id AS countryId FROM cities
            WHERE country_id=? AND status=1 AND deleted_at IS NULL AND
              (LOWER(name)=LOWER(?) OR LOWER(additional_name_1)=LOWER(?)
               OR LOWER(additional_name_2)=LOWER(?) OR LOWER(additional_name_3)=LOWER(?)
               OR LOWER(additional_name_4)=LOWER(?)) LIMIT 1`,
              [country.id, ...Array(5).fill(cityName)],
            )
          )[0] ?? null)
        : null;
    response.json({
      placeId: place.id,
      address: place.formattedAddress,
      latitude: place.location?.latitude,
      longitude: place.location?.longitude,
      country,
      city,
      supported: Boolean(country && city),
    });
  }),
);

router.post(
  '/route-preview',
  routePreviewLimiter,
  validate(z.object({ pickup: routePreviewPoint, dropoff: routePreviewPoint }), 'body'),
  asyncHandler(async (request, response) => {
    const result = await getRoutePreview(request.body);
    response.set('Cache-Control', 'no-store');
    response.json(result);
  }),
);

router.get(
  '/vehicle-classes',
  validate(
    z
      .object({
        serviceCode: z.enum(['CHAUFFEUR', 'TRANSFER', 'CAR_RENTAL']),
        countryId: z.coerce.number().int().positive(),
        cityId: z.coerce.number().int().positive().optional(),
        passengerCount: z.coerce.number().int().positive().default(1),
        startAt: z.string().datetime().optional(),
        endAt: z.string().datetime().optional(),
      })
      .refine((value) => Boolean(value.startAt) === Boolean(value.endAt), {
        message: 'startAt and endAt must be provided together',
      })
      .refine(
        (value) => !value.startAt || new Date(value.endAt) > new Date(value.startAt),
        'endAt must be after startAt',
      ),
    'query',
  ),
  asyncHandler(async (request, response) => {
    const rentType = rentTypeByService[request.query.serviceCode];
    const withDates = Boolean(request.query.startAt);
    const transferSeason=`(SELECT id FROM rental_seasons WHERE start<=DATE(${withDates?'?':'CURRENT_DATE()'})
      AND end>=DATE(${withDates?'?':'CURRENT_DATE()'}) AND status=1 AND deleted_at IS NULL ORDER BY id LIMIT 1)`;
    if (request.query.serviceCode === 'CAR_RENTAL' && withDates) {
      return response.json({ items: await listRentalVehicleClasses(request.query) });
    }
    const classes = await query(
      `SELECT DISTINCT vc.id, vc.title, vc.description, vc.image,
              CAST(selected_dimensions.seating_capacity AS UNSIGNED) AS passengerCapacity,
              pr.startingPrice,
              CASE WHEN country.code='CH' THEN 'CHF' ELSE 'EUR' END AS currency
         FROM vehicle_classes vc
         JOIN countries country ON country.id=? AND country.status=1 AND country.deleted_at IS NULL
         JOIN vehicle_class_countries vcc ON vcc.vehicle_class_id = vc.id
            AND vcc.country_id = ? AND vcc.deleted_at IS NULL
         JOIN vehicles selected_vehicle ON selected_vehicle.id=(
           SELECT available_vehicle.id FROM vehicles available_vehicle
            WHERE available_vehicle.vehicle_class_id=vc.id
              AND ${clientVehiclePredicate({alias:'available_vehicle',withDates})}
              AND ${capacitySql('available_vehicle')}
            ORDER BY (EXISTS (SELECT 1 FROM vehicle_original_cities home
              WHERE home.vehicle_id=available_vehicle.id AND home.deleted_at IS NULL
                AND home.locality=(SELECT name FROM cities WHERE id=?))) DESC,available_vehicle.id LIMIT 1
         )
         LEFT JOIN vehicle_dimensions selected_dimensions ON selected_dimensions.id=(
           SELECT dimensions.id FROM vehicle_dimensions dimensions
            WHERE dimensions.vehicle_id=selected_vehicle.id ORDER BY dimensions.id DESC LIMIT 1
         )
         LEFT JOIN (
           SELECT vehicle_class_id, MIN(amount) AS startingPrice FROM (
             SELECT vehicle_class_id,amount
               FROM vehicle_class_price_rates
              WHERE country_id IN (?, 0) AND rent_type = ? AND status = 1
                AND amount>0 AND (rent_type<>3 OR (rental_duration_id=9 AND rental_season_id=${transferSeason}))
             UNION ALL SELECT vehicle_class_id,base_rate FROM vehicle_class_city_wise_base_rates
              WHERE country_id=? AND rent_type=3 AND ?=3 AND deleted_at IS NULL AND base_rate>0
                AND rental_season_id=${transferSeason}
             UNION ALL SELECT tr.vehicle_class_id,tr.price FROM transfer_city_wise_prices tr
              WHERE ?=3 AND tr.deleted_at IS NULL AND tr.price>0 AND EXISTS (SELECT 1 FROM cities tc WHERE tc.id IN (tr.city_1,tr.city_2) AND tc.country_id=?)
           ) eligible_rates
            GROUP BY vehicle_class_id
         ) pr ON pr.vehicle_class_id = vc.id
        WHERE vc.status = 1 AND vc.deleted_at IS NULL
          AND vc.rental_type=?
        ORDER BY pr.startingPrice, vc.title`,
      [
        request.query.countryId,
        request.query.countryId,
        rentType,
        request.query.countryId,
        ...(withDates ? clientAvailabilityDateParams(request.query.startAt,request.query.endAt) : []),
        request.query.cityId ?? null,
        request.query.countryId,
        rentType,
        ...(withDates?[request.query.startAt.slice(0,10),request.query.startAt.slice(0,10)]:[]),
        request.query.countryId,
        rentType,
        ...(withDates?[request.query.startAt.slice(0,10),request.query.startAt.slice(0,10)]:[]),
        rentType,
        request.query.countryId,
        rentType,
      ],
    );
    response.json({
      items: classes.map((item) => ({
        ...item,
        startingPriceIndicative: true,
      })),
    });
  }),
);

router.get(
  '/options',
  validate(
    z.object({
      serviceCode: z.enum(['CHAUFFEUR', 'TRANSFER', 'CAR_RENTAL']),
      vehicleClassId: z.coerce.number().int().positive().optional(),
    }),
    'query',
  ),
  asyncHandler(async (request, response) => {
    const rentType = { CHAUFFEUR: 1, CAR_RENTAL: 2, TRANSFER: 3 }[request.query.serviceCode];
    const items = await query(
      `SELECT id, COALESCE(NULLIF(title_en,''),title) AS title, description, based_on AS basedOn, rate_type AS rateType,
              amount, 1 AS taxable
         FROM rental_options
        WHERE show_on_frontend = 1 AND deleted_at IS NULL
          AND (? IS NOT NULL OR rent_type=?)
          ${
            request.query.vehicleClassId
              ? `AND EXISTS (SELECT 1 FROM rental_option_classes roc
                    WHERE roc.rental_option_id=rental_options.id AND roc.vehicle_class_id=?)`
              : ''
          }
        ORDER BY title`,
      [request.query.vehicleClassId ?? null,rentType, ...(request.query.vehicleClassId ? [request.query.vehicleClassId] : [])],
    );
    response.json({ items });
  }),
);

export default router;
