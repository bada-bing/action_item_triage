// A board is one card per item in the collector's run, plus what I decided
// about each. It lives only in memory: restarting ends the sitting, and an
// undisposed card comes back next time because its notification is still
// uncleared.

import type { ActionCard } from "@ait/contract/action-card";
import type { Announcement } from "@ait/contract/announcement";
import type { Action } from "@ait/contract/source-item";
import type { SlackItem, SlackRun } from "@ait/contract/slack";
import { createErrand } from "./executors/create-errand.ts";

/** What carries each action out. An action with no executor is refused rather
 *  than accepted and left half done. */
const executors: Record<
  string,
  (item: SlackItem, action: Action) => Promise<void>
> = {
  // Dismissing is the decision itself: nothing outside the board changes.
  dismiss: async () => {},
  "create-errand": createErrand,
};

/** `announce` is called once per change, whatever it moved, with a line for
 *  whoever reads the socket. */
export function openBoard(
  run: SlackRun,
  announce: (announcement: Announcement) => void,
) {
  const cards: ActionCard<SlackItem>[] = run.items.map((item) => ({
    item,
    state: "later",
    decision: null,
    annotation: null,
  }));

  /** If no card is `now`, make the first `later` one now. Items arrive newest
   *  first, so that is the one up, and running this after every change is what
   *  makes finishing or delegating advance the queue. */
  function ensureBoardHasNowCard(): void {
    if (cards.some((card) => card.state === "now")) return;
    const next = cards.find((card) => card.state === "later");
    if (next) next.state = "now";
  }

  ensureBoardHasNowCard();

  /** Run the executor and write where the card landed: `done` if the action
   *  resolves it, otherwise back with me. Nobody is waiting for this, so a
   *  failure is written onto the card rather than thrown. */
  async function executeAction(
    card: ActionCard<SlackItem>,
    action: Action,
    execute: (item: SlackItem, action: Action) => Promise<void>,
  ): Promise<void> {
    try {
      await execute(card.item, action);
    } catch (failure) {
      const why = failure instanceof Error ? failure.message : String(failure);
      console.error(`${action.name} failed on ${card.item.id}:`, failure);
      card.state = "now";
      card.decision = null;
      card.annotation = `${action.name} failed: ${why}`;
      announce({
        kind: "action-failed",
        because: `${action.name} failed on ${card.item.id}: ${why}`,
      });
      return;
    }

    card.state = action.resolves ? "done" : "now";
    card.decision = action.resolves ? action : null;
    card.annotation = null;
    ensureBoardHasNowCard();
    announce({
      kind: "action-finished",
      because: `${action.name} finished on ${card.item.id}, card ${card.state}`,
    });
  }

  return {
    cards,

    /** Delegate the card and say whether that happened; the executor runs on
     *  its own, since how long it takes is not the decision's concern. */
    delegateAction(id: string, action: Action): boolean {
      // None of the three can be reached through the page: an unknown card or
      // action is a bug, and a card that is not mine has already been decided.
      const card = cards.find((c) => c.item.id === id);
      if (!card) {
        console.error(`no such card: ${id}`);
        return false;
      }
      if (card.state !== "now") {
        console.error(`card ${id} is ${card.state}, not now`);
        return false;
      }
      const execute = executors[action.name];
      if (!execute) {
        console.error(`unknown action: ${action.name}`);
        return false;
      }

      // A decision is a fresh attempt, so whatever the last one said is gone.
      card.state = "delegated";
      card.decision = action;
      card.annotation = null;
      ensureBoardHasNowCard();

      announce({
        kind: "action-delegated",
        because: `${action.name} delegated on ${id}`,
      });

      void executeAction(card, action, execute);
      return true;
    },

    /** Take the collector's next run. A card whose item is still in it keeps
     *  what I decided, with the item as the run now has it; a card whose item
     *  is gone leaves, since its notification was cleared; a new item comes in
     *  as later. The cards stay the same objects, so an executor still running
     *  writes onto the card the board shows. */
    reload(next: SlackRun): void {
      const kept = new Map(cards.map((card) => [card.item.id, card]));
      const fresh = next.items.map((item): ActionCard<SlackItem> => {
        const card = kept.get(item.id);
        if (!card) return { item, state: "later", decision: null, annotation: null };
        card.item = item;
        return card;
      });
      cards.splice(0, cards.length, ...fresh);
      ensureBoardHasNowCard();
      announce({
        kind: "run-reloaded",
        because: `run of ${next.collected_at}: ${fresh.length} cards, ${next.items.filter((item) => !kept.has(item.id)).length} new`,
      });
    },
  };
}
