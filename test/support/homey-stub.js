import { readFileSync } from "node:fs";

// Stand-in for the real "homey" app SDK package, which only resolves to
// usable classes inside the actual Homey runtime. Test-only.
// oxlint-disable max-classes-per-file -- one file mirrors the SDK's several base classes
class Device {}
class Driver {}
class App {}
// The real SDK sets the app.json manifest; tests that need cards pass their own.
App.prototype.manifest = {};

// The committed manifest, as the real SDK exposes it on the module, so the
// trigger cards under test are the ones that ship.
const manifest = JSON.parse(
  readFileSync(new URL("../../app.json", import.meta.url), "utf8"),
);

export default { Device, Driver, App, manifest };
