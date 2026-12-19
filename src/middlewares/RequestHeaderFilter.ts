import { NextFunction, Request, Response } from "express";
import { Exceptions } from "../exceptions/AppExceptions.js";

const USER_AGENT_HEADER = "user-agent";
const JSON_CONTENT_TYPE = "application/json";
/** Methods that carry a body and so must send JSON (bodyless POSTs send `{}`). */
const BODY_METHODS = new Set(["POST"]);

/**
 * Part of `mw.std` / `mw.auth` / `mw.ssKey`. Requires a `User-Agent` (400 `invalid_request_user-agent`)
 * and `Content-Type: application/json` on POST (415 `unsupported_media_type`). Errors are thrown and
 * answered by `ErrorHandler`.
 */
export const RequestHeaderFilter = function (req: Request, _res: Response, next: NextFunction) {
  if (!req.headers[USER_AGENT_HEADER]) {
    throw new Exceptions.InvalidRequest(USER_AGENT_HEADER, "mandatory");
  }

  const contentType = req.headers["content-type"];
  if (BODY_METHODS.has(req.method) && !contentType?.includes(JSON_CONTENT_TYPE)) {
    throw new Exceptions.UnsupportedMediaType();
  }

  next();
};
