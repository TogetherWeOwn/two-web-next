import { isDeepStrictEqual } from "node:util";
import { parseWindowStartIso } from "./gradual-promote/gradual-promote.mjs";

const REFUSED = "Staging E2E reservation binding refused";

function e2eTime(value) {
  if (
    typeof value !== "string" ||
    (value.length !== 20 && value.length !== 24) ||
    !value.endsWith("Z")
  ) {
    throw new Error(REFUSED);
  }
  return parseWindowStartIso(value);
}

export function bindStagingE2eReservation(receipt, evidence) {
  try {
    const { before: startRead, after: completionRead, admission } = evidence;
    if (Object.hasOwn(receipt, "reservation")) throw new Error(REFUSED);
    if (startRead === null && completionRead === null) return receipt;

    const snapshot = ({ record, verifiedOwnerId }) => structuredClone({ record, verifiedOwnerId });
    const before = snapshot(startRead);
    const after = snapshot(completionRead);
    receipt = structuredClone(receipt);
    const startedAtMs = e2eTime(receipt.e2e.startedAt);
    const completedAtMs = e2eTime(receipt.e2e.completedAt);
    const reservation = admission.parseStagingReservation(before.record);
    const observed = { sha: receipt.sha, allocationId: receipt.allocationId };
    const admits = (snapshot, nowMs) =>
      admission.canAdmitStagingOperation(snapshot.record, {
        operation: "e2e",
        nowMs,
        verifiedOwnerId: snapshot.verifiedOwnerId,
        observed,
        e2eSha: receipt.sha,
      }) === true;

    if (
      startedAtMs >= completedAtMs ||
      reservation.sha !== receipt.sha ||
      reservation.allocationId !== receipt.allocationId ||
      completedAtMs >= reservation.expiresAtMs ||
      !isDeepStrictEqual(reservation, admission.parseStagingReservation(after.record)) ||
      !admits(before, startedAtMs) ||
      !admits(after, completedAtMs)
    ) {
      throw new Error(REFUSED);
    }

    return { ...receipt, reservation };
  } catch {
    throw new Error(REFUSED);
  }
}
