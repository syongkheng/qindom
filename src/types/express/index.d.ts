import "express";
import { IDecodedTokenUser } from "../../token/Token.types.js";

declare global {
  namespace Express {
    interface Request {
      user?: IDecodedTokenUser;
      /** Set by RestRequestLogger on every preset route. */
      requestId?: string;
      /** The x-api-key owner, set by RequestApiKeyFilter (read it with `getApiKeyUserId(req)`). */
      apiKeyUserId?: number;
    }
  }
}

export {};
