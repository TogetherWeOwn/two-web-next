export const SUBSCRIPTION_SERVICES = {
  "game-pass": "Game Pass Ultimate",
  "ps-plus": "PlayStation Plus",
  "ea-play": "EA Play",
  "ubisoft-plus": "Ubisoft+",
} as const;

export type SubscriptionService = keyof typeof SUBSCRIPTION_SERVICES;

export function subscriptionService(value: string): SubscriptionService | undefined {
  return Object.hasOwn(SUBSCRIPTION_SERVICES, value) ? (value as SubscriptionService) : undefined;
}
