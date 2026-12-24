import test from "node:test";
import assert from "node:assert/strict";
// Imports the built output; see device-oninit-no-product.test.ts for why.
import { PowerwallCalibration } from "../.homeybuild/lib/powerwallCalibration.js";

// Intent: the approved three-state Powerwall calibration rule, which must give
// the same states as CalibrationTracker in python-tesla-fleet-api. Tesla starts a
// calibration about every 90 days; owners report 7 to 9 kW leaving the battery.

const REQUESTED = ["CalibrationRequested"];
const DISCHARGING = { batteryPower: 8210, homePower: 640 };
const SERVING_HOME = { batteryPower: 1910, homePower: 1930 };
const CHARGING = { batteryPower: -4980, homePower: 610 };

/** Feeds `[seconds, alerts, power]` readings and returns the state after each. */
function states(
  readings: Array<[number, unknown, { batteryPower?: unknown; homePower?: unknown }?]>,
  calibration = new PowerwallCalibration(),
) {
  return readings.map(([seconds, alerts, { batteryPower, homePower } = {}]) =>
    calibration.read({ alerts, batteryPower, homePower }, 5_000_000 + seconds * 1000),
  );
}

/** Readings every 30 s from `from` to `to` seconds. */
const every30s = (from: number, to: number, alerts: unknown, power: object) =>
  Array.from({ length: (to - from) / 30 + 1 }, (_, i) => [from + i * 30, alerts, power] as [number, unknown, object]);

test("a status without an alert list is unknown and changes nothing remembered", () => {
  assert.deepEqual(states([[0, undefined], [30, null], [60, "CalibrationRequested"]]), [null, null, null]);
  // One omission before the unknown reading and one after it are two in a row.
  assert.deepEqual(
    states([[0, REQUESTED], [30, []], [60, undefined], [90, []]]),
    ["requested", "requested", null, "not_requested"],
  );
});

test("a first empty list is not requested at once", () => {
  assert.deepEqual(states([[0, []]]), ["not_requested"]);
  assert.deepEqual(states([[0, ["SystemConnectedToGrid"]]]), ["not_requested"]);
});

test("an alert is listed until two lists in a row leave it out, each alert on its own", () => {
  assert.deepEqual(
    states([[0, REQUESTED], [30, []], [60, REQUESTED], [90, []], [120, []]]),
    ["requested", "requested", "requested", "requested", "not_requested"],
  );
  assert.deepEqual(
    states([[0, ["CalibrationRequested", "BatteryCalibration"]], [30, REQUESTED], [60, REQUESTED], [90, []], [120, []]]),
    ["likely_running", "likely_running", "requested", "requested", "not_requested"],
  );
});

test("BatteryCalibration is likely running at once, whatever the battery does", () => {
  assert.deepEqual(states([[0, ["BatteryCalibration"], CHARGING]]), ["likely_running"]);
});

test("1 kW above home use for 3 minutes is likely running, and serving the home is not", () => {
  assert.deepEqual(states(every30s(0, 180, REQUESTED, DISCHARGING)), [
    "requested", "requested", "requested", "requested", "requested", "requested", "likely_running",
  ]);
  assert.equal(states(every30s(0, 180, REQUESTED, { batteryPower: 1640, homePower: 640 })).at(-1), "likely_running");
  assert.equal(states(every30s(0, 600, REQUESTED, { batteryPower: 1639, homePower: 640 })).at(-1), "requested");
  assert.equal(states(every30s(0, 600, REQUESTED, SERVING_HOME)).at(-1), "requested");
});

test("discharge counts only from when the calibration is requested", () => {
  assert.deepEqual(new Set(states(every30s(0, 600, [], DISCHARGING))), new Set(["not_requested"]));
  const calibration = new PowerwallCalibration();
  states(every30s(0, 600, [], DISCHARGING), calibration);
  assert.deepEqual(states(every30s(630, 810, REQUESTED, DISCHARGING), calibration).slice(-2), ["requested", "likely_running"]);
});

test("one reading below 1 kW returns to requested and starts the 3 minutes again", () => {
  const calibration = new PowerwallCalibration();
  assert.equal(states(every30s(0, 180, REQUESTED, DISCHARGING), calibration).at(-1), "likely_running");
  assert.deepEqual(states([[210, REQUESTED, CHARGING]], calibration), ["requested"]);
  assert.deepEqual(states(every30s(240, 420, REQUESTED, DISCHARGING), calibration).slice(-2), ["requested", "likely_running"]);
});

test("a reading without usable power neither proves nor ends the discharge, up to 75 s", () => {
  const calibration = new PowerwallCalibration();
  states(every30s(0, 150, REQUESTED, DISCHARGING), calibration);
  assert.deepEqual(
    states([[180, REQUESTED, { batteryPower: 8210 }], [210, REQUESTED, DISCHARGING]], calibration),
    ["requested", "likely_running"],
  );
  assert.deepEqual(
    states([[240, REQUESTED, { batteryPower: null, homePower: 640 }], [285, REQUESTED], [286, REQUESTED]], calibration),
    ["likely_running", "likely_running", "requested"],
  );
});

// A real 30 s timer leaves the gap after one missed reading just over 60 s.
test("one missed reading keeps likely running", () => {
  const calibration = new PowerwallCalibration();
  states(every30s(0, 180, REQUESTED, DISCHARGING), calibration);
  assert.deepEqual(states([[240.4, REQUESTED, DISCHARGING], [315.4, REQUESTED, DISCHARGING]], calibration), [
    "likely_running", "likely_running",
  ]);
});

test("two missed readings end likely running and start the 3 minutes again", () => {
  const calibration = new PowerwallCalibration();
  states(every30s(0, 180, REQUESTED, DISCHARGING), calibration);
  assert.deepEqual(states([[270, REQUESTED, DISCHARGING]], calibration), ["requested"]);
  assert.deepEqual(states(every30s(300, 450, REQUESTED, DISCHARGING), calibration).slice(-2), ["requested", "likely_running"]);
});
