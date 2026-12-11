export async function acquireStagingReservation(
  { verified, proposed },
  { parseLease, inMutationLane, observeAllocation, now, reservationStore },
) {
  const record = { ...proposed };
  const lease = parseLease(record);
  if (
    verified?.sha !== lease.sha ||
    verified?.allocationId !== lease.allocationId ||
    verified?.ownerId !== lease.ownerId
  ) {
    return "unverified-lease";
  }

  return inMutationLane(async () => {
    const observed = await observeAllocation();
    if (observed?.sha !== lease.sha || observed?.allocationId !== lease.allocationId) {
      return "staging-allocation-changed";
    }

    const nowMs = now();
    if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new Error("Invalid staging lease clock");
    if (nowMs < lease.issuedAtMs || nowMs >= lease.expiresAtMs) return "lease-inactive";

    const committed = await reservationStore.compareAndSwapLease(null, record);
    return committed === true ? "acquired" : "lease-conflict";
  });
}
