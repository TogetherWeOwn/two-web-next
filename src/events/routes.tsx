import { registerFeedRoutes } from "./routes-feeds";
import { registerEventDetailJson, registerJsonRoutes } from "./routes-json";
import { registerRsvpRoutes } from "./routes-rsvp";
import { registerWriteRoutes } from "./routes-writes";
import type { App, SessionReader } from "./routes-shared";

export type { SessionReader } from "./routes-shared";
export { PUBLIC_EVENT_READS_PER_MINUTE, eventJson } from "./routes-shared";
export { registerFeedRoutes } from "./routes-feeds";
export { registerJsonRoutes } from "./routes-json";
export { registerRsvpRoutes } from "./routes-rsvp";
export { registerWriteRoutes } from "./routes-writes";

export function registerEventRoutes(
  app: App,
  readSession: SessionReader,
  readFragmentSession: SessionReader,
): void {
  registerJsonRoutes(app, readFragmentSession);
  registerFeedRoutes(app, readSession);
  registerEventDetailJson(app, readFragmentSession);
  registerWriteRoutes(app, readFragmentSession);
  registerRsvpRoutes(app, readFragmentSession);
}
