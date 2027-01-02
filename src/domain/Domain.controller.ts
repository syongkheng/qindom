import { Router } from "express";
import { domainLimiter } from "../middlewares/RateLimiter.js";
import { requireOwner } from "../auth/AdminStepUp.js";
import { getUser, route } from "../utils/RequestUtilities.js";
import { DomainService } from "./Domain.service.js";
import type { DomainChangeDto, DomainListDto } from "./Domain.types.js";
import { validateDomainBody, validateDomainName } from "./Domain.validator.js";

/** `/domains`, OWNER (SYSTEM_R5) only. Auth is on the mount (`mw.auth`). */
export default function createDomainController(svc: DomainService = new DomainService()): Router {
  const router = Router();
  router.use(domainLimiter, (_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });

  router.get(
    "/",
    route("DomainController.GET /", "Failed to load domains", async (req, cr) => {
      requireOwner(req);
      return cr.ok<DomainListDto>(await svc.list());
    }),
  );

  router.post(
    "/",
    route("DomainController.POST /", "Failed to add the domain", async (req, cr) => {
      requireOwner(req);
      const { name } = validateDomainBody(req.body);
      return cr.ok<DomainChangeDto>(await svc.add(getUser(req).externalId, name));
    }),
  );

  router.post(
    "/:name/delete",
    route("DomainController.POST /:name/delete", "Failed to remove the domain", async (req, cr) => {
      requireOwner(req);
      const name = validateDomainName(req.params.name);
      return cr.ok<DomainChangeDto>(await svc.remove(getUser(req).externalId, name));
    }),
  );

  return router;
}
