function sameLease(a, b) {
  return (
    a.ownerId === b.ownerId &&
    a.sha === b.sha &&
    a.allocationId === b.allocationId &&
    a.issuedAtMs === b.issuedAtMs &&
    a.expiresAtMs === b.expiresAtMs
  );
}

export function createStagingLeaseLifecycle({
  inMutationLane,
  readLease,
  writeLease,
  deleteLease,
  parseLease,
  now,
}) {
  function withStoredLease(change) {
    return inMutationLane(async () => {
      const stored = await readLease();
      if (stored === null) return "absent";
      return change(parseLease(stored));
    });
  }

  function readClock() {
    const nowMs = now();
    if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new Error("Invalid staging lease clock");
    return nowMs;
  }

  function retire(record, expiredOnly) {
    const expected = parseLease(record);
    return withStoredLease(async (current) => {
      if (!sameLease(current, expected)) return "different-lease";
      if (expiredOnly && readClock() < current.expiresAtMs) return "not-expired";
      await deleteLease();
      return "released";
    });
  }

  return {
    async replaceExpired(expected, replacement) {
      const previous = parseLease(expected);
      const next = parseLease(replacement);
      const record = { ...replacement };
      return withStoredLease(async (current) => {
        const matchesPrevious = sameLease(current, previous);
        if (!matchesPrevious && !sameLease(current, next)) return "different-lease";
        const nowMs = readClock();
        if (nowMs < previous.expiresAtMs) return "not-expired";
        if (nowMs < next.issuedAtMs || nowMs >= next.expiresAtMs) return "replacement-inactive";
        if (next.issuedAtMs < previous.expiresAtMs) return "replacement-issued-before-expiry";
        if (!matchesPrevious) return "already-replaced";
        await writeLease(record);
        return "replaced";
      });
    },
    async release(expected) {
      return retire(expected, false);
    },
    async cleanupExpired(expected) {
      return retire(expected, true);
    },
  };
}
