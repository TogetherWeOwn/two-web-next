import { siteRoutes } from "../test/helpers/route-inventory";
import { auditErrorPages } from "./a11y-errors";

export const routes = [
  ...siteRoutes(),
  ...Object.keys(auditErrorPages).map((path) => ({ method: "GET", path })),
];
export { coverage } from "./a11y-cases.mjs";
