import { Router } from "express";
import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { getUser, route } from "../utils/RequestUtilities.js";
import { FileService } from "./File.service.js";
import { validateDeleteBody } from "./File.validator.js";
import { FileDeletedDto } from "./File.types.js";
import { trace } from "../utils/logging/Trace.js";

export default function createFileController(db: KnexSqlUtilities): Router {
  const router = Router();
  const svc = new FileService(db);

  router.post(
    "/delete",
    route("FileController.POST /delete", "Failed to delete files", async (req, cr) => {
      const { _fileIdsToDelete } = trace.step("VALIDATION", "Request body", () => validateDeleteBody(req.body));
      return cr.ok<FileDeletedDto>(await svc.deleteByUuids(getUser(req).id, _fileIdsToDelete));
    }),
  );

  return router;
}
