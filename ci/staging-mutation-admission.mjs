const REFUSED = "Staging mutation reservation check refused";

export async function assertStagingMutationAllowed(options) {
  try {
    const { verifiedCaller, reservationStore, canAdmitStagingOperation, now = Date.now } = options;
    const { operation, verifiedOwnerId } = verifiedCaller;
    if (operation === "mutation" && Number.isSafeInteger(verifiedOwnerId) && verifiedOwnerId > 0) {
      const record = await reservationStore.readLease();
      if (
        record !== undefined &&
        canAdmitStagingOperation(record, { operation, nowMs: now(), verifiedOwnerId }) === true
      ) {
        return;
      }
    }
  } catch {
    throw new Error(REFUSED);
  }
  throw new Error(REFUSED);
}
