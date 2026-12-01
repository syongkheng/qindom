import "express";
import { IDecodedTokenUser } from "../../token/Token.types.js";
import { RequestTrace } from "../../utils/logging/Trace.types.js";

declare global {
  namespace Express {
    interface Request {
      user?: IDecodedTokenUser;
      /** Set by RestRequestLogger on every preset route; the active trace is read via `trace` (ALS). */
      trace: RequestTrace;
      /** The x-api-key owner, set by RequestApiKeyFilter (read it with `getApiKeyUserId(req)`). */
      apiKeyUserId?: number;
    }
  }
}

export {};
