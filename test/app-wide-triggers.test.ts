import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
// Imports the built output; see device-oninit-no-product.test.ts for why.
import TeslemetryApp from "../.homeybuild/app.js";

// Intent, from counting runs on a Homey Pro: a trigger card whose device
// filter has no driver_id starts Flows only as an app trigger. That reaches
// every Flow on the card, so the app has to run only the ones naming the
// device that changed.

type Listener = (args: any, state: any) => Promise<boolean>;

const { flow } = JSON.parse(
  readFileSync(new URL("../app.json", import.meta.url), "utf8"),
);
const appWideCards = flow.triggers.filter((card: any) =>
  card.args?.some(
    (arg: any) => arg.type === "device" && !arg.filter.includes("driver_id="),
  ),
);

function registeredAppTriggers() {
  const listeners = new Map<string, Listener>();
  const ignored = () => ({ registerRunListener: () => {} });
  const app = Object.assign(Object.create(TeslemetryApp.prototype), {
    homey: {
      flow: {
        getActionCard: ignored,
        getConditionCard: ignored,
        getDeviceTriggerCard: ignored,
        getTriggerCard: (id: string) => ({
          registerRunListener: (listener: Listener) => listeners.set(id, listener),
        }),
      },
      __: (key: string) => key,
    },
    log: () => {},
  });
  app.registerFlowCards();
  return listeners;
}

test("every app-wide trigger card runs a Flow for the device that changed and for no other", async () => {
  const listeners = registeredAppTriggers();
  const changed = { name: "changed" };
  const other = { name: "other" };

  assert.ok(appWideCards.length > 0);
  for (const card of appWideCards) {
    const listener = listeners.get(card.id);
    assert.ok(listener, `${card.id} has no app trigger listener`);

    const threshold = card.args.find((arg: any) => arg.type !== "device");
    const args = threshold ? { [threshold.name]: 20 } : {};
    const state = card.id.endsWith("_above")
      ? { device: changed, previous: 10, current: 30 }
      : { device: changed, previous: 30, current: 10 };

    assert.equal(await listener({ ...args, device: changed }, state), true, `${card.id} skipped its own device`);
    assert.equal(await listener({ ...args, device: other }, state), false, `${card.id} ran for another device`);
  }
});
