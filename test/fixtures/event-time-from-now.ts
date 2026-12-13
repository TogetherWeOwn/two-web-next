export const timeFromNowIds = {
  button: "event-time-from-now-button",
  status: "event-time-from-now-status",
} as const;

export const timeFromNowWindow = {
  startsAt: "2030-03-10T09:30:00.000Z",
  endsAt: "2030-03-10T10:30:00.000Z",
  timezone: "America/Los_Angeles",
} as const;
export const timeFromNowServerTime = new Date("2030-03-01T12:00:00.000Z");

export const timeFromNowCases = [
  {
    name: "U2.3 just before start (ceil, never zero)",
    now: "2030-03-10T09:29:59.999Z",
    state: /starts? in\b/i,
    distances: [/starts? in 1 minute\b/i, /ends? in 1 hour(?:,| and)? 1 minute\b/i],
  },
  {
    name: "U2.3 exact start is underway",
    now: "2030-03-10T09:30:00.000Z",
    state: /underway|in progress|has started/i,
    distances: [/ends? in 1 hour\b/i],
  },
  {
    name: "U2.3 just after start is underway",
    now: "2030-03-10T09:30:00.001Z",
    state: /underway|in progress|has started/i,
    distances: [/ends? in 1 hour\b/i],
  },
  {
    name: "U2.3 just before end (ceil, never zero)",
    now: "2030-03-10T10:29:59.999Z",
    state: /underway|in progress|has started/i,
    distances: [/ends? in 1 minute\b/i],
  },
  {
    name: "U2.3 exact end is ended",
    now: "2030-03-10T10:30:00.000Z",
    state: /ended|has finished/i,
    distances: [],
  },
  {
    name: "U2.3 just after end is ended",
    now: "2030-03-10T10:30:00.001Z",
    state: /ended|has finished/i,
    distances: [],
  },
  {
    name: "U2.3 whole minutes",
    now: "2030-03-10T09:28:00.000Z",
    state: /starts? in\b/i,
    distances: [/starts? in 2 minutes\b/i, /ends? in 1 hour(?:,| and)? 2 minutes\b/i],
  },
  {
    name: "U2.3 fractional minute rounds up consistently",
    now: "2030-03-10T09:28:59.999Z",
    state: /starts? in\b/i,
    distances: [/starts? in 2 minutes\b/i, /ends? in 1 hour(?:,| and)? 2 minutes\b/i],
  },
  {
    name: "U2.3 whole hours",
    now: "2030-03-10T07:30:00.000Z",
    state: /starts? in\b/i,
    distances: [/starts? in 2 hours\b/i, /ends? in 3 hours\b/i],
  },
  {
    name: "U2.3 days hours and minutes",
    now: "2030-03-08T06:26:00.000Z",
    state: /starts? in\b/i,
    distances: [
      /starts? in 2 days(?:,| and)? 3 hours(?:,| and)? 4 minutes\b/i,
      /ends? in 2 days(?:,| and)? 4 hours(?:,| and)? 4 minutes\b/i,
    ],
  },
  {
    name: "U2.3 elapsed event gives useful end distance",
    now: "2030-03-10T13:34:00.000Z",
    state: /ended|has finished/i,
    distances: [/3 hours(?:,| and)? 4 minutes ago\b/i],
  },
  {
    name: "U2.3 spring DST gap is one elapsed hour, not two wall hours",
    now: "2030-03-10T09:00:00.000Z",
    state: /starts? in\b/i,
    distances: [/starts? in 30 minutes\b/i, /ends? in 1 hour(?:,| and)? 30 minutes\b/i],
  },
  {
    name: "U2.3 autumn repeated hour still has thirty minutes left",
    now: "2030-11-03T09:00:00.000Z",
    startsAt: "2030-11-03T08:30:00.000Z",
    endsAt: "2030-11-03T09:30:00.000Z",
    state: /underway|in progress|has started/i,
    distances: [/ends? in 30 minutes\b/i],
  },
] as const;
