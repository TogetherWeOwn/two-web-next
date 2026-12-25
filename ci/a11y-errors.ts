import type { Context } from "../src/http/context";
import {
  internalErrorHandler,
  maintenanceHandler,
  notFoundHandler,
  notFoundResponse,
  rateLimitExceeded,
} from "../src/errors";

export const auditErrorPages: Record<string, (c: Context) => Response | Promise<Response>> = {
  "/__a11y/404": notFoundHandler,
  "/__a11y/404-empty": (c) => notFoundResponse(c),
  "/__a11y/429": (c) => rateLimitExceeded(c),
  "/__a11y/500": (c) => internalErrorHandler(new Error("Synthetic audit error"), c, "/__a11y/500"),
  "/__a11y/503": maintenanceHandler(),
};
