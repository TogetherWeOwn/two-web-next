import { renderDate } from "../../../../../src/render-clock";
import { error, redirect } from "@sveltejs/kit";
import { env } from "cloudflare:workers";
import type { PageServerLoad } from "./$types";
import {
  eventDetailConsumesFlash,
  eventDetailErrorPayload,
  kitEventDetailStore,
  resolveKitEventDetail,
} from "../../../../../src/events/kit-detail";
import { JOIN_RESULT_COOKIE } from "../../../../../src/return-journey";
import { composeLifeline } from "#lib/lifeline.ts";

export const csr = false;

export const load: PageServerLoad = async ({
  params,
  url,
  request,
  locals,
  cookies,
  setHeaders,
}) => {
  const now =
    typeof __TWO_LOCAL_CAPTURE__ !== "undefined" && __TWO_LOCAL_CAPTURE__ === true
      ? renderDate(request, env)
      : new Date();
  const outcome = await resolveKitEventDetail({
    key: params.key ?? "",
    now,
    search: url.search,
    path: url.pathname,
    env,
    session: { status: locals.status ?? "unknown", session: locals.session ?? null },
    joinResult: locals.joinResult ?? null,
    setHeaders,
    store: kitEventDetailStore(env),
    requestId: locals.requestId,
  });
  if (outcome.kind === "redirect") redirect(301, outcome.location);
  if (outcome.kind === "gone" || outcome.kind === "missing") {
    const { status, body } = eventDetailErrorPayload(outcome);
    error(status, body);
  }
  if (outcome.kind === "forbidden") error(403, "Forbidden");
  if (outcome.kind === "unavailable") error(503, "Events temporarily unavailable");
  if (eventDetailConsumesFlash(outcome, request.method)) {
    cookies.delete(JOIN_RESULT_COOKIE, {
      path: "/",
      secure: true,
      httpOnly: true,
      sameSite: "lax",
    });
  }
  const { model } = outcome;
  if (
    env.DISCORD_LIVE_SOCKET_ENABLED === "true" &&
    (locals.status === "guest" || locals.status === "authenticated") &&
    !model.viewerMember &&
    !model.review &&
    !model.isEnded &&
    model.status === "published"
  ) {
    return { model, publicVoiceEnabled: true };
  }
  if (!model.viewerMember || model.review || (model.status !== "published" && !model.isEnded)) {
    return { model };
  }
  const startsAt = Date.parse(model.timeDatetime);
  const endsAt = Date.parse(model.endsAt);
  if (!(startsAt < endsAt)) return { model };

  return {
    model,
    lifeline: composeLifeline({ eventKey: model.eventKey, startsAt, endsAt }, {}, now.getTime(), [
      "counting",
    ]),
  };
};
