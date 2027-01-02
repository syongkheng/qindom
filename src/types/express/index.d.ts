import "express";
import { IDecodedTokenUser } from "../../token/Token.types.js";

declare global {
  namespace Express {
    interface Request {
      user?: IDecodedTokenUser;
      /** Set by RestRequestLogger on every request. */
      requestId?: string;
      /** The x-api-key owner, set by RequestApiKeyFilter (read it with `getApiKeyUserId(req)`). */
      apiKeyUserId?: number;
      /** That owner's external id, for the request log. */
      apiKeyUserExternalId?: string;
    }
  }
}

export {};
