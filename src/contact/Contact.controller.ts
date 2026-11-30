import { Router } from "express";
import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { Exceptions } from "../exceptions/AppExceptions.js";
import { route } from "../utils/RequestUtilities.js";
import { LoggingUtilities } from "../utils/logging/LoggingUtilities.js";
import { contactLimiter } from "../middlewares/RateLimiter.js";
import { AnalyticsSystemService } from "../analytics/AnalyticsSystem.service.js";
import { isOriginRequiredAndAllowed } from "../analytics/AnalyticsContract.js";
import { CONTACT_SYSTEM, ContactService } from "./Contact.service.js";
import { validateContactBody } from "./Contact.validator.js";
import { ContactReceivedDto } from "./Contact.types.js";

const RECEIVED: ContactReceivedDto = { message: "Received" };

/**
 * fndom contact form, mounted at /contact (public; personal data stripped from logs by
 * `stripPersonalDataFromLog`). POST /message: Origin is required and must be in the fndom system's
 * allowed_origins; 3 per 15 min per IP; honeypot `website` must be empty.
 */
export default function createContactController(db: KnexSqlUtilities): Router {
  const router = Router();
  const systems = new AnalyticsSystemService(db);
  const svc = new ContactService(db);

  router.post(
    "/message",
    contactLimiter,
    route("ContactController.POST /message", "Failed to send the message", async (req, cr) => {
      const system = await systems.getActive(CONTACT_SYSTEM, req.logContext);
      if (!isOriginRequiredAndAllowed(system, req.headers.origin)) throw new Exceptions.ForbiddenAccess();

      const event = LoggingUtilities.request.branch(req.logContext, "VALIDATION", "Request body");
      const body = validateContactBody(req.body, event);
      await svc.submit(body, req.logContext);
      return cr.ok<ContactReceivedDto>(RECEIVED);
    }),
  );

  return router;
}
