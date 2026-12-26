export const profileWritePath = /^\/members\/[^/]+$/;

export const KIT_PROFILE_WRITE_PATH = "/members/:user";
export const KIT_PROFILE_WRITE_ROUTE_ID = "/members/[user]";

function matchesProfileEndpoint(decoded: string, raw: string) {
  return profileWritePath.test(decoded) && !/%2f/i.test(raw);
}

export const KIT_PROFILE_WRITE_ROUTES = ["PATCH", "POST"].map(
  (method) =>
    ({
      method,
      path: KIT_PROFILE_WRITE_PATH,
      enabled: true,
      reads: "public",
      dynamic: {
        id: KIT_PROFILE_WRITE_ROUTE_ID,
        encoding: "decoded",
        matches: matchesProfileEndpoint,
      },
    }) as const,
);
