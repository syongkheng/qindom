import { Router } from "express";
import { domainLimiter } from "../middlewares/RateLimiter.js";
import { Roles } from "../auth/Permission.js";
import { getUser, requireRole, route } from "../utils/RequestUtilities.js";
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
      requireRole(req, Roles.OWNER);
      return cr.ok<DomainListDto>(await svc.list());
    }),
  );

  router.post(
    "/",
    route("DomainController.POST /", "Failed to add the domain", async (req, cr) => {
      requireRole(req, Roles.OWNER);
      const { name } = validateDomainBody(req.body);
      return cr.ok<DomainChangeDto>(await svc.add(getUser(req).id, name));
    }),
  );

  router.post(
    "/:name/delete",
    route("DomainController.POST /:name/delete", "Failed to remove the domain", async (req, cr) => {
      requireRole(req, Roles.OWNER);
      const name = validateDomainName(req.params.name);
      return cr.ok<DomainChangeDto>(await svc.remove(getUser(req).id, name));
    }),
  );

  return router;
}
