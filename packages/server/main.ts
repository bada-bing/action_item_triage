// Serves a collector's run to the page. The collector writes a file and the
// server reads it; nothing calls a collector and nothing waits for one.

import { watch } from "node:fs";
import { basename, dirname } from "node:path";
import { z } from "zod";
import { SlackRun } from "@ait/contract/slack";
import { Action } from "@ait/contract/source-item";
import type { Announcement } from "@ait/contract/announcement";
import { openBoard } from "./board.ts";

/** Which card, and the action I chose. It travels whole, so an argument I
 *  supplied arrives with it. */
const Body = z.object({ card_id: z.string(), action: Action });

/** Which run to serve: the Slack collector's current one, which it replaces
 *  with each new run. Absolute, since runs do not live in this repository —
 *  set in packages/server/.env. */
const RUN_FILE = process.env.TRIAGE_SLACK_CURRENT ?? "";
if (!RUN_FILE) {
  console.error("TRIAGE_SLACK_CURRENT is not set — put the Slack collector's current run in packages/server/.env");
  process.exit(1);
}
const PORT = Number(process.env.PORT ?? 4330);

/** Read at start, and again whenever the collector replaces the run. */
async function load(): Promise<SlackRun> {
  const file = Bun.file(RUN_FILE);
  if (!(await file.exists())) throw new Error(`no run at ${RUN_FILE}`);
  const parsed = SlackRun.safeParse(await file.json());
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `  ${issue.path.join(".") || "(root)"}: ${issue.message}`);
    throw new Error([`${RUN_FILE} does not match the contract:`, ...issues].join("\n"));
  }
  return parsed.data;
}

/** The one topic every open page subscribes to. */
const EVENTS = "board";

/** Say that the board changed, to whoever is listening and to nobody in
 *  particular: what changed is the board's business, and the page pulls it. */
function announce(announcement: Announcement): void {
  server.publish(EVENTS, JSON.stringify(announcement));
}

const run = await load().catch((failure: Error) => {
  console.error(failure.message);
  process.exit(1);
});
const board = openBoard(run, announce);

/** A run's own fields, which change only with the run; the cards go beside
 *  them. */
function fieldsOf({ items: _, ...fields }: SlackRun) {
  return fields;
}
let runFields = fieldsOf(run);

function respond() {
  return Response.json({ ...runFields, cards: board.cards });
}

const server = Bun.serve({
  port: PORT,
  routes: {
    "/api/board": () => respond(),
    "/api/events": (request, server) =>
      server.upgrade(request)
        ? undefined
        : new Response("expected a websocket", { status: 426 }),
    "/api/decision": {
      POST: async (request: Request) => {
        const decision = Body.safeParse(await request.json());
        if (!decision.success) {
          return Response.json({ error: "not a decision" }, { status: 400 });
        }
        const accepted = board.delegateAction(
          decision.data.card_id,
          decision.data.action,
        );
        if (!accepted) {
          return Response.json({ error: "refused" }, { status: 400 });
        }
        // The card is delegated and the executor is running. What it does with
        // the card is a later change, not this reply.
        return Response.json({ accepted: true }, { status: 202 });
      },
    },
  },
  websocket: {
    open: (socket) => {
      socket.subscribe(EVENTS);
    },
    // A page only listens: every decision it takes goes over HTTP.
    message: () => {},
  },
  fetch: () => new Response("not found", { status: 404 }),
});

console.log(`listening on ${server.url}  ${run.items.length} items from ${RUN_FILE}`);

/** The collector replaces the run by renaming a new file over it, so the
 *  folder is watched: a watch on the file itself ends with the first
 *  replacement. A run that cannot be read leaves the board as it is. */
watch(dirname(RUN_FILE), async (_event, name) => {
  if (name !== basename(RUN_FILE)) return;
  let next: SlackRun;
  try {
    next = await load();
  } catch (failure) {
    console.error(`kept the board: ${failure instanceof Error ? failure.message : failure}`);
    return;
  }
  if (next.collected_at === runFields.collected_at) return;
  runFields = fieldsOf(next);
  board.reload(next);
  console.log(`reloaded  ${next.items.length} items from ${RUN_FILE}`);
});
