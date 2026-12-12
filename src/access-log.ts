export type AccessDecl = {
  resource: string;
  action: "view" | "list";
  route: string;
  subjects: string[];
  auditWithoutSubjects?: true;
};

export type AccessEntry = {
  viewerDiscordId: string;
  viewerUserId: string | null;
  resource: string;
  action: string;
  subjectUserIds: string[];
  route: string | null;
  auditWithoutSubjects?: true;
};

export type AccessSink = (entry: AccessEntry) => Promise<boolean>;

export const MEMBER_ACCESS_AUDIT_TIMEOUT_MS = 5000;

export async function withAccessAuditDeadline<T>(pending: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  pending.catch(() => {});
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("member access audit timed out")),
      MEMBER_ACCESS_AUDIT_TIMEOUT_MS,
    );
  });
  try {
    return await Promise.race([pending, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
