export const KIT_HOTZONE_SIGNAL_ROUTE = {
  method: "GET",
  path: "/hotzones/:signal",
  enabled: true,
  reads: "public",
} as const;
