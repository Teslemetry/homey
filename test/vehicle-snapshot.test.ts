// A connect-time snapshot arrives one cached field at a time, oldest first,
// and must neither fire Flow cards for values that never changed nor revive
// an ended trip. Drives the REAL TeslemetryStream (_dispatch, cache, per-VIN
// emitters) into the compiled VehicleDevice; only the Homey runtime surface
// is stubbed.
import test from "node:test";
import assert from "node:assert/strict";
import { TeslemetryStream } from "./support/teslemetry-api-stub.js";
// Imports the built output; see device-oninit-no-product.test.ts for why.
import VehicleDevice from "../.homeybuild/drivers/vehicle/device.js";

const VIN = "LRW3F7EK4NC000001";

const flush = () => new Promise((resolve) => setImmediate(resolve));

function createWorld(saved: Record<string, unknown>) {
  const logger = { info() {}, error() {}, warn() {}, debug() {} };
  const root: Record<string, unknown> = { logger };
  const stream = new TeslemetryStream(root, { cache: true });
  root.sse = stream;
  const sse = stream.getVehicle(VIN);
  // Every field already "configured", so onSignal()'s addField() resolves
  // immediately instead of scheduling a real PATCH /api/config call.
  sse.fields = new Proxy({}, { get: () => ({ interval_seconds: 1 }) });

  const tiles = { ...saved };
  const changes: Array<[string, unknown]> = [];
  const cards: Array<[string, unknown]> = [];
  const timers = new Map<number, () => void>();
  let lastTimer = 0;
  const device: any = Object.assign(new VehicleDevice(), {
    homey: {
      app: {
        products: {
          vehicles: {
            [VIN]: {
              vin: VIN,
              sse,
              api: {},
              metadata: {
                access: true,
                fleet_telemetry: "1.1.0",
                polling: false,
                config: { rhd: true, rear_seat_heaters: 1, can_actuate_trunks: true },
              },
            },
          },
        },
        isReady: () => true,
      },
      __: (key: string) => key,
      flow: {
        getDeviceTriggerCard: (id: string) => ({
          trigger: async (_device: unknown, tokens: unknown) => {
            cards.push([id, tokens]);
          },
        }),
      },
      geolocation: { getLatitude: () => 0, getLongitude: () => 0 },
      setTimeout: (callback: () => void) => {
        timers.set(++lastTimer, callback);
        return lastTimer;
      },
      clearTimeout: (id: number) => {
        timers.delete(id);
      },
    },
    driver: {
      manifest: { capabilities: Object.keys(tiles), capabilitiesOptions: {} },
      getDevices: () => [device],
    },
    getData: () => ({ vin: VIN, id: VIN }),
    getCapabilities: () => Object.keys(tiles),
    getCapabilityValue: (capability: string) => tiles[capability],
    // Homey applies a write only after a round trip, so a second write in the
    // same event still reads the old value.
    setCapabilityValue: async (capability: string, value: unknown) => {
      await Promise.resolve();
      if (tiles[capability] !== value) changes.push([capability, value]);
      tiles[capability] = value;
    },
    setCapabilityOptions: async () => {},
    getStoreValue: () => null,
    registerCapabilityListener: () => {},
    log: () => {},
    error: (...args: unknown[]) => assert.fail(String(args)),
    setAvailable: async () => {},
    setUnavailable: async () => {},
  });

  const send = async (data: Record<string, unknown>, isCache = false) => {
    stream._dispatch({
      createdAt: "2026-09-30T00:50:00.000Z",
      vin: VIN,
      data,
      ...(isCache && { isCache }),
    });
    await flush();
  };
  return {
    device,
    tiles,
    changes,
    cards,
    live: (data: Record<string, unknown>) => send(data),
    snapshot: async (...fields: Array<Record<string, unknown>>) => {
      for (const field of fields) await send(field, true);
    },
    /** Lets the quiet period after the last cached event run out. */
    quiet: async () => {
      const due = [...timers.values()];
      timers.clear();
      for (const callback of due) callback();
      await flush();
    },
  };
}

const UNCHANGED: Array<[string, unknown, Array<Record<string, unknown>>]> = [
  ["software_update_status", "available", [{ Version: "2026.32.1 abc" }, { SoftwareUpdateVersion: "2026.38.2" }]],
  ["tpms_warning", "hard", [{ TpmsSoftWarnings: { front_left: true } }, { TpmsHardWarnings: { front_left: true } }]],
  [
    "thermostat_mode",
    "dog_mode",
    [
      { DefrostMode: "DefrostModeStateOff" },
      { HvacPower: "HvacPowerStateOn" },
      { ClimateKeeperMode: "ClimateKeeperModeStateDog" },
    ],
  ],
  ["windowcoverings_closed", false, [{ FpWindow: "WindowStateClosed" }, { FdWindow: "WindowStateOpened" }]],
];

