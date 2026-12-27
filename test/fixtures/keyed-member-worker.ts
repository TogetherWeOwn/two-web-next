import { requestContext } from "../../src/http/context";
import type { Env } from "../../src/env";
import {
  bufferedMemberText,
  declareMemberResult,
  memberReadBoundary,
} from "../../src/member-reads";
import type { AccessEntry } from "../../src/access-log";

let pulls = 0;
const entries: AccessEntry[] = [];

export default {
  async fetch(request: Request, env: Env) {
    const path = new URL(request.url).pathname;
    if (path === "/state") return Response.json({ pulls, entries: entries.length });
    if (!path.startsWith("/reads/")) return new Response(null, { status: 404 });
    const c = requestContext(request, { env });
    await memberReadBoundary(
      c,
      {
        viewer: "100000000000000102",
        resource: "member",
        action: "list",
        route: "test.workerd.members",
      },
      async (entry) => {
        entries.push(entry);
        return true;
      },
      async () => {
        if (path === "/reads/buffered") {
          bufferedMemberText(c, "known buffered bytes");
          return;
        }
        if (path === "/reads/ordinary") {
          c.res = new Response("unclassified sensitive token");
          return;
        }
        if (path === "/reads/declared") {
          declareMemberResult(["100000000000000101"]);
          bufferedMemberText(c, "previous buffer cannot authorize a replacement");
        }
        c.res = new Response(
          new ReadableStream(
            {
              pull(controller) {
                pulls++;
                controller.enqueue(new TextEncoder().encode("stream-sensitive-token"));
                controller.close();
              },
            },
            { highWaterMark: 0 },
          ),
        );
      },
    );
    return c.res;
  },
};
