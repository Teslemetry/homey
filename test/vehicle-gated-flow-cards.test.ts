import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
// Imports the built output; see device-oninit-no-product.test.ts for why.
import VehicleDriver from "../.homeybuild/drivers/vehicle/driver.js";

// app.json is the committed, generated manifest the driver-scoped cards in
// drivers/vehicle/driver.flow.compose.json compile into (see the note in
// vehicle-model-gating.test.ts).
const appManifest = JSON.parse(
  readFileSync(new URL("../app.json", import.meta.url), "utf8"),
);
const vehicleManifest = appManifest.drivers.find(
  (d: { id: string }) => d.id === "vehicle",
);

const TONNEAU_CARDS = [
  "trigger:windowcoverings_closed.tonneau_true",
  "trigger:windowcoverings_closed.tonneau_false",
  "condition:windowcoverings_closed.tonneau",
  "action:windowcoverings_closed.tonneau_close",
  "action:windowcoverings_closed.tonneau_open",
  "action:windowcoverings_closed.tonneau_toggle",
];
// Actions only: no sunroof position is ever reported, so its triggers and
// condition were removed.
const SUNROOF_CARDS = TONNEAU_CARDS.filter((card) =>
  card.startsWith("action:"),
).map((card) => card.replace("tonneau", "sunroof"));

// Real /api/metadata config for a Model 3 (no tonneau, no sunroof).
const MODEL_3_CONFIG = {
  can_accept_navigation_requests: true,
  can_actuate_trunks: true,
  cop_user_set_temp_supported: false,
  dashcam_clip_save_supported: true,
  has_seat_cooling: false,
  rear_seat_heaters: 1,
  rhd: true,
  sun_roof_installed: false,
  third_row_seats: false,
};

async function pairCandidate(
  vin: string,
  config: Record<string, unknown>,
  { signedCommands, streamed = {} }: { signedCommands?: boolean | null; streamed?: Record<string, unknown> } = {},
) {
  const vehicles = {
    [vin]: {
      vin,
      name: "Test vehicle",
      metadata: {
        access: true,
        fleet_telemetry: "fleet_telemetry_config_id",
        polling: false,
        config,
        fleet: { vehicle_command_protocol_required: signedCommands },
      },
      sse: { cache: { data: streamed } },
    },
  };
  const driver = Object.assign(new VehicleDriver(), {
    homey: {
      app: { products: { vehicles }, refreshProducts: async () => ({ vehicles }) },
      __: (key: string) => key,
    },
    manifest: vehicleManifest,
    log: () => {},
    error: () => {},
  });
  const [candidate] = await driver.onPairListDevices();
  return candidate as { capabilities: string[] };
}

// Homey's documented device-arg filter semantics: every `&`-joined clause
// must match, and a `|`-separated clause value matches if any alternative
// does. Only the clauses this app uses (driver_id, capabilities) are modelled.
function filterMatches(
  filter: string,
  driverId: string,
  capabilities: string[],
): boolean {
  return filter.split("&").every((clause) => {
    const [key, value] = clause.split("=");
    const alternatives = value.split("|");
    if (key === "driver_id") return alternatives.includes(driverId);
    if (key === "capabilities") {
      return alternatives.some((cap) => capabilities.includes(cap));
    }
    throw new Error(`unmodelled filter clause ${clause}`);
  });
}

function visibleGatedCards(
  capabilities: string[],
  gated = [...TONNEAU_CARDS, ...SUNROOF_CARDS],
): string[] {
  const visible: string[] = [];
  for (const [kind, cards] of [
    ["trigger", appManifest.flow.triggers],
    ["condition", appManifest.flow.conditions],
    ["action", appManifest.flow.actions],
  ] as const) {
    for (const card of cards as {
      id: string;
      args?: { type: string; filter?: string }[];
    }[]) {
      const key = `${kind}:${card.id}`;
      if (!gated.includes(key)) {
        continue;
      }
      const deviceArg = card.args?.find((a) => a.type === "device");
      assert.ok(deviceArg?.filter, `${key} has no device filter`);
      if (filterMatches(deviceArg.filter, "vehicle", capabilities)) {
        visible.push(key);
      }
    }
  }
  return visible;
}

