import { inject } from "vitest";
import type {} from "./site-pages-context";

interface KitServer {
  init(options: { env: object }): Promise<void>;
  respond(request: Request, options: object): Promise<Response>;
}

export const { server } = (await import(/* @vite-ignore */ inject("kitApp"))) as {
  server: KitServer;
};
await server.init({ env: {} });
