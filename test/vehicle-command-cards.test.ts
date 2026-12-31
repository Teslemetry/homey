import test from "node:test";
import assert from "node:assert/strict";
// Imports the built output; see device-oninit-no-product.test.ts for why.
import TeslemetryApp from "../.homeybuild/app.js";
import VehicleDevice from "../.homeybuild/drivers/vehicle/device.js";
import { RealTeslemetry } from "./support/teslemetry-api-stub.js";
import triggerCards from "./support/triggerCards.ts";

/**
 * Intent: the vehicle commands Homey lacked are Flow cards, and each one sends
 * Teslemetry the command and body it documents. The card's own listener, the
 * real device method and the real SDK run over a stubbed fetch, so the request
 * that leaves Homey is what gets asserted.
 */
const VIN = "7G2CEHED0RA000001";

function createHarness(respond: () => Response = () => Response.json({ response: { result: true, reason: "" } })) {
  const listeners: Record<string, (args: unknown) => Promise<unknown>> = {};
  const card = (id: string) => ({
    registerRunListener: (listener: (args: unknown) => Promise<unknown>) => {
      listeners[id] = listener;
    },
  });
  const unregistered = () => ({ registerRunListener: () => {} });
  const app = Object.assign(Object.create(TeslemetryApp.prototype), {
    homey: {
      flow: { getActionCard: card, getConditionCard: unregistered, ...triggerCards(unregistered) },
      __: (key: string) => key,
    },
    log: () => {},
  });
  app.registerFlowCards();

  const silent = () => {};
  const teslemetry = new RealTeslemetry("token", {
    logger: { info: silent, error: silent, warn: silent, debug: silent },
  });
  const homeyApp: { teslemetry?: unknown } = { teslemetry };
  const device = Object.assign(new VehicleDevice(), {
    homey: { app: homeyApp, __: (key: string) => key },
    vehicle: { api: teslemetry.api.getVehicle(VIN) },
    getData: () => ({ vin: VIN }),
    log: silent,
    error: silent,
  });

  async function run(id: string, args: Record<string, unknown> = {}) {
    const sent: unknown[][] = [];
    const originalFetch = global.fetch;
    global.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const body = await request.text();
      assert.equal(request.headers.get("authorization"), "Bearer token");
      sent.push([request.method, new URL(request.url).pathname, body ? JSON.parse(body) : undefined]);
      return respond();
    }) as typeof fetch;
    try {
      await listeners[id]({ device, ...args });
    } finally {
      global.fetch = originalFetch;
    }
    return sent;
  }
  return { run, homeyApp };
}

const custom = (name: string) => `/api/1/vehicles/${VIN}/custom_command/${name}`;
const command = (name: string) => `/api/1/vehicles/${VIN}/command/${name}`;

for (const [id, args, path, body] of [
  ["start_light_show", { show: 2, dance: true }, custom("start_light_show"), { show_index: 2, dance_moves: true }],
  ["stop_light_show", {}, custom("stop_light_show"), undefined],
  ["set_low_power_mode", { state: "on" }, custom("set_low_power_mode"), { on: true }],
  ["set_keep_accessory_power", { state: "off" }, custom("set_keep_accessory_power_mode"), { on: false }],
  ["set_air_recirculation", { state: "on" }, custom("hvac_recirculation"), { on: true }],
  ["save_dashcam_clip", {}, custom("dashcam_save"), undefined],
  ["play_video", { url: " https://youtu.be/dQw4w9WgXcQ " }, custom("play_video"), { url: "https://youtu.be/dQw4w9WgXcQ" }],
  ["play_boombox_sound", { sound: "2000" }, command("remote_boombox"), { sound: 2000 }],
  ["play_boombox_sound", { sound: "0" }, command("remote_boombox"), { sound: 0 }],
  ["play_next_favorite", {}, command("media_next_fav"), undefined],
  ["play_previous_favorite", {}, command("media_prev_fav"), undefined],
  ["navigate_to_coordinates", { lat: -27.4698, lon: 153.0251 }, command("navigation_gps_request"), { lat: -27.4698, lon: 153.0251, order: 1 }],
  ["set_speed_limit", { speed: 100 }, command("speed_limit_set_limit"), { limit_mph: 62 }],
  ["set_lightbar", { light: "middle", state: "on" }, custom("set_lightbar_middle"), { on: true }],
  ["set_lightbar", { light: "ditch", state: "off" }, custom("set_lightbar_ditch"), { on: false }],
  ["set_outlets", { outlets: "cabin_and_bed" }, custom("set_outlets"), { outlet_request: "cabin_and_bed" }],
  ["set_outlet_battery_limit", { percentage: 30 }, custom("set_outlet_soc_limit"), { percent: 30 }],
  ["set_power_feed", { feed: "feed_1_and_feed_2" }, custom("set_power_feed"), { power_feed_request: "feed_1_and_feed_2" }],
  ["set_power_feed_battery_limit", { percentage: 25 }, custom("set_power_feed_soc_limit"), { percent: 25 }],
  ["set_bed_light_auto", { state: "on" }, custom("set_truck_bed_light_auto"), { on: true }],
  ["set_tent_mode", { state: "off" }, custom("set_tent_mode"), { on: false }],
  ["set_powershare", { state: "on" }, custom("set_powershare_request"), { request: "on" }],
  ["set_powershare_discharge_limit", { percentage: 40 }, custom("set_powershare_discharge_limit"), { percent: 40 }],
] as const) {
  test(`the ${id} card sends ${path.split("/").pop()} ${JSON.stringify(body) ?? ""}`, async () => {
    assert.deepEqual(await createHarness().run(id, args), [["POST", path, body]]);
  });
}

test("a car that refuses a command fails the card with the car's reason", async () => {
  const { run } = createHarness(() => Response.json({ response: { result: false, reason: "not_supported" } }));
  await assert.rejects(run("set_tent_mode", { state: "on" }), /not_supported/);
});

test("a card run before Homey has connected to Teslemetry says so", async () => {
  const { run, homeyApp } = createHarness();
  homeyApp.teslemetry = undefined;
  await assert.rejects(run("set_outlets", { outlets: "off" }), { message: "error.teslemetry_connecting" });
});
