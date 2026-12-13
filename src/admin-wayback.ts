export interface AdminWayBack {
  href: string;
  label: string;
}

export function adminWayBackForStatus(status: number, path: string): AdminWayBack | null {
  if (status !== 429) return null;
  return adminWayBack(path);
}

export function adminWayBack(path: string): AdminWayBack | null {
  const clean = path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
  if (clean !== "/admin" && !clean.startsWith("/admin/")) return null;
  if (clean === "/admin/events") {
    return { href: "/admin/events/new", label: "Back to the new event form" };
  }
  const event =
    /^\/admin\/events\/([^/]+)(\/publish|\/cancel|\/duplicate|\/rsvp-pause|\/rsvp-reopen)?$/.exec(
      clean,
    );
  if (event) {
    return { href: `/admin/events/${event[1]}`, label: "Back to the event editor" };
  }
  if (clean === "/admin/featured") {
    return { href: "/admin/featured/new", label: "Back to the new featured form" };
  }
  const featured = /^\/admin\/featured\/([^/]+)(\/delete)?$/.exec(clean);
  if (featured) {
    return { href: `/admin/featured/${featured[1]}`, label: "Back to the featured editor" };
  }
  const redispatch = /^\/admin\/queue\/failed\/([^/]+)\/redispatch$/.exec(clean);
  if (redispatch) {
    return {
      href: `/admin/queue/failed/${redispatch[1]}/preview`,
      label: "Back to the queue preview",
    };
  }
  return { href: "/admin", label: "Back to the admin dashboard" };
}
