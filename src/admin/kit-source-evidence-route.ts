import { SOURCE_EVIDENCE_REFUSED_METHODS } from "./source-evidence";

export const KIT_SOURCE_EVIDENCE_ROUTES = ["GET", ...SOURCE_EVIDENCE_REFUSED_METHODS].map(
  (method) =>
    ({
      method,
      path: "/admin/queue/source-evidence/:id",
      enabled: true,
      reads: "public",
      dynamic: {
        id: "/admin/queue/source-evidence/[id]",
        encoding: "decoded",
        matches: (decoded: string) => /^\/admin\/queue\/source-evidence\/[^/]+$/.test(decoded),
      },
    }) as const,
);
