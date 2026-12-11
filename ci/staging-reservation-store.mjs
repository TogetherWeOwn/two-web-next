import { isDeepStrictEqual } from "node:util";

const MAX_RECORD_LENGTH = 256;

export function createStagingReservationStore({ store, parseLease }) {
  async function readRecord(tx) {
    const value = await tx.read();
    if (value === null) return null;
    if (typeof value !== "string" || value.length > MAX_RECORD_LENGTH) {
      throw new Error("Invalid stored staging reservation");
    }
    let record;
    try {
      record = JSON.parse(value);
    } catch {
      throw new Error("Invalid stored staging reservation JSON");
    }
    return { record, identity: parseLease(record) };
  }

  return {
    readLease() {
      return store.transaction(async (tx) => {
        const current = await readRecord(tx);
        return current === null ? null : current.record;
      });
    },

    async compareAndSwapLease(expected, replacement) {
      const expectedIdentity = expected === null ? null : parseLease(expected);
      let value = null;
      if (replacement !== null) {
        parseLease(replacement);
        value = JSON.stringify(replacement);
        if (value.length > MAX_RECORD_LENGTH) throw new Error("Staging reservation is too large");
      }
      return store.transaction(async (tx) => {
        const current = await readRecord(tx);
        const currentIdentity = current === null ? null : current.identity;
        if (!isDeepStrictEqual(currentIdentity, expectedIdentity)) return false;
        if (value !== null) await tx.write(value);
        else if (current !== null) await tx.delete();
        return true;
      });
    },
  };
}
