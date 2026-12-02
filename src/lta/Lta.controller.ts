import { Router } from "express";
import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { route } from "../utils/RequestUtilities.js";
import { LtaService } from "./Lta.service.js";
import {
  validateBusStopCodeQuery,
  validateNearbyBusStopsQuery,
  validateNearestMrtStationsQuery,
} from "./Lta.validator.js";
import { BusArrivalsDto, BusServicesDto, NearbyBusStopsDto, NearestMrtStationsDto } from "./Lta.types.js";
import { trace } from "../utils/logging/Trace.js";

/**
 * Public transport data (mounted under `mw.std`): live arrivals from LTA DataMall, stored bus routes,
 * and the bus stops / MRT stations near a point.
 */
export default function createLtaController(db: KnexSqlUtilities): Router {
  const router = Router();
  const svc = new LtaService(db);

  router.get(
    "/timing",
    route("LtaController.GET /timing", "Failed to fetch bus timings", async (req, cr) => {
      const { busStopCode } = trace.step("VALIDATION", "Request query", () =>
        validateBusStopCodeQuery(req.query as Record<string, unknown>),
      );
      return cr.ok<BusArrivalsDto>(await svc.getBusArrivals(busStopCode));
    }),
  );

  router.get(
    "/bus/services",
    route("LtaController.GET /bus/services", "Failed to fetch bus services", async (req, cr) => {
      const { busStopCode } = trace.step("VALIDATION", "Request query", () =>
        validateBusStopCodeQuery(req.query as Record<string, unknown>),
      );
      return cr.ok<BusServicesDto>(await svc.listBusServices(busStopCode));
    }),
  );

  router.get(
    "/bus-stops/nearby",
    route("LtaController.GET /bus-stops/nearby", "Failed to fetch bus stops", async (req, cr) => {
      const query = trace.step("VALIDATION", "Request query", () =>
        validateNearbyBusStopsQuery(req.query as Record<string, unknown>),
      );
      return cr.ok<NearbyBusStopsDto>(await svc.findBusStopsNear(query));
    }),
  );

  router.get(
    "/mrt-stations/nearest",
    route("LtaController.GET /mrt-stations/nearest", "Failed to fetch MRT stations", async (req, cr) => {
      const query = trace.step("VALIDATION", "Request query", () =>
        validateNearestMrtStationsQuery(req.query as Record<string, unknown>),
      );
      return cr.ok<NearestMrtStationsDto>(await svc.findNearestMrtStations(query));
    }),
  );

  return router;
}
