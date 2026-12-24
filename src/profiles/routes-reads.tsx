import { renderNotFoundDocument } from "../error-responses";
import { databaseUnavailableBuffered } from "../errors";
import { bufferedMemberHtml, declareMemberResult } from "../member-reads";
import { cachedNotFoundSuggestions } from "../not-found-suggestions";
import { readJoinResult } from "../return-journey";
import { ProfilePage } from "./pages";
import { type Ctx, type ProfileApp, SNOWFLAKE } from "./routes-shared";
import type { ProfileStores } from "./routes-stores";
import { findSharedGames } from "./shared-games";

export function registerReadRoutes(app: ProfileApp, { storeFor, statsFor }: ProfileStores) {
  const render = async (c: Ctx, id: string) => {
    const notFound = async () =>
      bufferedMemberHtml(
        c,
        renderNotFoundDocument(await cachedNotFoundSuggestions(c.env, c.req.path)),
        404,
      );
    if (!SNOWFLAKE.test(id)) return notFound();
    const store = await storeFor(c);
    if (!store) return databaseUnavailableBuffered(c);
    const member = await store.find(id);
    declareMemberResult(member ? [member.id] : []);
    if (!member) return notFound();
    const viewer = c.get("viewer");
    const isOwner = viewer.id === member.id;
    const needsMatch = !isOwner && member.games.length > 0;
    const viewerRow = needsMatch ? await store.find(viewer.id) : null;
    const sharedGames = needsMatch ? findSharedGames(member.games, viewerRow?.games ?? []) : [];
    const joinResult = await readJoinResult(c);
    const stats = await statsFor(c, member.id);
    return bufferedMemberHtml(
      c,
      <ProfilePage
        member={member}
        stats={stats}
        isOwner={isOwner}
        isModerator={viewer.moderator}
        appUrl={c.env.APP_URL}
        joinResult={joinResult}
        sharedGames={sharedGames}
      />,
    );
  };

  app.get("/profile", (c) => render(c, c.get("viewer").id));
  app.get("/members/:user", (c) => render(c, c.req.param("user")));
}
