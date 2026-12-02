import { Router } from "express";
import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { getUser, route } from "../utils/RequestUtilities.js";
import { HouseLayoutService } from "./HouseLayout.service.js";
import { validateLayoutBody, validateLayoutUpdateBody } from "./House.validator.js";
import { HouseDeletedDto, HouseLayoutDto, HouseLayoutListDto, HouseLayoutSummaryDto } from "./House.types.js";
import { trace } from "../utils/logging/Trace.js";

/** Saved house-planner layouts (mounted under `mw.auth`). */
export default function createHouseLayoutController(db: KnexSqlUtilities): Router {
  const router = Router();
  const svc = new HouseLayoutService(db);

  router.get(
    "/",
    route("HouseLayoutController.GET /", "Failed to load layouts", async (req, cr) =>
      cr.ok<HouseLayoutListDto>(await svc.list(getUser(req).id)),
    ),
  );

  router.post(
    "/",
    route("HouseLayoutController.POST /", "Failed to save layout", async (req, cr) => {
      const body = trace.step("VALIDATION", "Request body", () => validateLayoutBody(req.body));
      return cr.ok<HouseLayoutSummaryDto>(await svc.create(getUser(req).id, body));
    }),
  );

  router.get(
    "/:layoutId",
    route("HouseLayoutController.GET /:layoutId", "Failed to load layout", async (req, cr) =>
      cr.ok<HouseLayoutDto>(await svc.get(getUser(req).id, req.params.layoutId)),
    ),
  );

  router.post(
    "/:layoutId/update",
    route("HouseLayoutController.POST /:layoutId/update", "Failed to update layout", async (req, cr) => {
      const body = trace.step("VALIDATION", "Request body", () => validateLayoutUpdateBody(req.body));
      return cr.ok<HouseLayoutSummaryDto>(await svc.update(getUser(req).id, req.params.layoutId, body));
    }),
  );

  router.post(
    "/:layoutId/delete",
    route("HouseLayoutController.POST /:layoutId/delete", "Failed to delete layout", async (req, cr) =>
      cr.ok<HouseDeletedDto>(await svc.delete(getUser(req).id, req.params.layoutId)),
    ),
  );

  return router;
}
