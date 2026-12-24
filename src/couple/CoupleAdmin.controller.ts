import { Router } from "express";
import { adminLimiter } from "../middlewares/RateLimiter.js";
import { Roles } from "../auth/Permission.js";
import { getUser, requireRole, route } from "../utils/RequestUtilities.js";
import { CoupleAdminInterestDto, CoupleAdminOrderDto, CoupleUpdatedDto } from "./Couple.types.js";
import {
  parseOrderStatusFilter,
  parseProductFilter,
  validateAdminOrderCreateBody,
  validateInterestNotifiedBody,
  validateOrderStatusBody,
  validateUuidParam,
} from "./Couple.validator.js";
import { CoupleOrderService } from "./CoupleOrder.service.js";

/**
 * Owner admin over orders and "notify me" interest, mounted at `/couple/admin` BEFORE the couple guard
 * (the owner signs in with their own account, not a Twofold one).
 */
export default function createCoupleAdminController(orders: CoupleOrderService): Router {
  const router = Router();
  router.use(adminLimiter);

  router.get(
    "/orders",
    route("CoupleAdminController.GET /orders", "Failed to load orders", async (req, cr) => {
      requireRole(req, Roles.OWNER);
      return cr.ok<CoupleAdminOrderDto[]>(await orders.adminList(parseOrderStatusFilter(req.query.status)));
    }),
  );

  router.post(
    "/orders",
    route("CoupleAdminController.POST /orders", "Failed to create order", async (req, cr) => {
      requireRole(req, Roles.OWNER);
      const body = validateAdminOrderCreateBody(req.body);
      return cr.ok<CoupleAdminOrderDto>(await orders.adminCreate(getUser(req).id, body));
    }),
  );

  router.post(
    "/orders/:orderId/status",
    route("CoupleAdminController.POST /orders/:orderId/status", "Failed to update order", async (req, cr) => {
      requireRole(req, Roles.OWNER);
      const orderId = validateUuidParam(req.params.orderId, "orderId");
      const body = validateOrderStatusBody(req.body);
      return cr.ok<CoupleAdminOrderDto>(await orders.adminSetStatus(getUser(req).id, orderId, body));
    }),
  );

  router.get(
    "/interest",
    route("CoupleAdminController.GET /interest", "Failed to load interest", async (req, cr) => {
      requireRole(req, Roles.OWNER);
      return cr.ok<CoupleAdminInterestDto[]>(await orders.adminInterest(parseProductFilter(req.query.product)));
    }),
  );

  router.post(
    "/interest/notified",
    route("CoupleAdminController.POST /interest/notified", "Failed to update interest", async (req, cr) => {
      requireRole(req, Roles.OWNER);
      const { product } = validateInterestNotifiedBody(req.body);
      return cr.ok<CoupleUpdatedDto>(await orders.adminMarkNotified(product));
    }),
  );

  return router;
}
