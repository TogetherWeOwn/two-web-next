import { redirect } from "@sveltejs/kit";
import { gamePicker } from "../../../../../src/game-picker";
import type { PageServerLoad } from "./$types";

export const csr = false;

export const load: PageServerLoad = ({ url, setHeaders }) => {
  const data = gamePicker(url.searchParams);
  setHeaders({ "cache-control": "no-store" });
  if (data.pick && !url.searchParams.has("game")) redirect(303, data.pick.href);
  return data;
};
