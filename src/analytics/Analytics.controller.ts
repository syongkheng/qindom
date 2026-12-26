import { Router } from "express";
import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { getUser, route } from "../utils/RequestUtilities.js";
import { MandatoryTokenFilter, OptionalTokenFilter } from "../middlewares/TokenFilter.js";
import { adminLimiter, analyticsLimiter, analyticsReportLimiter } from "../middlewares/RateLimiter.js";
import { userIsOwner } from "../auth/Permission.js";
import { requireOwner } from "../auth/AdminStepUp.js";
import { AnalyticsSystemService } from "./AnalyticsSystem.service.js";
import { AnalyticsDashboardService } from "./AnalyticsDashboard.service.js";
import { AnalyticsReportService } from "./AnalyticsReport.service.js";
import { AnalyticsAccessService } from "./AnalyticsAccess.service.js";
import { reportRequestProblems } from "./AnalyticsReport.js";
import { parseSummaryHours, readRequestMeta, validateCollectBody, validateSystemBody } from "./Analytics.validator.js";
import {
  AnalyticsReadKeyDto,
  AnalyticsRecordedDto,
  AnalyticsReportBody,
  AnalyticsReportDto,
  AnalyticsSummaryDto,
  AnalyticsSystemAdminDto,
  AnalyticsSystemDto,
} from "./Analytics.types.js";

const REPORT_KEY_HEADER = "x-analytics-key";
const BAD_REQUEST = 400;

/**
 * Analytics, mounted at /analytics (`mw.std`). JWT is per route because the router mixes public and
 * logged-in routes; public routes have their own limiters. (`POST /heartbeat` was removed 2026-12-02.)
 *  POST /collect                                  public ingest (fixed contract, see AnalyticsContract.ts)
 *  POST /report                                   pdca.analytics.report/v1 (viewer key in x-analytics-key, see AnalyticsReport.ts)
 *  GET  /systems                                  every active system for the OWNER, else []
 *  GET  /systems/:key/summary?hours=24            dashboard data (OWNER only)
 *  POST /admin/systems/:key/read-key              OWNER: rotate that viewer key (returned once)
 *  GET  /admin/systems                            OWNER: full registry incl. disabled
 *  POST /admin/systems                            OWNER: create/update a system
 */
export default function createAnalyticsController(db: KnexSqlUtilities): Router {
  const router = Router();
  const systems = new AnalyticsSystemService(db);
  const dashboard = new AnalyticsDashboardService(db, systems);
  const reports = new AnalyticsReportService(db, systems);
  const access = new AnalyticsAccessService(systems);

  router.post(
    "/collect",
    analyticsLimiter,
    OptionalTokenFilter,
    route("AnalyticsController.POST /collect", "Failed to record analytic event", async (req, cr) => {
      const body = validateCollectBody(req.body);
      await dashboard.collect(body, req.headers.origin, readRequestMeta(req));
      return cr.ok<AnalyticsRecordedDto>({ message: "Event recorded successfully." });
    }),
  );

  router.get(
    "/systems",
    MandatoryTokenFilter,
    route("AnalyticsController.GET /systems", "Failed to load analytics systems", async (req, cr) => {
      // Anyone else still gets an empty list; the OWNER needs the step-up first.
      if (userIsOwner(getUser(req))) requireOwner(req);
      return cr.ok<AnalyticsSystemDto[]>(await access.visibleSystems(getUser(req)));
    }),
  );

  router.get(
    "/systems/:key/summary",
    MandatoryTokenFilter,
    route("AnalyticsController.GET /systems/:key/summary", "Failed to load analytics", async (req, cr) => {
      if (userIsOwner(getUser(req))) requireOwner(req);
      const system = await access.viewableSystem(getUser(req), String(req.params.key));
      const hours = parseSummaryHours(req.query.hours);
      return cr.ok<AnalyticsSummaryDto>(await dashboard.summary(system, hours));
    }),
  );

  // Private dashboard data (pdca.analytics.report/v1). No user login: the site has no accounts, so
  // reads are authorised by the per-system viewer key in `x-analytics-key` (sha256 stored).
  router.post(
    "/report",
    analyticsReportLimiter,
    route("AnalyticsController.POST /report", "Failed to build the analytics report", async (req, cr) => {
      const problems = reportRequestProblems(req.body);
      // Frozen contract: a bad request answers `{ message, problems[] }` (same messages as the PDCA site's
      // own validator), not the registry error shape.
      if (problems.length) return cr.result(BAD_REQUEST, "Bad Request", { message: "Request rejected", problems });
      const body = req.body as AnalyticsReportBody;
      const presentedKey = String(req.headers[REPORT_KEY_HEADER] ?? "");
      const system = await reports.authorise(body.site, req.headers.origin, presentedKey);
      return cr.ok<AnalyticsReportDto>(await reports.report(system, body));
    }),
  );

  // ── OWNER-only administration ──────────────────────────────────────────────

  // Rotates the viewer key for POST /report. The plain key is returned once; only its hash is kept.
  router.post(
    "/admin/systems/:key/read-key",
    MandatoryTokenFilter,
    adminLimiter,
    route("AnalyticsController.POST /admin/systems/:key/read-key", "Failed to rotate read key", async (req, cr) => {
      requireOwner(req);
      return cr.ok<AnalyticsReadKeyDto>(await reports.rotateReadKey(String(req.params.key)));
    }),
  );

  router.get(
    "/admin/systems",
    MandatoryTokenFilter,
    adminLimiter,
    route("AnalyticsController.GET /admin/systems", "Failed to load analytics systems", async (req, cr) => {
      requireOwner(req);
      return cr.ok<AnalyticsSystemAdminDto[]>(await systems.listAdmin());
    }),
  );

  router.post(
    "/admin/systems",
    MandatoryTokenFilter,
    adminLimiter,
    route("AnalyticsController.POST /admin/systems", "Failed to save analytics system", async (req, cr) => {
      requireOwner(req);
      await systems.upsert(validateSystemBody(req.body));
      return cr.ok<AnalyticsSystemAdminDto[]>(await systems.listAdmin());
    }),
  );

  return router;
}
