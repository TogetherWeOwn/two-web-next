import type { AccessSink } from "../access-log";
import type { Db } from "../db/index";

import type { checkJoinThrottle } from "../join/service";
import type { SessionStore } from "../sessions";
import type { MemberStatsSource } from "./stats";
import type { ProfileStore } from "./store";

export const SNOWFLAKE = /^\d{10,25}$/;

export type Verdict = Awaited<ReturnType<typeof checkJoinThrottle>>;

export type ProfileDeps = {
  sessionStore?: SessionStore;
  store?: ProfileStore;
  stats?: MemberStatsSource;
  accessLog?: AccessSink;
  throttle?: (bucket: string) => Promise<Verdict>;
};

export type Viewer = { id: string; username: string; member: boolean; moderator: boolean };
export type BoardViewEntry = {
  db: Db | null;
  boardKey: string;
  scope: string;
  season: string;
  resultCount: number;
};
