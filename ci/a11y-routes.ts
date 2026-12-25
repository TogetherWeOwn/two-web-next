import { siteRoutes } from "../test/helpers/route-inventory";
import app from "../src/index";
import {
  maintenanceHandler,
  notFoundHandler,
  notFoundResponse,
  rateLimitExceeded,
} from "../src/errors";
app.get("/__a11y/404", notFoundHandler);
app.get("/__a11y/404-empty", (c) => notFoundResponse(c));
app.get("/__a11y/429", (c) => rateLimitExceeded(c));
app.get("/__a11y/500", () => {
  throw new Error("Synthetic audit error");
});
app.get("/__a11y/503", maintenanceHandler());
export const routes = siteRoutes(app);
export { coverage } from "./a11y-cases.mjs";
