import { Router } from "express";
import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { Exceptions } from "../exceptions/AppExceptions.js";
import { route } from "../utils/RequestUtilities.js";
import { pdcaEnquiryLimiter } from "../middlewares/RateLimiter.js";
import { AnalyticsSystemService } from "../analytics/AnalyticsSystem.service.js";
import { isOriginRequiredAndAllowed } from "../analytics/AnalyticsContract.js";
import { PDCA_ENQUIRY_SYSTEM, PdcaEnquiryService } from "./PdcaEnquiry.service.js";
import { validateEnquiryBody } from "./PdcaEnquiry.validator.js";
import { PdcaEnquiryReceivedDto } from "./PdcaEnquiry.types.js";
import { trace } from "../utils/logging/Trace.js";

const RECEIVED: PdcaEnquiryReceivedDto = { message: "Received" };

/**
 * PDCA website, mounted at /pdca (public; personal data stripped from logs by
 * `stripPersonalDataFromLog`). POST /enquiry: Origin is required and must be in the dental-directory system's
 * allowed_origins; 5 per 10 min per IP; honeypot `website` must be empty.
 */
export default function createPdcaEnquiryController(db: KnexSqlUtilities): Router {
  const router = Router();
  const systems = new AnalyticsSystemService(db);
  const svc = new PdcaEnquiryService();

  router.post(
    "/enquiry",
    pdcaEnquiryLimiter,
    route("PdcaEnquiryController.POST /enquiry", "Failed to send the enquiry", async (req, cr) => {
      const system = await systems.getActive(PDCA_ENQUIRY_SYSTEM);
      if (!isOriginRequiredAndAllowed(system, req.headers.origin)) throw new Exceptions.ForbiddenAccess();

      const enquiry = trace.step("VALIDATION", "Request body", () => validateEnquiryBody(req.body));
      await svc.submit(enquiry);
      return cr.ok<PdcaEnquiryReceivedDto>(RECEIVED);
    }),
  );

  return router;
}
