import { botFeed, feedRequest, GUILD } from "../../../test/fixtures/discord-live.ts";
import { cookieFor } from "../../../test/helpers/member-data.ts";

/** Posts the whole picture after each change, like the real bot, and also every two seconds. */
export function startBot(origin) {
  let picture = botFeed({ guild_id: GUILD });
  let connected = true;
  const post = async () => {
    if (!connected) return;
    // The Worker is away during a restart. The next post repairs it.
    await fetch(feedRequest({ ...picture, seq: Date.now() }, { origin })).catch(() => {});
  };
  const heartbeat = setInterval(post, 2_000);
  return {
    async change(edit) {
      picture = structuredClone(picture);
      edit(picture);
      await post();
    },
    connect(value) {
      connected = value;
      return post();
    },
    stop: () => clearInterval(heartbeat),
  };
}

export async function signIn(open, sessions, actor) {
  const context = await open();
  const [name, value] = (await cookieFor(sessions, actor)).split(/=(.*)/s);
  await context.addCookies([
    { name, value, domain: "127.0.0.1", path: "/", secure: true, httpOnly: true },
  ]);
  return context.newPage();
}
