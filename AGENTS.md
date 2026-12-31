## Project Overview

Homey app for Teslemetry: Tesla vehicles and energy products (Powerwall, Solar,
Wall Connector, Gateway). Cloud data arrives over Server-Sent Events; an
optional local link reads the Powerwall on a timer.

## Commands

```bash
npm run build                 # Compile TypeScript to .homeybuild/
npm test                      # Build, then run test/*.test.ts with Node's test runner
npm run lint                  # oxlint (no ESLint in this repo)
npm run dev                   # Run app on local Homey
npm run app:validate          # homey app validate --level verified
npm run smoke:packaged-build  # Verify every driver loads from a real .homeybuild bundle
```

### Testing

- `npm test` runs against the **compiled output** in `.homeybuild/`, not the TS
  sources. Tests import `../.homeybuild/...`.
- Run one file (build first; `--import` in place of `--experimental-loader`
  fails every file):

  ```bash
  npm run build && node --experimental-loader ./test/support/loader.mjs --test test/<name>.test.ts
  ```

- `test/support/loader.mjs` redirects `homey`, `@teslemetry/api` and `tesla-fleet-api` to stubs in
  `test/support/`. Drive the SDK via `configureTeslemetryStub(factory)`.
- `npm test` resolves from the repo root `node_modules`, so it cannot catch a
  dependency missing from the packaged bundle. `smoke:packaged-build` does.
- `app.json` is generated but committed. After changing `.homeycompose/` or any
  `*.compose.json`, run `npm run app:validate` and commit the regenerated
  `app.json`; CI fails on a stale one. `npm test` and `npm run build` do not
  regenerate it.

## Homey Compose

- Edit `.homeycompose/app.json`, never the root `app.json`.
- Before inventing a capability, check the built-in ones in
  `node_modules/homey-lib/assets/capability/capabilities/`, then Homey's live
  docs (https://apps.developer.homey.app/the-basics/devices/capabilities.md and
  https://apps.developer.homey.app/the-basics/flow.md).
- Use the `homey-flow-card` skill for any Flow card change.

## Rules

### Commands

- **Never await a raw SDK command** in a capability listener or Flow action.
  Return `this.vehicleAction(...)` (vehicle) or `this.action(...)` (energy
  site).
- Register capability listeners with `registerCommandListener`, not
  `registerCapabilityListener`.
- Never hand-roll `.then(this.handleApiResponse)`.

### Capability updates and triggers

- Except for the cards under **Exception** below, fire every trigger card
  explicitly, and only on a real change from a known prior value. Never fire
  without a baseline or on a repeated value.
- **Exception:** Homey fires the `_true`/`_false` cards of base `alarm_*`
  capabilities and of every subcapability card named
  `<capability>.<sub>_true`/`_false`. It also fires `<capability>_changed` for
  a custom number, enum or string capability (never a boolean), but only when
  the card's device filter has `driver_id`. Firing one manually double-runs
  every flow.
- Fire trigger cards only through `this.triggerFlow(...)` and register their
  run listeners with `registerTrigger`. A card whose device filter has no
  `driver_id` never starts from a raw `getDeviceTriggerCard(...).trigger(...)`.
- Never add or remove `driver_id` on a released trigger card. It changes the
  card's id, and every flow saved on the old one goes silent without an error.
- When a trigger depends on the previous value, track it in a private field.
  Do not read it back with `getCapabilityValue()`: `update()` writes async.
- Honest-unknown: if a signal never arrives, leave the capability unset. Never
  substitute a default, throw, or mark the device unavailable.

### Energy meters

- `cumulative: true` `meter_power.*` values **must increase monotonically**.
  Use `updateCumulativeMeter()`.
- Every recurring `homey.setTimeout` reschedule body must wrap its callback in
  `try`/`catch`. An unguarded throw crashes the whole app process.

### Device lifecycle

- Device streams replay the cached payload **synchronously** on registration.
  In `onInit`, register essential listeners (state, connectivity, live SSE,
  all command listeners) **before** anything that replays a less-trusted cached
  value, and guard that replay. Otherwise one throw leaves the device paired
  but dead.
- If a product id no longer resolves or is ineligible, `onInit` returns early
  with zero listeners and `markUnavailable(...)` with an accurate message. A
  changed id is a different product: the user re-pairs.
  `onUninit()` must be safe after that early return (optional chaining,
  `pollingCleanup = []`).
- Get product ids via `getSiteId()` / `getVin()` / `getDin()`, never
  `getData()`. Do not change pairing `data.id` from a number: Homey dedups on
  `data` verbatim, so paired devices would look unpaired.
- Set unavailability only via `markUnavailable(reason, message)` /
  `clearAvailabilityReason(reason)`, never raw `setUnavailable()` /
  `setAvailable()`.
- Credential removal goes only through `teardownCredentials(message)`.

### Connection and auth

- Read over Bluetooth only what the stream lacks, on a slow refresh while the
  vehicle is awake: never connect to decide its availability, and never wake it
  except for a command.
- `site_id` arrives on the wire as a JSON number but sites are keyed by string.
  `String()` it wherever app code reads it from a raw payload.

## Tooling

- `npm audit` findings all come from the `homey` devDependency. Leave the
  `socket.io-client`/`engine.io-client`/`parseuri` findings alone (upstream
  Athom gap; `npm audit fix --force` downgrades `homey`). Verify any new
  `overrides` pin with build, test, lint and `app:validate`.
- Releases start only via `workflow_dispatch` on
  `.github/workflows/homey-app-release.yml`, which opens the version PR
  (`main` takes no direct push). GitHub holds that PR's required Validate
  Homey App run until someone approves it, once per release, because GitHub
  Actions opened the PR. Merging the PR tags the version and publishes it.
  Athom's publish lands a draft; releasing it to Test or Live is a separate
  step.

## Maintaining this file

Keep only what an agent cannot learn by reading the code or config: commands,
non-obvious rules, safety boundaries and captain decisions. Target under 200
lines. Put deep task-specific knowledge in a repo skill.
