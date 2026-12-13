const STUB_ORIGIN = "https://bot-stub.invalid/";
const realFetch = globalThis.fetch;
const seenAnnouncementKeys = new Set();

function envelope(result, { replayed = false } = {}) {
  return new Response(JSON.stringify({ ok: true, result, request_id: "stub-request" }), {
    status: 200,
    headers: {
      "content-type": "application/json",
      ...(replayed ? { "Idempotent-Replay": "true" } : {}),
    },
  });
}

function refusal() {
  return new Response(
    JSON.stringify({
      ok: false,
      error: { code: "action_not_allowed", message: "stub: unknown action", retryable: false },
      request_id: "stub-request",
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

globalThis.fetch = async (url, init = {}) => {
  if (!String(url).startsWith(STUB_ORIGIN)) return realFetch(url, init);
  const payload = JSON.parse(String(init.body ?? "{}"));
  const headers = init.headers ?? {};
  const key = headers["Idempotency-Key"] ?? "";
  switch (payload.action) {
    case "role.assign":
      return envelope({ outcome: "assigned" });
    case "announcement.post": {
      const replayed = seenAnnouncementKeys.has(key);
      seenAnnouncementKeys.add(key);
      return envelope({ message_id: `stub-${String(key).slice(0, 8)}` }, { replayed });
    }
    case "event.upsert":
      return envelope({ outcome: "created", event_id: "stub-event-1" });
    default:
      return refusal();
  }
};
