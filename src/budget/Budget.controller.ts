import { Request, Router } from "express";
import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { getUser, route } from "../utils/RequestUtilities.js";
import { BudgetService } from "./Budget.service.js";
import {
  validateCollaboratorBody,
  validateItemBody,
  validateItemUpdateBody,
  validateRenameBody,
  validateTableBody,
  validateUserIdParam,
} from "./Budget.validator.js";
import {
  BudgetCollaboratorDto,
  BudgetCollaboratorRemovedDto,
  BudgetDeletedDto,
  BudgetItemDto,
  BudgetLeftDto,
  BudgetRenamedDto,
  BudgetTableCreatedDto,
  BudgetTableDto,
  BudgetTableListDto,
} from "./Budget.types.js";
import { trace } from "../utils/logging/Trace.js";

/** Shared budget tables (mounted under `mw.auth`). Owner/collaborator rules live in `BudgetService`. */
export default function createBudgetController(db: KnexSqlUtilities): Router {
  const router = Router();
  const svc = new BudgetService(db);

  router.get(
    "/",
    route("BudgetController.GET /", "Failed to load budget tables", async (req, cr) =>
      cr.ok<BudgetTableListDto>(await svc.listTables(getUser(req).id)),
    ),
  );

  router.post(
    "/",
    route("BudgetController.POST /", "Failed to create budget table", async (req, cr) => {
      const { name, template } = trace.step("VALIDATION", "Request body", () => validateTableBody(req.body));
      return cr.ok<BudgetTableCreatedDto>(await svc.createTable(getUser(req).id, name, template));
    }),
  );

  router.get(
    "/:sessionId",
    route("BudgetController.GET /:sessionId", "Failed to load budget table", async (req, cr) =>
      cr.ok<BudgetTableDto>(await svc.getBySessionId(getUser(req).id, req.params.sessionId)),
    ),
  );

  router.post(
    "/:sessionId/update",
    route("BudgetController.POST /:sessionId/update", "Failed to rename budget table", async (req, cr) => {
      const { name } = trace.step("VALIDATION", "Request body", () => validateRenameBody(req.body));
      return cr.ok<BudgetRenamedDto>(await svc.renameTable(getUser(req).id, req.params.sessionId, name));
    }),
  );

  router.post(
    "/:sessionId/delete",
    route("BudgetController.POST /:sessionId/delete", "Failed to delete budget table", async (req, cr) =>
      cr.ok<BudgetDeletedDto>(await svc.deleteTable(getUser(req).id, req.params.sessionId)),
    ),
  );

  router.post(
    "/:sessionId/item",
    route("BudgetController.POST /:sessionId/item", "Failed to create budget item", async (req, cr) => {
      const body = trace.step("VALIDATION", "Request body", () => validateItemBody(req.body));
      return cr.ok<BudgetItemDto>(await svc.createItem(getUser(req).id, req.params.sessionId, body));
    }),
  );

  router.post(
    "/:sessionId/item/:itemId/update",
    route("BudgetController.POST /:sessionId/item/:itemId/update", "Failed to update budget item", async (req, cr) => {
      const body = trace.step("VALIDATION", "Request body", () => validateItemUpdateBody(req.body));
      const { sessionId, itemId } = req.params;
      return cr.ok<BudgetItemDto>(await svc.editItem(getUser(req).id, sessionId, itemId, body));
    }),
  );

  router.post(
    "/:sessionId/item/:itemId/delete",
    route("BudgetController.POST /:sessionId/item/:itemId/delete", "Failed to delete budget item", async (req, cr) => {
      const { sessionId, itemId } = req.params;
      return cr.ok<BudgetDeletedDto>(await svc.deleteItem(getUser(req).id, sessionId, itemId));
    }),
  );

  router.post(
    "/:sessionId/item/:itemId/restore",
    route(
      "BudgetController.POST /:sessionId/item/:itemId/restore",
      "Failed to restore budget item",
      async (req, cr) => {
        const { sessionId, itemId } = req.params;
        return cr.ok<BudgetItemDto>(await svc.restoreItem(getUser(req).id, sessionId, itemId));
      },
    ),
  );

  router.post(
    "/:sessionId/collaborator",
    route("BudgetController.POST /:sessionId/collaborator", "Failed to add collaborator", async (req, cr) => {
      const { email } = trace.step("VALIDATION", "Request body", () => validateCollaboratorBody(req.body));
      return cr.ok<BudgetCollaboratorDto>(await svc.addCollaborator(getUser(req).id, req.params.sessionId, email));
    }),
  );

  router.post(
    "/:sessionId/collaborator/:userId/delete",
    route(
      "BudgetController.POST /:sessionId/collaborator/:userId/delete",
      "Failed to remove collaborator",
      async (req, cr) => {
        const { userId } = validateUserIdParam(req.params);
        return cr.ok<BudgetCollaboratorRemovedDto>(
          await svc.removeCollaborator(getUser(req).id, req.params.sessionId, userId),
        );
      },
    ),
  );

  router.post(
    "/:sessionId/leave",
    route("BudgetController.POST /:sessionId/leave", "Failed to leave budget table", async (req, cr) =>
      cr.ok<BudgetLeftDto>(await svc.leaveTable(getUser(req).id, req.params.sessionId)),
    ),
  );

  return router;
}