test("a Model 3 without tonneau or sunroof is offered none of the tonneau/sunroof Flow cards", async () => {
  const candidate = await pairCandidate("LRW3F7EK4NC000001", MODEL_3_CONFIG);

  assert.deepEqual(visibleGatedCards(candidate.capabilities), []);
});

test("a Cybertruck is offered the tonneau Flow cards but not the sunroof ones", async () => {
  const candidate = await pairCandidate("7G2CEHED0RA000001", {
    ...MODEL_3_CONFIG,
    sun_roof_installed: false,
  });

  assert.deepEqual(
    visibleGatedCards(candidate.capabilities).sort(),
    [...TONNEAU_CARDS].sort(),
  );
});

test("a vehicle with a sunroof is offered the sunroof Flow cards but not the tonneau ones", async () => {
  const candidate = await pairCandidate("5YJSA1E2XJF000001", {
    ...MODEL_3_CONFIG,
    sun_roof_installed: true,
  });

  assert.deepEqual(
    visibleGatedCards(candidate.capabilities).sort(),
    [...SUNROOF_CARDS].sort(),
  );
});

// Intent: the command cards are shown only where the vehicle supports them.
const SIGNED_COMMAND_CARDS = [
  "action:play_video",
  "action:set_air_recirculation",
  "action:set_keep_accessory_power",
  "action:set_low_power_mode",
  "action:start_light_show",
  "action:stop_light_show",
];
const CYBERTRUCK_CARDS = [
  "action:set_bed_light_auto",
  "action:set_outlet_battery_limit",
  "action:set_outlets",
  "action:set_power_feed",
  "action:set_power_feed_battery_limit",
  "action:set_powershare",
  "action:set_powershare_discharge_limit",
  "action:set_tent_mode",
];
const DASHCAM_CARD = "action:save_dashcam_clip";
const LIGHTBAR_CARD = "action:set_lightbar";
const COMMAND_CARDS = [...SIGNED_COMMAND_CARDS, ...CYBERTRUCK_CARDS, DASHCAM_CARD, LIGHTBAR_CARD];

const MODEL_3 = "LRW3F7EK4NC000001";
const CYBERTRUCK = "7G2CEHED0RA000001";
for (const [name, vin, config, reported, expected] of [
  ["a Model 3 is offered the signed command and dashcam cards", MODEL_3, {}, { signedCommands: true }, [...SIGNED_COMMAND_CARDS, DASHCAM_CARD]],
  ["a car that cannot save dashcam clips is not offered the dashcam card", MODEL_3, { dashcam_clip_save_supported: false }, { signedCommands: true }, SIGNED_COMMAND_CARDS],
  ["a legacy Model S that takes no signed commands is offered none of their cards", "5YJSA1E2XJF000001", { dashcam_clip_save_supported: false }, { signedCommands: false }, []],
  ["a car whose signed command support is unknown is not offered their cards", MODEL_3, {}, { signedCommands: null }, [DASHCAM_CARD]],
  ["a Cybertruck without a light bar is offered every Cybertruck card but that one", CYBERTRUCK, {}, { signedCommands: true, streamed: { OffroadLightbarPresent: false } }, [...SIGNED_COMMAND_CARDS, ...CYBERTRUCK_CARDS, DASHCAM_CARD]],
  ["a Cybertruck reporting a light bar is offered the light bar card too", CYBERTRUCK, {}, { signedCommands: true, streamed: { OffroadLightbarPresent: true } }, COMMAND_CARDS],
] as const) {
  test(name, async () => {
    const { capabilities } = await pairCandidate(vin, { ...MODEL_3_CONFIG, ...config }, reported);

    assert.deepEqual(visibleGatedCards(capabilities, COMMAND_CARDS).sort(), [...expected].sort());
  });
}
