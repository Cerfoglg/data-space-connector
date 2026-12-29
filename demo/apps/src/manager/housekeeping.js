// What the company manager does while no command runs. Contract-management, which reports the orders of
// the marketplace to the sellers' connector, sometimes does that twice or without effect. This puts it right.
import { setTimeout as pause } from "node:timers/promises";

import { createCaller } from "../shared/http.js";
import { isMain, log } from "../shared/web.js";
import { connect } from "./connect.js";

const EVERY_MS = 10_000;
const GRACE_MS = 5_000;
// after 15 seconds, then twice as long each time, for about a quarter of an hour
const NEXT_REPORT_MS = 15_000;
const MOST_REPORTS = 7;

export function createHousekeeping({ manager, marketplace, graceMs = GRACE_MS, now = Date.now }) {
  const reports = new Map(); // for each order that was reported again: how often, and when it may be next
  let lastProblem;

  const isDue = ({ id }) => {
    const { count = 0, next = 0 } = reports.get(id) ?? {};
    return count < MOST_REPORTS && now() >= next;
  };

  /**
   * An order opens the data through a rule at the connector. The rule is missing if the connector did
   * not answer for a while. It can also get lost: the beginning and the completion of an order are
   * reported at almost the same time, and the first removes the rule that the second has made.
   */
  async function repeatReports() {
    if (!(await manager.ordersWithoutRule()).some(isDue)) return;
    // the first report may still be on its way
    await pause(graceMs);
    for (const order of (await manager.ordersWithoutRule()).filter(isDue)) {
      const { count } = reports.get(order.id) ?? { count: 0 };
      reports.set(order.id, { count: count + 1, next: now() + NEXT_REPORT_MS * 2 ** count });
      try {
        await marketplace.reportAgain(order);
        log("order_reported_again", { order: order.id });
      } catch (error) {
        log("order_report_failed", { order: order.id, detail: error.message });
      }
    }
  }

  return async function tidyUp() {
    try {
      const registrations = await marketplace.removeDoubles();
      if (registrations > 0) log("doubles_removed", { registrations });
      await repeatReports();
      lastProblem = undefined;
    } catch (error) {
      // the marketplace may be starting, and the next round comes soon
      if (error.message !== lastProblem) log("tidying_failed", { detail: error.message });
      lastProblem = error.message;
    }
  };
}

if (isMain(import.meta.url)) {
  process.on("SIGTERM", () => process.exit(0));
  // one attempt is enough, because the next round is the next attempt
  const tidyUp = createHousekeeping(connect({ call: createCaller({ attempts: 1 }) }));
  for (;;) {
    await tidyUp();
    await pause(EVERY_MS);
  }
}