for (const [tile, value, fields] of UNCHANGED) {
  test(`${tile} does not flip while an unchanged snapshot arrives`, async () => {
    const { device, changes, cards, snapshot, quiet } = createWorld({ [tile]: value });
    await device.onInit();
    await snapshot(...fields);
    await quiet();
    assert.deepEqual(changes, []);
    assert.deepEqual(cards, []);
  });
}

test("a vehicle that never sends some field settles once the snapshot goes quiet", async () => {
  const { device, changes, cards, snapshot, quiet } = createWorld({
    tpms_warning: "off",
    windowcoverings_closed: true,
  });
  await device.onInit();
  await snapshot({ TpmsSoftWarnings: { rear_left: true } }, { RdWindow: "WindowStatePartiallyOpen" });
  assert.deepEqual(changes, []);
  await quiet();
  assert.deepEqual(changes, [["tpms_warning", "soft"], ["windowcoverings_closed", false]]);
  assert.deepEqual(cards, [["tpms_warning_changed", { tpms_warning: "soft" }]]);
});

test("a live event settles the snapshot at once, and later ones apply directly", async () => {
  const { device, changes, cards, live, snapshot } = createWorld({ software_update_status: "idle" });
  await device.onInit();
  await snapshot({ Version: "2026.32.1 abc" });
  await live({ SoftwareUpdateVersion: "2026.38.2" });
  await live({ SoftwareUpdateDownloadPercentComplete: 40 });
  assert.deepEqual(changes, [
    ["software_update_status", "available"],
    ["software_update_status", "downloading"],
  ]);
  assert.deepEqual(cards, [
    ["software_update_status_changed", { software_update_status: "available" }],
    ["software_update_status_changed", { software_update_status: "downloading" }],
  ]);
});

const ENDED_TRIP = [
  { RouteTrafficMinutesDelay: 12 },
  { ExpectedEnergyPercentAtTripArrival: 41 },
  { DestinationName: null },
];
const NO_TRIP = { route_traffic_delay: null, "measure_battery.arrival": null };

// Fields cached at different times arrive as separate events, in either order.
for (const [order, fields] of [["last", ENDED_TRIP], ["first", ENDED_TRIP.toReversed()]] as const) {
  for (const bindFirst of [true, false]) {
    for (const settledBy of ["quiet", "the next destination"]) {
      const name = `null destination ${order}, bound ${bindFirst ? "before" : "after"} the snapshot, settled by ${settledBy}`;
      test(`an ended trip's values never reach the next trip: ${name}`, async () => {
        const { device, tiles, changes, cards, live, snapshot, quiet } = createWorld(NO_TRIP);
        if (bindFirst) await device.onInit();
        await snapshot(...fields);
        if (!bindFirst) await device.onInit();
        if (settledBy === "quiet") await quiet();
        await live({ DestinationName: "Work" });
        assert.deepEqual(changes, []);

        await live({ RouteTrafficMinutesDelay: 4, ExpectedEnergyPercentAtTripArrival: 63 });
        assert.deepEqual(tiles, { route_traffic_delay: 4, "measure_battery.arrival": 63 });
        assert.deepEqual(cards, []);
      });
    }
  }
}

test("a trip started while disconnected shows its cached values", async () => {
  const { device, tiles, live, snapshot, quiet } = createWorld(NO_TRIP);
  await device.onInit();
  await live({ DestinationName: null });
  await snapshot({ RouteTrafficMinutesDelay: 7 }, { DestinationName: "Work" });
  await quiet();
  assert.equal(tiles.route_traffic_delay, 7);
});

test("a trip value with no destination shows only once the destination arrives", async () => {
  const { device, tiles, cards, live } = createWorld(NO_TRIP);
  await device.onInit();
  await live({ DestinationName: null, RouteTrafficMinutesDelay: 12 });
  await live({ RouteTrafficMinutesDelay: 5 });
  assert.equal(tiles.route_traffic_delay, null);
  await live({ DestinationName: "Work" });
  assert.equal(tiles.route_traffic_delay, 5);
  assert.deepEqual(cards, []);

  await live({ DestinationName: "Home", RouteTrafficMinutesDelay: 9 });
  assert.deepEqual(cards, [
    ["route_traffic_delay_above", { minutes: 9 }],
    ["route_traffic_delay_below", { minutes: 9 }],
  ]);
});
