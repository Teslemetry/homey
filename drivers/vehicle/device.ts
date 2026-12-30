import {
  SseConnectivity,
  SseData,
  SseState,
  TeslemetryVehicleStream,
  VEHICLE_COMMANDS,
  VehicleDetails,
} from "@teslemetry/api";
import type { BleDeviceRef } from "tesla-fleet-api/bluetooth";
import TeslemetryDevice, { SNAPSHOT_QUIET_MS } from "../../lib/TeslemetryDevice.js";
import {
  checkVehicleEligibility,
  VEHICLE_INELIGIBILITY_MESSAGE_KEY,
} from "../../lib/TeslemetryDriver.js";
import haversineDistanceKm from "../../lib/haversineDistance.js";
import {
  createVehicleLink,
  generateVehicleKey,
  pairVehicleKey,
  type VehicleLink,
  VehiclePresence,
} from "../../lib/LocalVehicle.js";
import {
  isCapabilitySupported,
  isCapabilitySupportUnknown,
} from "./capabilityGating.js";
import isCybertruck from "./model.js";

/** The key Homey adds to the car, kept even while Bluetooth is off. */
const BLE_KEY_STORE_KEY = "ble_key";
/** The car's Bluetooth device, stored once Homey's key is on the car. */
const BLE_DEVICE_STORE_KEY = "ble_device";
/** How often presence is checked while the cloud is down, where each check is a 10 s scan. */
const PRESENCE_SCAN_MS = 300_000;
/** How often presence is checked where an open advertisement subscription keeps each check instant. */
const PRESENCE_CHECK_MS = 60_000;

const isBool = (x: any) => typeof x === "boolean";

const chargePortLatchMap = new Map<SseData["data"]["ChargePortLatch"], boolean>(
  [
    ["ChargePortLatchEngaged", true],
    ["ChargePortLatchDisengaged", false],
  ],
);

const defrostModeMap = new Map<SseData["data"]["DefrostMode"], boolean>([
  ["DefrostModeStateNormal", true],
  ["DefrostModeStateMax", true],
  ["DefrostModeStateOff", false],
]);

const windowMap = new Map<SseData["data"]["FdWindow"], boolean>([
  ["WindowStateOpened", true],
  ["WindowStatePartiallyOpen", true],
  ["WindowStateClosed", false],
]);

const tonneauPositionClosedMap = new Map<
  SseData["data"]["TonneauPosition"],
  boolean
>([
  ["TonneauPositionStateClosed", true],
  ["TonneauPositionStatePartiallyOpen", false],
  ["TonneauPositionStateFullyOpen", false],
]);

const copModeMap = new Map<
  SseData["data"]["CabinOverheatProtectionMode"],
  string
>([
  ["CabinOverheatProtectionModeStateOff", "off"],
  ["CabinOverheatProtectionModeStateOn", "on"],
  ["CabinOverheatProtectionModeStateFanOnly", "fan_only"],
]);

const copTemperatureLimitMap = new Map<
  SseData["data"]["CabinOverheatProtectionTemperatureLimit"],
  string
>([
  ["ClimateOverheatProtectionTempLimitLow", "low"],
  ["ClimateOverheatProtectionTempLimitMedium", "medium"],
  ["ClimateOverheatProtectionTempLimitHigh", "high"],
]);

const scheduledChargingModeMap = new Map<
  SseData["data"]["ScheduledChargingMode"],
  string
>([
  ["ScheduledChargingModeOff", "off"],
  ["ScheduledChargingModeStartAt", "start_at"],
  ["ScheduledChargingModeDepartBy", "depart_by"],
]);

// "...StateUnknown"/"...StatusUnknown" is intentionally left unmapped -
// mirrors the Teslemetry Home Assistant integration's own POWER_SHARE_*
// lookups, which likewise have no entry for the unknown variant and leave
// the entity at its prior value rather than inventing an "unknown" state.
const powershareStatusMap = new Map<SseData["data"]["PowershareStatus"], string>([
  ["PowershareStateInactive", "inactive"],
  ["PowershareStateHandshaking", "handshaking"],
  ["PowershareStateInit", "init"],
  ["PowershareStateEnabled", "enabled"],
  ["PowershareStateEnabledReconnectingSoon", "reconnecting"],
  ["PowershareStateStopped", "stopped"],
]);

const powershareStopReasonMap = new Map<
  SseData["data"]["PowershareStopReason"],
  string
>([
  ["PowershareStopReasonStatusNone", "none"],
  ["PowershareStopReasonStatusSOCTooLow", "soc_too_low"],
  ["PowershareStopReasonStatusRetry", "retry"],
  ["PowershareStopReasonStatusFault", "fault"],
  ["PowershareStopReasonStatusUser", "user"],
  ["PowershareStopReasonStatusReconnecting", "reconnecting"],
  ["PowershareStopReasonStatusAuthentication", "authentication"],
]);

const powershareTypeMap = new Map<SseData["data"]["PowershareType"], string>([
  ["PowershareTypeStatusNone", "none"],
  ["PowershareTypeStatusLoad", "load"],
  ["PowershareTypeStatusHome", "home"],
]);

const centerDisplayMap = new Map<SseData["data"]["CenterDisplay"], boolean>([
  ["DisplayStateOff", false],
  ["DisplayStateDim", false],
  ["DisplayStateCharging", false],
  ["DisplayStateLock", false],
  ["DisplayStateSentry", false],
  ["DisplayStateAccessory", true],
  ["DisplayStateOn", true],
  ["DisplayStateDriving", true],
  ["DisplayStateDog", true],
  ["DisplayStateEntertainment", true],
]);

/**
 * An epoch-ms instant as a 24-hour "HH:mm" in `timeZone` (Homey's own
 * timezone), falling back to the process timezone if that name is invalid.
 */
function formatClockTime(epochMs: number, timeZone: string): string {
  const options: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit", hourCycle: "h23" };
  try {
    return new Intl.DateTimeFormat("en-GB", { ...options, timeZone }).format(epochMs);
  } catch {
    return new Intl.DateTimeFormat("en-GB", options).format(epochMs);
  }
}

/**
 * Homey's "time" Flow argument resolves to a 24-hour "HH:mm" string.
 * setScheduledCharging()/setScheduledDeparture() take Tesla's own
 * minutes-into-the-day encoding instead (the SDK's doc comment gives
 * "1:05 AM is represented as 65" as an example) - not epoch seconds and not
 * subject to the TPMS-style timezone defect elsewhere in this file, since
 * it's the vehicle's own local clock.
 */
function timeArgToMinutesOfDay(time: string): number {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(time);
  if (!match) {
    throw new Error(`Invalid time "${time}" - expected HH:mm`);
  }
  return Number(match[1]) * 60 + Number(match[2]);
}

const VALID_DAYS_OF_WEEK_TOKENS = new Set([
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
  "mon",
  "tue",
  "wed",
  "thu",
  "fri",
  "sat",
  "sun",
  "all",
  "weekdays",
  "weekends",
]);

/**
 * addChargeSchedule()/addPreconditionSchedule() take a comma-separated day
 * list in Tesla's own capitalization (e.g. "Thursday,Saturday"), or the
 * special values "All"/"Weekdays"/"Weekends" (see PostApi1VehiclesByVinCommand
 * AddChargeScheduleData's doc comment) - not the free-text Homey Flow
 * argument's casing/spacing. The accepted tokens mirror the Teslemetry
 * server's own day map (full and three-letter names). Normalize to that exact
 * form and reject an unrecognized token, which the server would otherwise
 * silently drop, so a typo fails the Flow instead of scheduling for the wrong
 * days.
 */
function daysArgToDaysOfWeek(days: string): string {
  const tokens = days
    .split(",")
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
  if (tokens.length === 0) {
    throw new Error(
      `Invalid days of week "${days}" - expected a comma-separated day list, "All", or "Weekdays"`,
    );
  }
  return tokens
    .map((token) => {
      const lower = token.toLowerCase();
      if (!VALID_DAYS_OF_WEEK_TOKENS.has(lower)) {
        throw new Error(
          `Invalid days of week "${days}" - unrecognized day "${token}"`,
        );
      }
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    })
    .join(",");
}

const MILES_TO_KILOMETERS = 1.609344;
const MPH_TO_METERS_PER_SECOND = 0.44704;
const METERS_PER_SECOND_TO_KMH = 3.6;
/** RemoteNavTripOrder: replaces the current trip. */
const NAVIGATION_ORDER_REPLACE = 1;
const ATM_TO_BAR = 1.01325;

const TPMS_WHEEL_FIELDS = [
  "front_left",
  "front_right",
  "rear_left",
  "rear_right",
] as const;

const CHARGE_SESSION_STORE_KEY = "meter_power_charge_session";
/** The lower limit last sent, which turning Charge on Solar off sends again. */
const CHARGE_ON_SOLAR_LOWER_LIMIT_STORE_KEY = "charge_on_solar_lower_limit";
const CHARGE_ON_SOLAR_LOWER_LIMIT_DEFAULT = 20;

/** The locale key for each reason a car gives for refusing manual battery preconditioning. */
const MANUAL_PRECONDITIONING_REFUSALS: Record<string, string> = {
  START_MANUAL_PRECON_low_battery: "error.manual_precon_low_battery",
  START_MANUAL_PRECON_dc_charger_connected: "error.manual_precon_dc_charger_connected",
  START_MANUAL_PRECON_navigating_to_supercharger: "error.manual_precon_navigating_to_supercharger",
  START_MANUAL_PRECON_not_supported: "error.manual_precon_not_supported",
  STOP_MANUAL_PRECON_not_preconditioning: "error.manual_precon_not_preconditioning",
};

interface ChargeSessionState {
  session: number;
  lastEnergy: number;
}

function isChargeSessionState(value: unknown): value is ChargeSessionState {
  if (typeof value !== "object" || value === null) return false;
  const state = value as Record<string, unknown>;
  return (
    typeof state.session === "number" && typeof state.lastEnergy === "number"
  );
}

const ACTIVE_CHARGE_STATES = new Set<SseData["data"]["DetailedChargeState"]>([
  "DetailedChargeStateStarting",
  "DetailedChargeStateCharging",
]);

// DetailedChargeStateUnknown is left unmapped so ev_charging_state keeps its
// prior value instead of guessing a plug state.
const evChargingStateMap = new Map<
  SseData["data"]["DetailedChargeState"],
  string
>([
  ["DetailedChargeStateDisconnected", "plugged_out"],
  ["DetailedChargeStateNoPower", "plugged_in"],
  ["DetailedChargeStateStarting", "plugged_in_charging"],
  ["DetailedChargeStateCharging", "plugged_in_charging"],
  ["DetailedChargeStateComplete", "plugged_in"],
  ["DetailedChargeStateStopped", "plugged_in_paused"],
]);

export default class VehicleDevice extends TeslemetryDevice {
  private vehicle!: VehicleDetails;
  private silenceWarningShown = false;
  private volumeMax: number = 10.333;
  /** Tesla's default step until MediaAudioVolumeIncrement is reported. */
  private volumeIncrement: number = 0.333;
  private muted: boolean = false;
  private lastVolume: number = 0.5 * 10.333;

  /**
   * The last DetailedChargeState signal value. Not exposed as a capability -
   * "plugged in" has no Homey capability of its own, so the raw enum is the
   * only way to detect the Disconnected <-> anything-else transition.
   */
  private previousDetailedChargeState?: SseData["data"]["DetailedChargeState"];

  /**
   * The last PowershareStatus signal value. Powershare runs through the
   * charge port, so Enabled means the car is plugged in and discharging.
   */
  private powershareStatus?: SseData["data"]["PowershareStatus"];

  private sseCleanup: Array<() => void> = [];

  private lastTpmsSoftWarnings?: SseData["data"]["TpmsSoftWarnings"];
  private lastTpmsHardWarnings?: SseData["data"]["TpmsHardWarnings"];
  private previousLocatedAtHome?: boolean;
  private previousVehicleState?: SseState["state"];

  /**
   * DriverSeatOccupied and DriverSeatBelt ("the driver has unbuckled their
   * seat belt"), tracked independently since alarm_generic.driver_unbuckled
   * is only meaningful once both are known - an unbuckled belt in an empty
   * seat is not an alarm. See updateDriverUnbuckledAlarm().
   */
  private driverSeatOccupied?: boolean;
  private driverSeatBeltUnlatched?: boolean;

  /**
   * Last HvacLeft/RightTemperatureRequest per physical side and the streamed
   * RightHandDrive, which beats metadata's `config.rhd` (null when the server
   * couldn't read the vehicle's config). See updateDriverTemperatureRequest().
   */
  private hvacTemperatureRequest: {
    left?: SseData["data"]["HvacLeftTemperatureRequest"];
    right?: SseData["data"]["HvacRightTemperatureRequest"];
  } = {};
  private streamedRightHandDrive?: boolean;

  /**
   * The charge session DCChargingEnergyIn currently counts, and its last
   * reading. Persisted (CHARGE_SESSION_STORE_KEY) so a restart's replay of
   * the cached reading stays in the same session. See
   * handleChargeSessionEnergy().
   */
  private chargeSession?: ChargeSessionState;

  /** Count of signal handlers that threw during registration/replay; see onSignal(). */
  private signalHandlerFailures = 0;

  /** hard beats soft beats off, aggregated across every tire. */
  private updateTpmsWarningLevel(): void {
    const anyHard = TPMS_WHEEL_FIELDS.some(
      (field) => this.lastTpmsHardWarnings?.[field],
    );
    const anySoft = TPMS_WHEEL_FIELDS.some(
      (field) => this.lastTpmsSoftWarnings?.[field],
    );
    let level: "off" | "soft" | "hard" = "off";
    if (anySoft) level = "soft";
    if (anyHard) level = "hard";
    this.update("tpms_warning", level);
  }

  /**
   * alarm_generic.driver_unbuckled is only ever set once both signals have
   * reported at least once - an unlatched belt with no known occupancy (or
   * vice versa) is not evidence of anything, so the alarm stays at its
   * unset/null "unknown" value rather than guessing.
   */
  private updateDriverUnbuckledAlarm(): void {
    if (
      this.driverSeatOccupied === undefined ||
      this.driverSeatBeltUnlatched === undefined
    ) {
      return;
    }
    this.update(
      "alarm_generic.driver_unbuckled",
      this.driverSeatOccupied && this.driverSeatBeltUnlatched,
    );
  }

  /**
   * Seat heater/cooler and cabin overheat protection limit signals fire
   * regardless of whether this vehicle's metadata exposes the capability (see
   * capabilityGating.ts). A vehicle without that feature would otherwise log
   * update()'s "not supported" line on every signal replay/update,
   * indefinitely.
   */
  private updateGatedCapability(capability: string, value: unknown): void {
    if (this.getCapabilities().includes(capability)) {
      this.update(capability, value);
    }
  }

  /**
   * The SDK's onSignal() replays any cached value synchronously through
   * `callback` before returning, and only registers the live listener
   * afterwards. A throw from `callback` - during that replay or from a
   * later live event - must not skip that registration or escape to abort
   * whichever signal registerSignalListeners() calls next, so every
   * callback is wrapped to catch and log instead of propagating.
   */
  private readonly onSignal: TeslemetryVehicleStream["onSignal"] = (
    field,
    callback,
  ) => {
    const guarded: typeof callback = (value) => {
      try {
        callback(value);
      } catch (e) {
        this.signalHandlerFailures++;
        this.error(`Signal handler for "${field}" failed`, e);
      }
    };
    const off = this.vehicle.sse.onSignal(field, guarded);
    this.sseCleanup.push(off);
    return off;
  };

  /** Runs while a connect-time snapshot may still be arriving. */
  private snapshotTimer?: NodeJS.Timeout;
  /** Whether the event being handled, or a bind's replay, is a cached one. */
  private handlingCached = false;
  /** The latest write of each tile that waits for the whole snapshot. */
  private snapshotWrites = new Map<string, () => void>();

  /**
   * The server sends a connect-time snapshot one field at a time, oldest
   * first, and holds the vehicle's live events until it has sent it all. So
   * a live event proves the snapshot whole, and SNAPSHOT_QUIET_MS without
   * another cached one settles a vehicle that sends nothing more.
   */
  private readonly followSnapshot = (event: { isCache?: boolean }) => {
    this.handlingCached = event?.isCache === true;
    if (!this.handlingCached) {
      // After this event's own signal handlers, so each tile is written once.
      if (this.snapshotTimer !== undefined) queueMicrotask(this.settleSnapshot);
      return;
    }
    if (this.snapshotTimer !== undefined) this.homey.clearTimeout(this.snapshotTimer);
    this.snapshotTimer = this.homey.setTimeout(this.settleSnapshot, SNAPSHOT_QUIET_MS);
  };

  private readonly settleSnapshot = () => {
    if (this.snapshotTimer === undefined) return;
    const writes = [...this.snapshotWrites.values()];
    this.dropSnapshot();
    for (const write of writes) {
      try {
        write();
      } catch (e) {
        this.error("Failed to apply the stream snapshot", e);
      }
    }
  };

  private dropSnapshot(): void {
    if (this.snapshotTimer !== undefined) this.homey.clearTimeout(this.snapshotTimer);
    this.snapshotTimer = undefined;
    this.snapshotWrites?.clear();
  }

  /**
   * Runs `write`, which derives a tile from several signals, once all of a
   * connect-time snapshot is in: from part of one the tile would flip and
   * fire Flow cards for values that never changed.
   */
  private updateFromSnapshot(tile: string, write: () => void): void {
    if (this.snapshotTimer === undefined) write();
    else this.snapshotWrites.set(tile, write);
  }

  /**
   * The vehicle's asleep/online/offline transitions are fired as woke/slept
   * triggers independent of the specific state exited/entered into (asleep
   * -> either online or offline is "woke", either -> asleep is "slept"),
   * mirroring the grid-outage-vs-test close-trigger pattern.
   */
  private readonly handleVehicleState = (value: SseState) => {
    this.followSnapshot(value);
    if (!value?.state) return;
    const previous = this.previousVehicleState;
    this.previousVehicleState = value.state;
    this.update("vehicle_state", value.state);

    if (previous === undefined || previous === value.state) return;
    if (previous === "asleep") {
      this.triggerFlow("vehicle_woke_up");
    } else if (value.state === "asleep") {
      this.triggerFlow("vehicle_went_to_sleep");
    }
  };

  private readonly handleConnectivity = (value: SseConnectivity) => {
    if (value.networkInterface === "WiFi") {
      this.update("wifi_connected", value.status === "connected");
    } else if (value.networkInterface === "Cellular") {
      this.update("cellular_connected", value.status === "connected");
    }
  };

  async onInit() {
    await super.onInit();
    await this.settleInterruptedPairing();
    await this.startBluetooth();
    this.rebindProduct();
  }

  /** A paired car's Bluetooth link, while its "Bluetooth" setting is on. */
  private bluetooth?: VehicleLink;
  /** Whether Homey hears that car's advertisements, while the link exists. */
  private presence?: VehiclePresence;
  private presenceTimer?: NodeJS.Timeout;

  /**
   * A paired car Homey hears over Bluetooth stays available when the cloud
   * stream drops, and goes unavailable as before once Homey stops hearing it.
   * Nothing connects to the car to find out: see VehiclePresence.
   */
  public markStreamStale(message: string): void {
    this.streamStaleMessage = message;
    if (!this.presence) {
      super.markStreamStale(message);
      return;
    }
    this.followPresenceNow();
  }

  /**
   * Set while the cloud stream is down: turning Bluetooth off then makes the
   * car unavailable, and turning it on checks the car over the new link.
   */
  private streamStaleMessage?: string;

  /**
   * Homeys with advertisement subscriptions answer a presence check from a
   * cache the subscription keeps warm. On others each check is a 10 s scan,
   * so it runs only while the cloud is down.
   */
  private hearsAdvertisements(): boolean {
    // `hasFeature` is newer than the SDK's typings.
    const homey = this.homey as { hasFeature?: (feature: string) => boolean };
    return homey.hasFeature?.("ble-advertisements") === true;
  }

  /** Why the car's availability follows its presence right now, if it does. */
  private presenceReason(): "stream" | "startup" | undefined {
    if (this.vehicle !== undefined && this.vehicle === this.bluetooth?.standIn) return "startup";
    return this.streamStaleMessage === undefined ? undefined : "stream";
  }

  /** Where a check is instant it has just run; elsewhere one starts now, and the car keeps its state until it answers. */
  private followPresenceNow(): void {
    if (this.hearsAdvertisements()) this.followPresence();
    else this.checkPresence().catch(this.error);
  }

  /** Applies the last presence result. Another reason, such as a lapsed subscription, keeps its own message. */
  private followPresence(): void {
    const reason = this.presenceReason();
    if (!this.presence || !reason) return;
    if (this.presence.present) {
      this.clearAvailabilityReason(reason);
      return;
    }
    const current = this.getAvailabilityReason();
    if (reason === "stream" && (current === undefined || current === "stream")) {
      this.markUnavailable("stream", this.streamStaleMessage!);
    }
  }

  private async checkPresence(): Promise<void> {
    const { presence } = this;
    if (!presence) return;
    if (this.presenceTimer !== undefined) this.homey.clearTimeout(this.presenceTimer);
    this.presenceTimer = undefined;
    await presence.check();
    if (this.destroyed || presence !== this.presence) return;
    this.followPresence();
    const listening = this.hearsAdvertisements();
    // Another check may have finished while this one waited.
    if (this.presenceTimer !== undefined) this.homey.clearTimeout(this.presenceTimer);
    this.presenceTimer = undefined;
    if (!listening && this.presenceReason() === undefined) return;
    this.presenceTimer = this.homey.setTimeout(() => {
      this.presenceTimer = undefined;
      try {
        this.checkPresence().catch(this.error);
      } catch (error) {
        this.error(error);
      }
    }, listening ? PRESENCE_CHECK_MS : PRESENCE_SCAN_MS);
  }

  /** Bumped by every stop, so a start still loading when Bluetooth turns off cannot install its link. */
  private bluetoothGeneration = 0;

  private async startBluetooth(): Promise<void> {
    const device = this.getStoreValue(BLE_DEVICE_STORE_KEY) as unknown;
    const keyHex = this.getStoreValue(BLE_KEY_STORE_KEY) as unknown;
    if (!device || typeof keyHex !== "string" || !this.getSetting("ble_enabled")) return;
    const generation = this.bluetoothGeneration;
    try {
      const link = await createVehicleLink({
        ble: this.homey.ble as never,
        vin: this.getVin(),
        keyHex,
        device: device as never,
        accessToken: this.homey.app.oauth.getAccessToken,
        inRange: () => this.mayBeInBluetoothRange(),
        offlineMessage: this.homey.__("error.teslemetry_connecting"),
        log: (message) => this.log(message),
      });
      if (generation !== this.bluetoothGeneration || this.destroyed) {
        link.close().catch(this.error);
        return;
      }
      this.bluetooth = link;
      this.presence = new VehiclePresence(this.homey.ble as never, (device as BleDeviceRef).id);
      if (this.hearsAdvertisements()) {
        this.presence.keepCacheWarm().catch(this.error);
        this.checkPresence().catch(this.error);
      }
    } catch (error) {
      this.error("Failed to start the Bluetooth link", error);
    }
  }

  private stopBluetooth(): void {
    this.bluetoothGeneration++;
    this.bluetooth?.close().catch(this.error);
    this.bluetooth = undefined;
    this.presence?.close().catch(this.error);
    this.presence = undefined;
    if (this.presenceTimer !== undefined) this.homey.clearTimeout(this.presenceTimer);
    this.presenceTimer = undefined;
  }

  /**
   * As Home Assistant: Bluetooth first while Homey hears the car. A Homey that
   * would have to scan for that uses the car's own LocatedAtHome instead, not
   * the distance to Homey's configured location, which can be kilometres off;
   * unknown counts as in range, since with the cloud down the last report may
   * be all there is.
   */
  private mayBeInBluetoothRange(): boolean {
    if (this.hearsAdvertisements()) return this.presence?.present === true;
    return this.previousLocatedAtHome !== false;
  }

  /**
   * A key with no car stored means a pairing never finished, as when the
   * app restarted while the car waited for a key card. Turn the setting back
   * off so it does not claim a link that does not exist.
   */
  private async settleInterruptedPairing(): Promise<void> {
    if (!this.getStoreValue(BLE_KEY_STORE_KEY) || this.getStoreValue(BLE_DEVICE_STORE_KEY)) return;
    if (!this.getSetting("ble_enabled")) return;
    try {
      await this.setSettings({ ble_enabled: false });
      await this.homey.notifications.createNotification({
        excerpt: this.homey.__("local_vehicle.failed", { name: this.getName() }),
      });
    } catch (error) {
      this.error("Failed to settle an interrupted Bluetooth pairing", error);
    }
  }

  /**
   * See TeslemetryDevice.rebindProduct(). Re-registering the command
   * capability listeners here is harmless, not load-bearing - they read
   * `this.vehicle` dynamically on every call, so just reassigning it would
   * already point them at the new vehicle's API client.
   */
  public rebindProduct(): void {
    this.unbindProduct();
    this.resolveAndBindVehicle();
  }

  /** See TeslemetryDevice.unbindProduct(). */
  public unbindProduct(): void {
    this.vehicle?.sse.off("state", this.handleVehicleState);
    this.vehicle?.sse.off("connectivity", this.handleConnectivity);
    this.vehicle?.sse.off("data", this.followSnapshot);
    const sseCleanup = this.sseCleanup ?? [];
    this.sseCleanup = [];
    sseCleanup.forEach((off) => off());
    this.dropSnapshot();
    this.vehicle = undefined!;
  }

  public getProductKey(): string | undefined {
    return this.vehicle ? `vehicle:${this.vehicle.vin}` : undefined;
  }

  /**
   * A car's state publishes depend on server-side conditions, so silence is
   * not proof its values are wrong: the device stays available and shows a
   * warning naming when data last arrived. See
   * TeslemetryDevice.markProductSilent().
   */
  public markProductSilent(lastEventAt: number): void {
    if (this.silenceWarningShown || this.destroyed) return;
    this.silenceWarningShown = true;
    const time = formatClockTime(lastEventAt, this.homey.clock.getTimezone());
    this.setWarning(this.homey.__("warning.no_data_since", { time })).catch(this.error);
  }

  public clearProductSilence(): void {
    this.streamStaleMessage = undefined;
    if (!this.silenceWarningShown || this.destroyed) return;
    this.silenceWarningShown = false;
    this.unsetWarning().catch(this.error);
  }

  public getVin(): string {
    return this.getData().vin;
  }

  /**
   * With no Products generation to bind to while the cloud is unreachable,
   * such as after a restart during an internet outage, a car with a
   * Bluetooth link binds to the link alone.
   */
  private localOnlyVehicle(): VehicleDetails | undefined {
    if (this.homey.app.isReady?.() ?? true) return undefined;
    if (this.homey.app.notReadyAvailability().reason !== "startup") return undefined;
    return this.bluetooth?.standIn;
  }

  private resolveAndBindVehicle(): void {
    const standIn = this.localOnlyVehicle();
    let vehicle: VehicleDetails;
    try {
      const found = this.homey.app.products?.vehicles?.[this.getVin()] ?? standIn;
      if (!found) throw new Error("No vehicle found");
      vehicle = found;
    } catch (e) {
      if (!(this.homey.app.isReady?.() ?? true)) {
        this.markAppNotReady();
        return;
      }
      this.log("Failed to initialize Vehicle device");
      this.error(e);
      this.markUnavailable("binding", this.homey.__("error.vehicle_not_found"));
      return;
    }

    // Present but ineligible (access/telemetry/key/polling): revalidated with
    // the exact predicate pairing uses, so an already-paired vehicle that
    // loses eligibility doesn't stay bound with a frozen last-known state.
    const eligibility = vehicle === standIn ? { eligible: true as const } : checkVehicleEligibility(vehicle.metadata);
    if (!eligibility.eligible) {
      this.log(
        `Vehicle ${this.getVin()} is present but not eligible (${eligibility.reason})`,
      );
      this.markUnavailable(
        "eligibility",
        this.homey.__(VEHICLE_INELIGIBILITY_MESSAGE_KEY[eligibility.reason]),
      );
      return;
    }

    this.vehicle = vehicle;
    if (vehicle === standIn) {
      // Bound to the link alone, the car is available only while Homey hears it over Bluetooth.
      this.markUnavailable("startup", this.homey.app.notReadyAvailability().message);
      this.followPresenceNow();
    } else {
      this.clearAvailabilityReason("startup");
    }
    this.clearAvailabilityReason("binding");
    this.clearAvailabilityReason("eligibility");

    // `null` means the server couldn't read the vehicle's config: leave
    // settability as it is rather than locking the tiles.
    const canActuateTrunks = this.vehicle.metadata.config?.can_actuate_trunks;
    if (canActuateTrunks != null) {
      for (const capability of ["onoff.frunk", "onoff.trunk"]) {
        this.setCapabilityOptions(capability, {
          ...this.driver.manifest.capabilitiesOptions[capability],
          setable: canActuateTrunks,
        }).catch(this.error);
      }
    }
    // A device keeps the capabilitiesOptions it was paired with, so re-apply
    // the manifest's range to already-paired vehicles.
    this.setCapabilityOptions(
      "target_temperature",
      this.driver.manifest.capabilitiesOptions["target_temperature"],
    ).catch(this.error);
    // Essential behavior: state/connectivity SSE listeners and all command
    // capability listeners. Registered before the signal replay below so a
    // synchronous throw from a malformed cached signal (e.g.
    // handleBatteryLevel reading an unexpected capability value) can never
    // leave this device without them.
    this.vehicle.sse.on("state", this.handleVehicleState);
    this.vehicle.sse.on("connectivity", this.handleConnectivity);
    this.registerCommandCapabilityListeners();
    // Before the signals: a cached "data" event must be seen ahead of its fields.
    this.vehicle.sse.on("data", this.followSnapshot);

    // --- Signals (Incoming Data) ---
    // Optional/fallible: registering a signal handler replays any cached
    // value synchronously, and per-signal handlers can throw on malformed
    // cached data (e.g. handleBatteryLevel reading an unexpected capability
    // value). Wrapped as a whole so a throw here can't undo the essential
    // registration above; onSignal() itself isolates one signal's failure
    // from the rest so this outer catch is only a last resort for a throw
    // outside a signal callback (e.g. building a field name to register).
    try {
      this.registerSignalListeners();
      if (this.signalHandlerFailures > 0) {
        this.log(
          `Vehicle device registered with ${this.signalHandlerFailures} signal handler failure(s); affected capabilities may be stale until their next live update`,
        );
      }
    } catch (e) {
      this.error("Failed to register Vehicle signal listeners", e);
    }
    // Products usually resolve only after onInit() reconciled the capabilities.
    if (vehicle !== standIn) this.reconcileCapabilities();
  }

  private registerSignalListeners(): void {
    this.signalHandlerFailures = 0;

    // Battery & Range
    this.onSignal("BatteryLevel", (value) =>
      this.handleBatteryLevel(value),
    );
    this.onSignal("EstBatteryRange", (value) => {
      if (value !== undefined && value !== null) {
        this.updateWithThresholdTriggers(
          "measure_distance.range",
          value * MILES_TO_KILOMETERS,
          "range_remaining_above",
          "range_remaining_below",
          "kilometers",
        );
      }
    });

    // Charging
    this.onSignal("DetailedChargeState", (value) =>
      this.handleDetailedChargeState(value),
    );
    this.onSignal("ChargerVoltage", (value) =>
      this.update("measure_voltage", value),
    );
    this.onSignal("ChargeCurrentRequest", (value) =>
      this.update("charging_amps", value),
    );
    this.onSignal("ChargeLimitSoc", (value) => {
      if (value !== undefined && value !== null) {
        this.update("charge_limit", value / 100);
      }
    });
    this.onSignal("ChargeAmps", (value) =>
      this.update("measure_current", this.isUnplugged() ? 0 : value),
    );
    this.onSignal("TimeToFullCharge", (value) =>
      this.updateWithThresholdTriggers(
        "time_to_full_charge",
        value == null ? value : value * 60,
        "time_to_full_charge_above",
        "time_to_full_charge_below",
        "minutes",
      ),
    );
    this.onSignal("ScheduledChargingMode", (value) =>
      this.update("scheduled_charging_mode", scheduledChargingModeMap.get(value)),
    );
    this.onSignal("ScheduledChargingPending", (value) =>
      this.update("scheduled_charging_pending", value),
    );

    // Measured at the battery, so it holds for both AC and DC charging;
    // ACChargingEnergyIn is wall-side and must be ignored during DC.
    this.onSignal("DCChargingEnergyIn", (value) =>
      this.handleChargeSessionEnergy(value),
    );

    // One wire message carries both power fields (DC is 0 during an AC
    // session), so each handler resolves from the latest of both rather
    // than letting whichever key arrives last win.
    const handleChargingPower = (
      key: "ACChargingPower" | "DCChargingPower",
      value: number | null | undefined,
    ) => {
      if (this.isUnplugged()) return this.update("measure_power", 0);
      const ac =
        key === "ACChargingPower"
          ? value
          : this.vehicle.sse.cache.data?.ACChargingPower;
      const dc =
        key === "DCChargingPower"
          ? value
          : this.vehicle.sse.cache.data?.DCChargingPower;
      const kw = typeof dc === "number" && dc > 0 ? dc : ac;
      return this.update("measure_power", kw ? kw * 1000 : kw);
    };
    this.onSignal("ACChargingPower", (value) =>
      handleChargingPower("ACChargingPower", value),
    );
    this.onSignal("DCChargingPower", (value) =>
      handleChargingPower("DCChargingPower", value),
    );

    // Lifetime Energy
    this.onSignal("LifetimeEnergyGainedRegen", (value) => {
      if (value !== undefined && value !== null) {
        this.update("meter_power.regen", value);
      }
    });

    // Lock & Sentry & Security
    this.onSignal("Locked", (value) => this.update("locked", value));
    this.onSignal("SentryMode", (value) => {
      this.update("onoff.sentry", value !== "SentryModeStateOff");
      this.update("alarm_motion", value === "SentryModeStatePanic");
    });
    this.onSignal("PinToDriveEnabled", (value) => {
      if (value !== undefined && value !== null) {
        this.update("alarm_generic.pin_to_drive", value);
      }
    });
    this.onSignal("ValetModeEnabled", (value) => {
      if (value !== undefined && value !== null) {
        this.update("alarm_generic.valet_mode", value);
      }
    });

    this.onSignal("ChargePortLatch", (value) =>
      // 'Engaged' -> Locked?
      this.update("locked.charge_latch", chargePortLatchMap.get(value)),
    );
    this.onSignal("ChargePortDoorOpen", (value) =>
      this.update("onoff.charge_port", value),
    );

    // Climate
    const updateThermostatMode = () =>
      this.updateFromSnapshot("thermostat_mode", () => {
        this.update("thermostat_mode", this.currentThermostatMode());
      });
    this.onSignal("HvacPower", updateThermostatMode);
    this.onSignal("DefrostMode", updateThermostatMode);
    this.onSignal("ClimateKeeperMode", updateThermostatMode);
    this.onSignal("RearDefrostEnabled", (value) =>
      this.update("alarm_generic.rear_defrost", value),
    );
    this.onSignal("CabinOverheatProtectionMode", (value) =>
      this.update("cop_mode", copModeMap.get(value)),
    );
    this.onSignal("CabinOverheatProtectionTemperatureLimit", (value) =>
      this.updateGatedCapability(
        "cop_temperature_limit",
        copTemperatureLimitMap.get(value),
      ),
    );

    // Software Update - derived from stream fields only (no REST-polled raw
    // status enum is available here), mirroring the Teslemetry HA
    // integration's streaming update entity: download/install percentage and
    // scheduled-start-time presence, not a literal status string.
    const updateSoftwareUpdate = () =>
      this.updateFromSnapshot("software_update_status", () =>
        this.recomputeSoftwareUpdateStatus(),
      );
    this.onSignal("SoftwareUpdateDownloadPercentComplete", updateSoftwareUpdate);
    this.onSignal("SoftwareUpdateInstallationPercentComplete", updateSoftwareUpdate);
    this.onSignal("SoftwareUpdateScheduledStartTime", updateSoftwareUpdate);
    this.onSignal("SoftwareUpdateVersion", updateSoftwareUpdate);
    this.onSignal("Version", updateSoftwareUpdate);

    // Temperature requests are per physical side, not driver/passenger;
    // track both and let the current RHD reading pick the driver's.
    this.onSignal("HvacLeftTemperatureRequest", (value) => {
      this.hvacTemperatureRequest.left = value;
      this.updateDriverTemperatureRequest();
    });
    this.onSignal("HvacRightTemperatureRequest", (value) => {
      this.hvacTemperatureRequest.right = value;
      this.updateDriverTemperatureRequest();
    });
    this.onSignal("RightHandDrive", (value) => {
      if (value === null || value === undefined) return;
      this.streamedRightHandDrive = value;
      this.updateDriverTemperatureRequest();
    });
    this.onSignal("InsideTemp", (value) =>
      this.update("measure_temperature", value),
    );
    this.onSignal("OutsideTemp", (value) =>
      this.updateWithThresholdTriggers(
        "measure_temperature.outside",
        value,
        "outside_temperature_above",
        "outside_temperature_below",
        "degrees",
      ),
    );
    this.onSignal("HvacSteeringWheelHeatLevel", (value) =>
      this.update("steering_wheel_heater", String(value)),
    );
    this.onSignal("HvacSteeringWheelHeatAuto", (value) =>
      this.update("onoff.auto_steering_wheel_heat", value),
    );
    this.onSignal("AutoSeatClimateLeft", (value) =>
      this.update("onoff.auto_seat_climate_left", value),
    );
    this.onSignal("AutoSeatClimateRight", (value) =>
      this.update("onoff.auto_seat_climate_right", value),
    );
    this.onSignal("SeatHeaterLeft", (value) =>
      this.updateGatedCapability("seat_heater.front_left", String(value)),
    );
    this.onSignal("SeatHeaterRight", (value) =>
      this.updateGatedCapability("seat_heater.front_right", String(value)),
    );
    this.onSignal("SeatHeaterRearLeft", (value) =>
      this.updateGatedCapability("seat_heater.rear_left", String(value)),
    );
    this.onSignal("SeatHeaterRearRight", (value) =>
      this.updateGatedCapability("seat_heater.rear_right", String(value)),
    );
    this.onSignal("SeatHeaterRearCenter", (value) =>
      this.updateGatedCapability("seat_heater.rear_center", String(value)),
    );
    this.onSignal("ClimateSeatCoolingFrontLeft", (value) =>
      this.updateGatedCapability("seat_cooler.front_left", String(value)),
    );
    this.onSignal("ClimateSeatCoolingFrontRight", (value) =>
      this.updateGatedCapability("seat_cooler.front_right", String(value)),
    );

    // Doors & Windows (Assuming Signal names)
    this.onSignal("DoorState", (value) => {
      if (isBool(value?.DriverFront)) {
        this.update("alarm_contact.fl", value.DriverFront);
      }
      if (isBool(value?.PassengerFront)) {
        this.update("alarm_contact.fr", value.PassengerFront);
      }
      if (isBool(value?.DriverRear)) {
        this.update("alarm_contact.rl", value.DriverRear);
      }
      if (isBool(value?.PassengerRear)) {
        this.update("alarm_contact.rr", value.PassengerRear);
      }
      if (isBool(value?.TrunkFront)) {
        this.update("onoff.frunk", value.TrunkFront);
      }
      if (isBool(value?.TrunkRear)) this.update("onoff.trunk", value.TrunkRear);
    });

    const handleWindow = () => {
      const { FdWindow, FpWindow, RdWindow, RpWindow } =
        this.vehicle.sse.cache?.data ?? {};
      const anyOpen =
        windowMap.get(FdWindow) ||
        windowMap.get(FpWindow) ||
        windowMap.get(RdWindow) ||
        windowMap.get(RpWindow);
      this.update("windowcoverings_closed", !anyOpen);
    };
    const updateWindows = () =>
      this.updateFromSnapshot("windowcoverings_closed", handleWindow);

    this.onSignal("FdWindow", updateWindows);
    this.onSignal("FpWindow", updateWindows);
    this.onSignal("RdWindow", updateWindows);
    this.onSignal("RpWindow", updateWindows);

    // Cybertruck Tonneau
    this.onSignal("TonneauPosition", (value) =>
      this.update(
        "windowcoverings_closed.tonneau",
        tonneauPositionClosedMap.get(value),
      ),
    );
    this.onSignal("TonneauOpenPercent", (value) => {
      if (value !== undefined && value !== null) {
        this.update("windowcoverings_set.tonneau", value / 100);
      }
    });

    // Cybertruck Powershare (vehicle-to-home)
    this.onSignal("PowershareStatus", (value) => {
      this.update("powershare_status", powershareStatusMap.get(value));
      if (!powershareStatusMap.has(value)) return;
      this.powershareStatus = value;
      this.updateEvChargingState();
    });
    if (isCybertruck(this.getVin())) {
      this.onSignal("OffroadLightbarPresent", () => this.reconcileCapabilities());
    }
    this.onSignal("PowershareStopReason", (value) =>
      this.update("powershare_stop_reason", powershareStopReasonMap.get(value)),
    );
    this.onSignal("PowershareType", (value) =>
      this.update("powershare_type", powershareTypeMap.get(value)),
    );
    this.onSignal("PowershareHoursLeft", (value) =>
      this.update("powershare_hours_left", value),
    );
    this.onSignal("PowershareInstantaneousPowerKW", (value) =>
      this.update("measure_power.powershare", value ? value * 1000 : value),
    );

    // Tire Pressure (TPMS)
    // TpmsLastSeenPressureTime* stay unsurfaced: their timestamps report
    // incorrectly, coming out in the vehicle's timezone only when read as
    // Pacific Time.
    this.onSignal("TpmsPressureFl", (value) =>
      this.handleTirePressure("fl", "Front left", value),
    );
    this.onSignal("TpmsPressureFr", (value) =>
      this.handleTirePressure("fr", "Front right", value),
    );
    this.onSignal("TpmsPressureRl", (value) =>
      this.handleTirePressure("rl", "Rear left", value),
    );
    this.onSignal("TpmsPressureRr", (value) =>
      this.handleTirePressure("rr", "Rear right", value),
    );

    // HV battery pack diagnostics
    this.onSignal("BrickVoltageMax", (value) =>
      this.update("measure_voltage.brick_max", value),
    );
    this.onSignal("BrickVoltageMin", (value) =>
      this.update("measure_voltage.brick_min", value),
    );
    this.onSignal("ModuleTempMax", (value) =>
      this.update("measure_temperature.module_max", value),
    );
    this.onSignal("ModuleTempMin", (value) =>
      this.update("measure_temperature.module_min", value),
    );

    this.onSignal("TpmsSoftWarnings", (value) => {
      this.lastTpmsSoftWarnings = value ?? undefined;
      this.updateFromSnapshot("tpms_warning", () => this.updateTpmsWarningLevel());
    });
    this.onSignal("TpmsHardWarnings", (value) => {
      this.lastTpmsHardWarnings = value ?? undefined;
      this.updateFromSnapshot("tpms_warning", () => this.updateTpmsWarningLevel());
    });

    // Vehicle Status
    this.onSignal("Odometer", (value) => {
      if (value !== undefined && value !== null) {
        this.update("measure_distance.odometer", value * MILES_TO_KILOMETERS);
      }
    });
    this.onSignal("VehicleSpeed", (value) => {
      if (value !== undefined && value !== null) {
        this.handleSpeed(value);
      }
    });
    this.onSignal("Gear", (value) => {
      if (value === "ShiftStateP") this.update("gear", "P");
      else if (value === "ShiftStateR") this.update("gear", "R");
      else if (value === "ShiftStateN") this.update("gear", "N");
      else if (value === "ShiftStateD") this.update("gear", "D");
    });
    this.onSignal("MilesSinceReset", (value) => {
      if (value !== undefined && value !== null) {
        this.update("measure_distance.since_reset", value * MILES_TO_KILOMETERS);
      }
    });
    this.onSignal("SelfDrivingMilesSinceReset", (value) => {
      if (value !== undefined && value !== null) {
        this.update(
          "measure_distance.fsd_since_reset",
          value * MILES_TO_KILOMETERS,
        );
      }
    });

    // Navigation
    this.onSignal("MinutesToArrival", (value) =>
      this.updateWithThresholdTriggers(
        "minutes_to_arrival",
        value,
        "minutes_to_arrival_above",
        "minutes_to_arrival_below",
        "minutes",
      ),
    );
    this.onSignal("MilesToArrival", (value) =>
      this.updateWithThresholdTriggers(
        "measure_distance.arrival",
        value == null ? value : value * MILES_TO_KILOMETERS,
        "distance_to_arrival_above",
        "distance_to_arrival_below",
        "kilometers",
      ),
    );

    // The car nulls neither of these when navigation ends
    // (RouteTrafficMinutesDelay is not even nullable), and can still report
    // them with no destination, so they show only while there is one. A live
    // value reported just before a new trip's destination is kept for that
    // trip; a cached one is the ended trip's.
    const trip: { delay?: number | null; energy?: number | null } = {};
    const cachedValues = new Set<keyof typeof trip>();
    let ended = false;
    const keepTripValue = (key: keyof typeof trip, value: number | null) => {
      trip[key] = value;
      if (this.handlingCached) cachedValues.add(key);
      else cachedValues.delete(key);
    };
    const tripValue = (value: number | null | undefined) =>
      this.vehicle.sse.cache?.data?.DestinationName === null ? null : value;
    const updateDelay = () =>
      this.updateFromSnapshot("route_traffic_delay", () => {
        this.updateWithThresholdTriggers(
          "route_traffic_delay",
          tripValue(trip.delay),
          "route_traffic_delay_above",
          "route_traffic_delay_below",
          "minutes",
        );
      });
    const updateEnergy = () =>
      this.updateFromSnapshot("measure_battery.arrival", () => {
        this.updateWithThresholdTriggers(
          "measure_battery.arrival",
          tripValue(trip.energy),
          "energy_at_arrival_above",
          "energy_at_arrival_below",
          "percentage",
        );
      });
    this.onSignal("RouteTrafficMinutesDelay", (value) => {
      keepTripValue("delay", value);
      updateDelay();
    });
    this.onSignal("ExpectedEnergyPercentAtTripArrival", (value) => {
      keepTripValue("energy", value);
      updateEnergy();
    });
    this.onSignal("DestinationName", (value) => {
      this.update("navigation_destination", value ?? "");
      if (ended && value !== null && !this.handlingCached) {
        for (const key of cachedValues) trip[key] = undefined;
      }
      // Only when navigation starts or ends: another write beside a value's
      // own in the same event would fire its threshold cards twice.
      if (value === null || ended) {
        updateDelay();
        updateEnergy();
      }
      ended = value === null;
      // The ended trip's values may follow in the same event.
      if (ended) {
        queueMicrotask(() => {
          trip.delay = undefined;
          trip.energy = undefined;
        });
      }
    });

    // Presence (native vehicle-reported at-home/at-work, not derived from
    // raw coordinates). Only ever updates if the account has granted the
    // vehicle_location scope and the vehicle has resolved a location - see
    // handleLocatedAtHome()/handleLocatedAtWork() for the degrade-gracefully
    // behavior when it hasn't.
    this.onSignal("LocatedAtHome", (value) => this.handleLocatedAtHome(value));
    this.onSignal("LocatedAtWork", (value) => this.handleLocatedAtWork(value));

    // Raw coordinates, gated on the same vehicle_location scope as the
    // presence signals above - if it isn't granted, Location never arrives
    // and measure_latitude/measure_longitude just stay at their unset/null
    // value. Never substitute { 0, 0 } for a missing position.
    this.onSignal("Location", (value) => {
      if (!value) return;
      this.update("measure_latitude", value.latitude);
      this.update("measure_longitude", value.longitude);
      this.updateDistanceFromHome(value.latitude, value.longitude);
    });

    // Driver seat occupancy/belt. DriverSeatBelt is "the driver has
    // unbuckled their seat belt", not "belt fastened" - an unknown reading
    // arrives as null and is ignored rather than treated as either state.
    // See updateDriverUnbuckledAlarm() for why the alarm needs both signals.
    this.onSignal("DriverSeatOccupied", (value) => {
      if (value === undefined || value === null) return;
      this.update("driver_seat_occupied", value);
      this.driverSeatOccupied = value;
      this.updateDriverUnbuckledAlarm();
    });
    this.onSignal("DriverSeatBelt", (value) => {
      if (value === undefined || value === null) return;
      this.driverSeatBeltUnlatched = value;
      this.updateDriverUnbuckledAlarm();
    });

    // Guest Mode
    this.onSignal("GuestModeEnabled", (value) =>
      this.update("onoff.guest_mode", value),
    );

    // Media Volume
    this.onSignal("MediaAudioVolume", (value) => {
      if (value !== undefined && value !== null) {
        this.lastVolume = value;
        if (!this.muted) {
          this.update("volume_set", value / this.volumeMax);
        }
      }
    });

    this.onSignal("MediaAudioVolumeMax", (value) => {
      if (value !== undefined && value !== null) {
        this.volumeMax = value;
      }
    });

    this.onSignal("MediaAudioVolumeIncrement", (value) => {
      if (value !== undefined && value !== null) {
        this.volumeIncrement = value;
      }
    });

    // Media Playback Status
    const handlePlaybackStatus = (
      value:
        | SseData["data"]["CenterDisplay"]
        | SseData["data"]["MediaPlaybackStatus"],
    ) => {
      if (!value) return;
      const display = centerDisplayMap.get(
        value?.startsWith("CenterDisplay")
          ? (value as SseData["data"]["CenterDisplay"])
          : this.vehicle.sse.cache.data?.CenterDisplay,
      );
      const playback =
        (value?.startsWith("MediaStatus")
          ? value
          : this.vehicle.sse.cache.data?.MediaPlaybackStatus) ===
        "MediaStatusPlaying";

      this.update("speaker_playing", display && playback);
    };

    this.onSignal("MediaPlaybackStatus", handlePlaybackStatus);
    this.onSignal("CenterDisplay", handlePlaybackStatus);

    // Media Track Information
    this.onSignal("MediaNowPlayingTitle", (value) => {
      this.update("speaker_track", value ?? "");
    });

    this.onSignal("MediaNowPlayingArtist", (value) => {
      this.update("speaker_artist", value ?? "");
    });

    this.onSignal("MediaNowPlayingAlbum", (value) => {
      this.update("speaker_album", value ?? "");
    });

    // Media Duration and Position (convert ms to seconds)
    this.onSignal("MediaNowPlayingDuration", (value) => {
      if (value !== undefined && value !== null) {
        this.update("speaker_duration", value / 1000);
      }
    });

    this.onSignal("MediaNowPlayingElapsed", (value) => {
      if (value !== undefined && value !== null) {
        this.update("speaker_position", value / 1000);
      }
    });
  }

  /**
   * Routes every vehicle command through action()'s 9s timeout race after
   * first validating Tesla's `{ response: { result, reason } }` envelope, so
   * an explicit `result: false` surfaces as a rejected capability/Flow
   * promise instead of resolving as success - except for the benign reasons
   * handleApiResponse accepts (e.g. `already_set`). The generic constraint means a
   * command whose response shape lacks `result` (e.g. wakeUp()) won't compile
   * here - call action() directly for those instead.
   */
  private vehicleAction<
    T extends { response: { result: boolean; reason?: string } },
  >(promise: Promise<T>): Promise<void> {
    return this.action(promise.then(this.handleApiResponse));
  }

  /**
   * The last trunk toggle, and the DoorState report it was sent on. Until the
   * vehicle sends a newer report, a repeated press would otherwise toggle the
   * trunk back.
   */
  private trunkToggle?: { report: unknown; open: boolean };

  /**
   * Opens or closes the rear trunk, never the other way, as Home Assistant's
   * rear trunk cover does. A vehicle with Bluetooth paired, or one that uses
   * the command protocol (`proxy`; `null` is unknown), takes a real open or
   * close. Any other only has actuate_trunk, a toggle, which cannot reach a
   * chosen position from an unknown one.
   */
  private async moveTrunk(open: boolean): Promise<void> {
    if (this.bluetooth) {
      const { commands } = this.bluetooth;
      return this.vehicleAction(open ? commands.open_rear_trunk() : commands.close_rear_trunk());
    }
    if (this.vehicle.metadata.proxy === true) {
      return this.vehicleAction(this.vehicle.api.closure({ rearTrunk: open ? "open" : "close" }));
    }
    const report = this.vehicle.sse.cache?.data?.DoorState;
    const previous = this.trunkToggle;
    const isOpen = previous && previous.report === report ? previous.open : report?.TrunkRear;
    if (!isBool(isOpen)) throw new Error(this.homey.__("error.trunk_state_unknown"));
    if (isOpen === open) return;

    const toggle = { report, open };
    this.trunkToggle = toggle;
    const command = this.vehicle.api.actuateTrunk("rear");
    // On the command itself, not vehicleAction(): that gives up after
    // ACTION_TIMEOUT while the toggle can still reach the vehicle.
    command
      .then((answer) => answer?.response?.result === true, () => false)
      .then((moved) => {
        if (!moved && this.trunkToggle === toggle) this.trunkToggle = previous;
      })
      .catch(this.error);
    return this.vehicleAction(command);
  }

  // --- Capability Listeners (Actions) ---
  private registerCommandCapabilityListeners(): void {
    // Locked
    this.registerCommandListener("locked", async (value) => {
      return this.vehicleAction(
        value
          ? (this.bluetooth?.commands.door_lock() ?? this.vehicle.api.lockDoors())
          : (this.bluetooth?.commands.door_unlock() ?? this.vehicle.api.unlockDoors()),
      );
    });

    // Climate
    this.registerCommandListener("thermostat_mode", async (value) => {
      await this.setThermostatMode(value);
    });

    this.registerCommandListener("cop_mode", async (value) => {
      await this.setCopMode(value);
    });

    this.registerCommandListener("cop_temperature_limit", async (value) => {
      await this.setCopTemperatureLimit(value);
    });

    this.registerCommandListener("target_temperature", async (value) => {
      return this.vehicleAction(this.vehicle.api.setTemps(value, value));
    });

    this.registerCommandListener("steering_wheel_heater", async (value) => {
      switch (value) {
        case "0":
          return this.vehicleAction(
            this.vehicle.api.setSteeringWheelHeater(false),
          );
        case "1":
          return this.vehicleAction(
            this.vehicle.api.setSteeringWheelHeatLevel(1),
          );
        case "3":
          return this.vehicleAction(
            this.vehicle.api.setSteeringWheelHeatLevel(3),
          );
        default:
          throw new Error("Invalid level");
      }
    });
    this.registerCommandListener("seat_heater.front_left", async (value) => {
      return this.vehicleAction(
        this.vehicle.api.setSeatHeater("front_left", Number(value)),
      );
    });

    this.registerCommandListener(
      "seat_heater.front_right",
      async (value) => {
        return this.vehicleAction(
          this.vehicle.api.setSeatHeater("front_right", Number(value)),
        );
      },
    );
    this.registerCommandListener("seat_heater.rear_left", async (value) => {
      return this.vehicleAction(
        this.vehicle.api.setSeatHeater("rear_left", Number(value)),
      );
    });
    this.registerCommandListener("seat_heater.rear_right", async (value) => {
      return this.vehicleAction(
        this.vehicle.api.setSeatHeater("rear_right", Number(value)),
      );
    });
    this.registerCommandListener(
      "seat_heater.rear_center",
      async (value) => {
        return this.vehicleAction(
          this.vehicle.api.setSeatHeater("rear_center", Number(value)),
        );
      },
    );
    this.registerCommandListener("seat_cooler.front_left", async (value) => {
      return this.vehicleAction(
        this.vehicle.api.setSeatCooler("front_left", Number(value)),
      );
    });
    this.registerCommandListener(
      "seat_cooler.front_right",
      async (value) => {
        return this.vehicleAction(
          this.vehicle.api.setSeatCooler("front_right", Number(value)),
        );
      },
    );

    // Charge
    this.registerCommandListener("evcharger_charging", async (value) => {
      return this.vehicleAction(
        value
          ? (this.bluetooth?.commands.charge_start() ?? this.vehicle.api.startCharging())
          : (this.bluetooth?.commands.charge_stop() ?? this.vehicle.api.stopCharging()),
      );
    });

    this.registerCommandListener("charge_limit", async (value: number) => {
      return this.vehicleAction(
        this.sendChargeLimit(Math.round(value * 100)),
      );
    });

    this.registerCommandListener("charging_amps", async (value: number) => {
      return this.vehicleAction((this.bluetooth?.commands.set_charging_amps(value) ?? this.vehicle.api.setChargingAmps(value)));
    });

    this.registerCommandListener("onoff.charge_port", async (value) => {
      return this.vehicleAction(
        value
          ? (this.bluetooth?.commands.charge_port_door_open() ?? this.vehicle.api.openChargePort())
          : (this.bluetooth?.commands.charge_port_door_close() ?? this.vehicle.api.closeChargePort()),
      );
    });

    // Sentry & Valet
    this.registerCommandListener("onoff.sentry", async (value) => {
      return this.vehicleAction(this.vehicle.api.setSentryMode(value));
    });

    // Guest Mode
    this.registerCommandListener("onoff.guest_mode", async (value) => {
      return this.vehicleAction(this.vehicle.api.setGuestMode(value));
    });

    // Auto seat climate & auto steering wheel heat
    this.registerCommandListener(
      "onoff.auto_seat_climate_left",
      async (value) => {
        return this.vehicleAction(
          this.vehicle.api.setAutoSeatClimate("front_left", value),
        );
      },
    );
    this.registerCommandListener(
      "onoff.auto_seat_climate_right",
      async (value) => {
        return this.vehicleAction(
          this.vehicle.api.setAutoSeatClimate("front_right", value),
        );
      },
    );
    this.registerCommandListener(
      "onoff.auto_steering_wheel_heat",
      async (value) => {
        return this.vehicleAction(
          this.vehicle.api.setAutoSteeringWheelHeat(value),
        );
      },
    );

    // Doors/Frunk/Trunk
    // The frunk can only be opened remotely. Rejecting a close keeps Homey
    // from committing "closed" while the frunk is still physically open.
    this.registerCommandListener("onoff.frunk", async (value) => {
      if (!value) throw new Error(this.homey.__("error.frunk_cannot_close"));
      return this.vehicleAction((this.bluetooth?.commands.actuate_trunk("front") ?? this.vehicle.api.actuateTrunk("front")));
    });

    this.registerCommandListener("onoff.trunk", async (value) => this.moveTrunk(value));

    this.registerCommandListener("windowcoverings_closed", async (value) => {
      const { latitude, longitude } = this.vehicle.sse.cache?.data
        ?.Location || { latitude: 0, longitude: 0 };
      return this.vehicleAction(
        value
          ? this.vehicle.api.windowControl("close", latitude, longitude)
          : this.vehicle.api.windowControl("vent", latitude, longitude),
      );
    });

    // Cybertruck tonneau: closure() only supports the open/close endpoints,
    // not an arbitrary position, so this is the sole settable tonneau control.
    this.registerCommandListener(
      "windowcoverings_closed.tonneau",
      async (value) => {
        return this.vehicleAction(
          this.vehicle.api.closure({ tonneau: value ? "close" : "open" }),
        );
      },
    );

    // Legacy S/X sunroof: sunRoofControl only supports vent/close/stop
    // endpoints, not an arbitrary position, so this is the sole settable
    // sunroof control (no continuous position telemetry exists to read back).
    this.registerCommandListener(
      "windowcoverings_closed.sunroof",
      async (value) => {
        return this.vehicleAction(
          this.vehicle.api.sunRoofControl(value ? "close" : "vent"),
        );
      },
    );

    // Buttons
    this.registerCommandListener("button.flash", async () => {
      return this.vehicleAction((this.bluetooth?.commands.flash_lights() ?? this.vehicle.api.flashLights()));
    });

    this.registerCommandListener("button.honk", async () => {
      return this.vehicleAction((this.bluetooth?.commands.honk_horn() ?? this.vehicle.api.honkHorn()));
    });

    this.registerCommandListener("button.keyless", async () => {
      return this.vehicleAction(this.vehicle.api.remoteStart());
    });

    this.registerCommandListener("button.homelink", async () =>
      this.triggerHomelink(),
    );

    // wakeUp()'s response shape is the vehicle's own state payload, not a
    // { result, reason } envelope - route it through action() directly.
    this.registerCommandListener("button.wakeup", async () => {
      return this.action((this.bluetooth?.commands.wake_up() ?? this.vehicle.api.wakeUp()));
    });

    this.registerCommandListener("button.bioweapon", async () => {
      return this.vehicleAction(
        this.vehicle.api.setBioweaponDefenseMode(true, true),
      );
    });

    // Media Play/Pause: media_toggle_playback is a toggle, so only send it
    // when playback is not already in the requested state (HA parity: play
    // unless playing, pause only while playing).
    this.registerCommandListener("speaker_playing", async (value) => {
      const playing =
        this.vehicle.sse.cache?.data?.MediaPlaybackStatus ===
        "MediaStatusPlaying";
      if (value === playing) return;
      return this.vehicleAction(this.vehicle.api.mediaTogglePlayback());
    });

    // Media Next Track
    this.registerCommandListener("speaker_next", async () => {
      return this.vehicleAction(this.vehicle.api.mediaNextTrack());
    });

    // Media Previous Track
    this.registerCommandListener("speaker_prev", async () => {
      return this.vehicleAction(this.vehicle.api.mediaPreviousTrack());
    });

    // Media Volume Control
    this.registerCommandListener("volume_set", async (value: number) =>
      this.adjustVolume(value * this.volumeMax),
    );

    // Media Mute Toggle: mute sends 0 and shows it; unmute restores the last
    // known volume.
    this.registerCommandListener("volume_mute", async (value: boolean) =>
      value
        ? this.adjustVolume(0, { muted: true, showOnTile: true })
        : this.adjustVolume(this.lastVolume, { showOnTile: true }),
    );

    // Media Volume Step (relative, using Tesla's own reported increment)
    this.registerCommandListener("volume_up", async () =>
      this.adjustVolume(
        Math.min(this.volumeMax, this.lastVolume + this.volumeIncrement),
      ),
    );

    this.registerCommandListener("volume_down", async () =>
      this.adjustVolume(Math.max(0, this.lastVolume - this.volumeIncrement)),
    );
  }

  /**
   * Sends adjustVolume() after committing the local volume state it implies
   * (the muted flag, the baseline the next volume step builds on and, for
   * mute/unmute, the tile), and rolls all of it back if the command fails -
   * otherwise a rejected mute leaves the tile at 0 with MediaAudioVolume
   * updates suppressed, and a rejected step moves the baseline anyway.
   */
  private async adjustVolume(
    volume: number,
    { muted = false, showOnTile = false } = {},
  ): Promise<void> {
    const previousMuted = this.muted;
    const previousVolume = this.lastVolume;
    const previousTile = this.getCapabilityValue("volume_set");
    this.muted = muted;
    if (!muted) this.lastVolume = volume;
    if (showOnTile) await this.update("volume_set", volume / this.volumeMax);
    try {
      await this.vehicleAction(this.vehicle.api.adjustVolume(volume));
    } catch (error) {
      this.muted = previousMuted;
      this.lastVolume = previousVolume;
      if (showOnTile) await this.update("volume_set", previousTile);
      throw error;
    }
  }

  async onUninit() {
    await super.onUninit();
    this.unbindProduct();
    this.blePairing?.abort();
    this.stopBluetooth();
  }

  /** The Bluetooth pairing in progress, which turning Bluetooth off stops. */
  private blePairing?: AbortController;

  /**
   * The "Bluetooth" setting. Turning it on adds Homey's key to the car in the
   * background, as it waits up to minutes for a key card tap; the result
   * arrives as a notification, and a failure turns the setting off again.
   * Turning it off forgets the car, so turning it on again always checks the
   * key is still on it (a key already there needs no key card).
   */
  async onSettings({
    newSettings,
    changedKeys,
  }: {
    newSettings: Record<string, unknown>;
    changedKeys: string[];
  }): Promise<string | void> {
    if (!changedKeys.includes("ble_enabled")) return;
    this.blePairing?.abort();
    this.blePairing = undefined;
    this.stopBluetooth();
    // Only a car Bluetooth was keeping available; any other reason keeps its own message.
    if (this.streamStaleMessage !== undefined && this.getAvailabilityReason() === undefined) {
      super.markStreamStale(this.streamStaleMessage);
    }
    // With no Products generation, the car was bound to the link that just closed.
    if (!(this.homey.app.isReady?.() ?? true)) this.rebindProduct();
    if (!newSettings.ble_enabled) {
      await this.unsetStoreValue(BLE_DEVICE_STORE_KEY);
      return;
    }

    let keyHex = this.getStoreValue(BLE_KEY_STORE_KEY) as unknown;
    if (typeof keyHex !== "string") {
      keyHex = generateVehicleKey();
      await this.setStoreValue(BLE_KEY_STORE_KEY, keyHex);
    }
    const pairing = new AbortController();
    this.blePairing = pairing;
    this.pairBluetooth(keyHex as string, pairing.signal).catch(this.error);
    return this.homey.__("local_vehicle.tap_key_card");
  }

  private sendChargeLimit(percent: number) {
    return this.bluetooth?.commands.set_charge_limit(percent) ?? this.vehicle.api.setChargeLimit(percent);
  }

  private async pairBluetooth(keyHex: string, signal: AbortSignal): Promise<void> {
    let outcome: string;
    try {
      const result = await pairVehicleKey({
        ble: this.homey.ble as never,
        vin: this.getVin(),
        keyHex,
        signal,
        log: (message) => this.log(message),
      });
      if (signal.aborted || this.destroyed) return;
      if ("failure" in result) {
        outcome = result.failure;
      } else {
        await this.setStoreValue(BLE_DEVICE_STORE_KEY, result.device);
        if (signal.aborted || this.destroyed) return;
        outcome = "paired";
        await this.startBluetooth();
        if (!(this.homey.app.isReady?.() ?? true)) this.rebindProduct();
        // Still waiting on the cloud stream: the new link may reach the car.
        if (this.streamStaleMessage !== undefined && this.getAvailabilityReason() === "stream") {
          this.markStreamStale(this.streamStaleMessage);
        }
      }
    } catch (error) {
      if (signal.aborted || this.destroyed) return;
      this.error("Bluetooth pairing failed", error);
      outcome = "failed";
    }
    if (this.blePairing?.signal === signal) this.blePairing = undefined;
    if (outcome !== "paired") await this.setSettings({ ble_enabled: false });
    await this.homey.notifications.createNotification({
      excerpt: this.homey.__(`local_vehicle.${outcome}`, { name: this.getName() }),
    });
  }

  /**
   * Filters the manifest capability list down to this vehicle's actual
   * hardware (Cybertruck tonneau and Powershare, rear seat heaters, third-row
   * heater, seat coolers) via the same predicate pairing uses. `this.vehicle`
   * isn't bound yet when this runs (called from super.onInit(), before
   * resolveAndBindVehicle()), so metadata is read directly from
   * homey.app.products instead. A gated capability whose support is unknown -
   * product not resolvable yet, a metadata key `null` because the server
   * couldn't read it, or a light bar the car hasn't reported - keeps whatever
   * the device already has rather than being removed (breaking its Flows) or widened
   * back to the manifest default. VIN-gated capabilities (Cybertruck hardware
   * - VIN is always known) still filter normally.
   */
  protected getExpectedCapabilities(): string[] {
    const capabilities = super.getExpectedCapabilities();
    const vin = this.getVin();
    const vehicle = this.homey.app.products?.vehicles?.[vin];
    const current = new Set(this.getCapabilities());
    return capabilities.filter((cap) =>
      isCapabilitySupportUnknown(cap, vin, vehicle)
        ? current.has(cap)
        : isCapabilitySupported(cap, vin, vehicle),
    );
  }

  /** Writes the driver-side temperature request to target_temperature. */
  private updateDriverTemperatureRequest(): void {
    const rightHandDrive =
      this.streamedRightHandDrive ?? !!this.vehicle.metadata.config?.rhd;
    const value = rightHandDrive
      ? this.hvacTemperatureRequest.right
      : this.hvacTemperatureRequest.left;
    if (value === undefined) return;
    this.update("target_temperature", value);
  }

  /**
   * True while the latest DetailedChargeState is Disconnected. The charger
   * power/current fields are never zeroed on the wire after unplugging, so
   * their stale last values (including the cached replay on every bind) must
   * not override the 0 written on disconnect.
   */
  private isUnplugged(): boolean {
    return (
      this.vehicle.sse.cache.data?.DetailedChargeState ===
      "DetailedChargeStateDisconnected"
    );
  }

  /**
   * meter_power is a lifetime meter (Homey's `meter_power` only ever
   * increases), but DCChargingEnergyIn counts one charge session and resets
   * at the next. A reading below the previous one starts a new session, and
   * updateCumulativeMeter() folds each session's final reading into the
   * offset exactly as it folds a finished day for the energy devices, keyed
   * on a fixed-width session number instead of a date. A session whose
   * reset reading never arrives and that first reports above the previous
   * session's final is read as a continuation - an undercount, never a
   * double count. Null (no session value) leaves the meter as it is.
   */
  private handleChargeSessionEnergy(value: number | null | undefined) {
    if (typeof value !== "number") return;
    const stored = this.getStoreValue(CHARGE_SESSION_STORE_KEY) as unknown;
    const session = (this.chargeSession ??= isChargeSessionState(stored)
      ? stored
      : { session: 0, lastEnergy: value });
    if (value < session.lastEnergy) session.session++;
    session.lastEnergy = value;
    this.setStore(CHARGE_SESSION_STORE_KEY, { ...session });
    return this.updateCumulativeMeter(
      "meter_power",
      value,
      String(session.session).padStart(10, "0"),
    );
  }

  /**
   * Fires charging_started/complete/stopped and plugged_in/unplugged off
   * real DetailedChargeState transitions (old != new), mirroring the
   * TeslemetryDevice.update() *_changed pattern for the cases that need
   * value-specific branching a single generic capability comparison can't
   * express.
   */
  private handleDetailedChargeState(
    value: SseData["data"]["DetailedChargeState"],
  ): void {
    if (value === undefined || value === null) return;
    const previous = this.previousDetailedChargeState;
    this.previousDetailedChargeState = value;
    this.update("evcharger_charging", ACTIVE_CHARGE_STATES.has(value));
    this.updateEvChargingState();
    // ACChargingPower is delta-gated (a 0.6 -> 0 kW drop is never sent), so
    // the final draw would otherwise linger after unplugging. Only
    // Disconnected guarantees no draw: a Complete car still pulls power.
    if (value === "DetailedChargeStateDisconnected") {
      this.update("measure_power", 0);
      this.update("measure_current", 0);
      this.updateWithThresholdTriggers(
        "time_to_full_charge",
        null,
        "time_to_full_charge_above",
        "time_to_full_charge_below",
        "minutes",
      );
    }

    if (previous === undefined || previous === value) return;

    if (ACTIVE_CHARGE_STATES.has(value) && !ACTIVE_CHARGE_STATES.has(previous)) {
      this.triggerFlow("charging_started");
    } else if (value === "DetailedChargeStateComplete") {
      this.triggerFlow("charging_complete");
    } else if (value === "DetailedChargeStateStopped") {
      this.triggerFlow("charging_stopped");
    }

    if (value === "DetailedChargeStateDisconnected") {
      this.triggerFlow("unplugged");
    } else if (previous === "DetailedChargeStateDisconnected") {
      this.triggerFlow("plugged_in");
    }
  }

  /**
   * Derives ev_charging_state from the latest DetailedChargeState, with an
   * enabled Powershare session reported as plugged_in_discharging. Writes
   * nothing until a mapped DetailedChargeState arrives. Homey fires the
   * system ev_charging_state_changed card itself.
   */
  private updateEvChargingState(): void {
    const detailed = this.previousDetailedChargeState;
    if (detailed === undefined) return;
    const pluggedState = evChargingStateMap.get(detailed);
    if (pluggedState === undefined) return;
    const state =
      this.powershareStatus === "PowershareStateEnabled" &&
      pluggedState !== "plugged_out"
        ? "plugged_in_discharging"
        : pluggedState;
    this.update("ev_charging_state", state);
  }

  /**
   * Updates measure_battery and fires the threshold-crossing triggers that
   * depend on it. battery_below carries a per-flow-card numeric argument, so
   * it always fires with {previous, current} state and lets its
   * registerRunListener (app.ts) decide whether that specific card's
   * threshold was actually crossed - charge_limit_reached has no argument,
   * so the crossing check happens here instead.
   */
  private handleBatteryLevel(value: number | undefined | null): void {
    if (value === undefined || value === null) return;
    const previous = this.getCapabilityValue("measure_battery") as
      | number
      | null;
    this.update("measure_battery", value);
    if (previous === null || previous === undefined || previous === value) {
      return;
    }

    if (this.isLive()) {
      this.homey.flow
        .getDeviceTriggerCard("battery_below")
        .trigger(this, { battery: value }, { previous, current: value })
        .catch(this.error);
    }

    const chargeLimit = this.getCapabilityValue("charge_limit") as
      | number
      | null;
    if (
      chargeLimit !== null &&
      chargeLimit !== undefined &&
      previous < chargeLimit * 100 &&
      value >= chargeLimit * 100
    ) {
      this.triggerFlow("charge_limit_reached", { battery: value });
    }
  }

  /**
   * Updates measure_speed and fires the vehicle_speed_above/below triggers.
   *
   * measure_speed is stored in m/s (Homey's unit for the capability) but the
   * Flow cards take km/h, which is what a driver actually thinks in - so the
   * tokens and the {previous, current} state this fires are km/h, matching
   * the card's own argument. The vehicle_speed condition in app.ts applies
   * the same conversion when it reads the capability back.
   */
  private handleSpeed(mph: number): void {
    const metersPerSecond = mph * MPH_TO_METERS_PER_SECOND;
    const previousMetersPerSecond = this.getCapabilityValue("measure_speed") as
      | number
      | null;
    this.update("measure_speed", metersPerSecond);
    if (
      previousMetersPerSecond === null ||
      previousMetersPerSecond === undefined ||
      previousMetersPerSecond === metersPerSecond
    ) {
      return;
    }
    if (!this.isLive()) return;
    const speed = metersPerSecond * METERS_PER_SECOND_TO_KMH;
    const state = {
      previous: previousMetersPerSecond * METERS_PER_SECOND_TO_KMH,
      current: speed,
    };
    for (const cardId of ["vehicle_speed_above", "vehicle_speed_below"]) {
      this.homey.flow
        .getDeviceTriggerCard(cardId)
        .trigger(this, { speed }, state)
        .catch(this.error);
    }
  }

  /**
   * Updates one tire's measure_pressure.<position> capability (converting
   * the raw atmospheres reading to bar) and fires the single shared
   * tire_pressure_below trigger for it.
   *
   * All four tires share one trigger card rather than getting a card set
   * each: twelve near-identical cards would bury the Flow picker for a
   * value users almost always want to watch as "any tire", and the `tire`
   * token tells a flow which one actually crossed. Like battery_below, the
   * card carries a per-flow numeric argument, so it fires on every real
   * change with {previous, current} state and lets its registerRunListener
   * in app.ts decide whether that specific card's threshold was crossed.
   */
  private handleTirePressure(
    position: string,
    tire: string,
    value: number | undefined | null,
  ): void {
    if (value === undefined || value === null) return;
    const capability = `measure_pressure.${position}`;
    const bar = value * ATM_TO_BAR;
    const previous = this.getCapabilityValue(capability) as number | null;
    this.update(capability, bar);
    if (previous === null || previous === undefined || previous === bar) {
      return;
    }
    if (!this.isLive()) return;
    this.homey.flow
      .getDeviceTriggerCard("tire_pressure_below")
      .trigger(this, { bar, tire }, { previous, current: bar })
      .catch(this.error);
  }

  /**
   * Updates alarm_presence directly from the vehicle's own LocatedAtHome
   * signal - the Tesla-computed "is the vehicle at the active driver
   * profile's saved home location" boolean, the same field the Teslemetry
   * Home Assistant integration surfaces. No coordinates are read or
   * computed here.
   *
   * If the account hasn't granted the vehicle_location scope,
   * LocatedAtHome never arrives (cached or live) and this never runs, so
   * alarm_presence just stays at its unset/null value - an honest
   * "unknown", not a thrown error or a device marked unavailable.
   *
   * The previous value is tracked in `previousLocatedAtHome` rather than
   * read back via getCapabilityValue(), since update() writes it
   * asynchronously - a second signal arriving before the first write
   * settles would otherwise see the same stale value and could double- or
   * mis-fire the arrived/left-home triggers.
   */
  private handleLocatedAtHome(value: boolean | null | undefined): void {
    if (value === undefined || value === null) return;
    const previous = this.previousLocatedAtHome;
    this.previousLocatedAtHome = value;
    this.update("alarm_presence", value);

    if (previous === undefined || previous === value) return;
    this.triggerFlow(value ? "vehicle_arrived_home" : "vehicle_left_home");
  }

  /**
   * Updates alarm_generic.at_work from the vehicle's own LocatedAtWork
   * signal, mirroring handleLocatedAtHome. Its arrived/left-work triggers
   * (`alarm_generic.at_work_true`/`_false`) are auto-fired by Homey's
   * platform straight off this update() call, so no explicit triggerFlow()
   * call is needed here.
   */
  private handleLocatedAtWork(value: boolean | null | undefined): void {
    if (value === undefined || value === null) return;
    this.update("alarm_generic.at_work", value);
  }

  /**
   * measure_distance.home: straight-line distance between the vehicle's
   * last-reported Location and the Homey hub's own geolocation
   * (`homey:manager:geolocation`). Written as null - never 0 or a stale
   * figure - whenever either side is unknown, since a confidently wrong
   * zero would fire a gate automation.
   */
  private updateDistanceFromHome(
    vehicleLatitude: number | undefined | null,
    vehicleLongitude: number | undefined | null,
  ): void {
    const homeyLocation = this.getHomeyLocation();
    if (
      typeof vehicleLatitude !== "number" ||
      typeof vehicleLongitude !== "number" ||
      !Number.isFinite(vehicleLatitude) ||
      !Number.isFinite(vehicleLongitude) ||
      !homeyLocation
    ) {
      this.update("measure_distance.home", null);
      return;
    }
    this.update(
      "measure_distance.home",
      haversineDistanceKm(
        { latitude: vehicleLatitude, longitude: vehicleLongitude },
        homeyLocation,
      ),
    );
  }

  private getHomeyLocation(): { latitude: number; longitude: number } | null {
    try {
      const latitude = this.homey.geolocation.getLatitude();
      const longitude = this.homey.geolocation.getLongitude();
      if (
        typeof latitude !== "number" ||
        typeof longitude !== "number" ||
        !Number.isFinite(latitude) ||
        !Number.isFinite(longitude)
      ) {
        return null;
      }
      return { latitude, longitude };
    } catch (error) {
      this.error(error);
      return null;
    }
  }

  private triggerFlow(
    cardId: string,
    tokens: Record<string, unknown> = {},
  ): void {
    if (!this.isLive()) return;
    this.homey.flow
      .getDeviceTriggerCard(cardId)
      .trigger(this, tokens)
      .catch(this.error);
  }

  /** Whether the vehicle currently has a charge cable connected. */
  public isPluggedIn(): boolean {
    return (
      this.previousDetailedChargeState !== undefined &&
      this.previousDetailedChargeState !== "DetailedChargeStateDisconnected"
    );
  }

  private currentThermostatMode(): string {
    const { HvacPower, DefrostMode, ClimateKeeperMode } =
      this.vehicle.sse.cache?.data ?? {};
    if (defrostModeMap.get(DefrostMode)) return "defrost";
    if (ClimateKeeperMode === "ClimateKeeperModeStateOn") return "keep_mode";
    if (ClimateKeeperMode === "ClimateKeeperModeStateDog") return "dog_mode";
    if (ClimateKeeperMode === "ClimateKeeperModeStateParty") return "camp_mode";
    // Scheduled or app-started preconditioning is the climate running
    // (vehicle_data's is_climate_on is true). OverheatProtect stays "off":
    // cabin overheat protection owns it via cop_mode.
    const running =
      HvacPower === "HvacPowerStateOn" || HvacPower === "HvacPowerStatePrecondition";
    return running ? "auto" : "off";
  }

  /**
   * Shared by the thermostat_mode capability listener and the
   * set_climate_mode flow action - both drive the same underlying
   * climate/defrost/keeper commands off the same target value.
   */
  private async setThermostatMode(value: string): Promise<void> {
    const climateState =
      this.vehicle.sse.cache.data?.HvacPower === "HvacPowerStateOn";
    if (value === "off") {
      await this.vehicleAction((this.bluetooth?.commands.auto_conditioning_stop() ?? this.vehicle.api.stopAutoConditioning()));
      return;
    }
    if (value === "auto" && !climateState) {
      await this.vehicleAction((this.bluetooth?.commands.auto_conditioning_start() ?? this.vehicle.api.startAutoConditioning()));
      return;
    } // else climates on, so we need to check which other state to turn off

    // Handle Defrost
    const defrostValue = defrostModeMap.get(
      this.vehicle.sse.cache.data?.DefrostMode,
    );
    if (value === "defrost") {
      if (!defrostValue) {
        await this.vehicleAction(
          this.vehicle.api.setPreconditioningMax(true, true),
        );
      }
      return;
    }
    if (defrostValue) {
      // Awaited so a failure here rejects setThermostatMode() instead of
      // becoming an unhandled rejection, and the keeper-mode command below
      // can't race a defrost-exit that hasn't actually landed yet.
      await this.vehicleAction(
        this.vehicle.api.setPreconditioningMax(false, false),
      );
    }

    // Handle Keeper
    const climateKeep = this.vehicle.sse.cache.data?.ClimateKeeperMode;
    switch (value) {
      case "keep_mode":
        if (climateKeep !== "ClimateKeeperModeStateOn") {
          await this.vehicleAction(this.vehicle.api.setClimateKeeperMode(1));
        }
        return;
      case "dog_mode":
        if (climateKeep !== "ClimateKeeperModeStateDog") {
          await this.vehicleAction(this.vehicle.api.setClimateKeeperMode(2));
        }
        return;
      case "camp_mode":
        if (climateKeep !== "ClimateKeeperModeStateParty") {
          await this.vehicleAction(this.vehicle.api.setClimateKeeperMode(3));
        }
        return;
      default:
        // Only turn the keeper off when it is known to be running - an
        // unknown mode (not yet streamed, null or Unknown) would otherwise
        // spend a command on a keeper that is most likely already off.
        if (
          climateKeep === "ClimateKeeperModeStateOn" ||
          climateKeep === "ClimateKeeperModeStateDog" ||
          climateKeep === "ClimateKeeperModeStateParty"
        ) {
          await this.vehicleAction(this.vehicle.api.setClimateKeeperMode(0));
        }
    }
  }

  /**
   * Shared by the cop_mode capability listener and the set_cop_mode flow
   * action - both drive the same underlying setCabinOverheatProtection()
   * command off the same target value.
   */
  private async setCopMode(value: string): Promise<void> {
    switch (value) {
      case "off":
        return this.vehicleAction(
          this.vehicle.api.setCabinOverheatProtection({
            on: false,
            fan_only: false,
          }),
        );
      case "on":
        return this.vehicleAction(
          this.vehicle.api.setCabinOverheatProtection({
            on: true,
            fan_only: false,
          }),
        );
      case "fan_only":
        return this.vehicleAction(
          this.vehicle.api.setCabinOverheatProtection({
            on: true,
            fan_only: true,
          }),
        );
      default:
        throw new Error("Invalid cabin overheat protection mode");
    }
  }

  /**
   * Shared by the cop_temperature_limit capability listener and the
   * set_cop_temperature_limit flow action. The capability itself is gated
   * out of ensureCapabilities() for vehicles without
   * config.cop_user_set_temp_supported (see capabilityGating.ts), so this
   * check is defense-in-depth against a stale flow argument.
   */
  private async setCopTemperatureLimit(value: string): Promise<void> {
    if (!this.vehicle.metadata.config?.cop_user_set_temp_supported) {
      throw new Error(
        "Cabin overheat protection temperature limit is not supported",
      );
    }

    switch (value) {
      case "low":
        return this.vehicleAction(this.vehicle.api.setCopTemp(0));
      case "medium":
        return this.vehicleAction(this.vehicle.api.setCopTemp(1));
      case "high":
        return this.vehicleAction(this.vehicle.api.setCopTemp(2));
      default:
        throw new Error("Invalid cabin overheat protection temperature limit");
    }
  }

  /**
   * Derives software_update_status/software_update_progress from the raw
   * stream fields, mirroring the Teslemetry HA integration's streaming
   * update entity (TeslemetryStreamingUpdateEntity._async_update_progress):
   * an active download/install percentage wins, then a non-null scheduled
   * start time, then a latest version that differs from the installed one,
   * else idle. Always reads the merged cache rather than the single field
   * that just changed - the SDK updates its per-vehicle cache synchronously
   * before this signal callback runs, so every other field is already
   * current.
   */
  private recomputeSoftwareUpdateStatus(): void {
    const { data } = this.vehicle.sse.cache;
    const download = data?.SoftwareUpdateDownloadPercentComplete;
    const install = data?.SoftwareUpdateInstallationPercentComplete;
    const scheduledStartTime = data?.SoftwareUpdateScheduledStartTime;
    const installedVersion = data?.Version?.split(" ")[0];
    const latestVersion =
      data?.SoftwareUpdateVersion && data.SoftwareUpdateVersion !== " "
        ? data.SoftwareUpdateVersion
        : installedVersion;

    if (install !== undefined && install !== null && install > 10 && install < 100) {
      this.update("software_update_status", "installing");
      this.update("software_update_progress", install / 100);
      return;
    }
    if (download !== undefined && download !== null && download > 0 && download < 100) {
      this.update("software_update_status", "downloading");
      this.update("software_update_progress", download / 100);
      return;
    }
    if (scheduledStartTime !== undefined && scheduledStartTime !== null) {
      this.update("software_update_status", "scheduled");
      this.update("software_update_progress", null);
      return;
    }
    if (latestVersion && installedVersion && latestVersion !== installedVersion) {
      this.update("software_update_status", "available");
      this.update("software_update_progress", null);
      return;
    }
    this.update("software_update_status", "idle");
    this.update("software_update_progress", null);
  }

  // Public action methods for Flow cards
  public async flowFlashLights(): Promise<void> {
    await this.vehicleAction((this.bluetooth?.commands.flash_lights() ?? this.vehicle.api.flashLights()));
  }

  public async flowHonkHorn(): Promise<void> {
    await this.vehicleAction((this.bluetooth?.commands.honk_horn() ?? this.vehicle.api.honkHorn()));
  }

  public async flowStartManualPreconditioning(): Promise<void> {
    const bluetooth = this.bluetoothInRange();
    await this.vehicleAction(
      (bluetooth?.manual_preconditioning_start() ?? this.vehicle.api.startManualPreconditioning())
        .then((result) => this.explainManualPreconditioningRefusal(result)),
    );
  }

  public async flowStopManualPreconditioning(): Promise<void> {
    const bluetooth = this.bluetoothInRange();
    await this.vehicleAction(
      (bluetooth?.manual_preconditioning_stop() ?? this.vehicle.api.stopManualPreconditioning())
        .then((result) => this.explainManualPreconditioningRefusal(result)),
    );
  }

  /**
   * The Bluetooth link's commands while the car may be in range. The link's
   * cloud fallback has no manual preconditioning command, so a car away from
   * Homey takes it from the Teslemetry API instead.
   */
  private bluetoothInRange(): VehicleLink["commands"] | undefined {
    return this.bluetooth && this.mayBeInBluetoothRange() ? this.bluetooth.commands : undefined;
  }

  /** Turns the car's manual preconditioning refusal into a translated Flow error. */
  private explainManualPreconditioningRefusal<
    T extends { response: { result: boolean; reason?: string } },
  >(result: T): T {
    const { reason } = result.response;
    if (result.response.result !== false || !reason) return result;
    const key = MANUAL_PRECONDITIONING_REFUSALS[reason];
    if (key) throw new Error(this.homey.__(key));
    return result;
  }

  public async flowStartKeylessDriving(): Promise<void> {
    await this.vehicleAction(this.vehicle.api.remoteStart());
  }

  public async flowTriggerHomelink(): Promise<void> {
    await this.triggerHomelink();
  }

  /**
   * HomeLink opens the garage at home, so - like HA, which sends the
   * configured home location - send Homey's own location, falling back to
   * the vehicle's. Signed-command vehicles ignore the coordinates, but a
   * legacy vehicle uses them to find the HomeLink device, so never send a
   * made-up {0,0}.
   */
  private async triggerHomelink(): Promise<void> {
    const location =
      this.getHomeyLocation() ?? this.vehicle.sse.cache?.data?.Location;
    if (!location) {
      throw new Error(
        "Cannot trigger HomeLink: neither Homey's nor the vehicle's location is known",
      );
    }
    await this.vehicleAction(
      this.vehicle.api.triggerHomelink(location.latitude, location.longitude),
    );
  }

  // wakeUp()'s response shape is the vehicle's own state payload, not a
  // { result, reason } envelope - route it through action() directly.
  public async flowWakeUp(): Promise<void> {
    await this.action((this.bluetooth?.commands.wake_up() ?? this.vehicle.api.wakeUp()));
  }

  public async flowSetSteeringWheelHeater(level: string): Promise<void> {
    switch (level) {
      case "0":
        await this.vehicleAction(
          this.vehicle.api.setSteeringWheelHeater(false),
        );
        break;
      case "1":
        await this.vehicleAction(
          this.vehicle.api.setSteeringWheelHeatLevel(1),
        );
        break;
      case "3":
        await this.vehicleAction(
          this.vehicle.api.setSteeringWheelHeatLevel(3),
        );
        break;
      default:
        throw new Error("Invalid level");
    }
  }

  public async flowStartCharging(): Promise<void> {
    await this.vehicleAction((this.bluetooth?.commands.charge_start() ?? this.vehicle.api.startCharging()));
  }

  public async flowStopCharging(): Promise<void> {
    await this.vehicleAction((this.bluetooth?.commands.charge_stop() ?? this.vehicle.api.stopCharging()));
  }

  public async flowSetChargeLimit(percentage: number): Promise<void> {
    await this.vehicleAction(
      this.sendChargeLimit(Math.round(percentage)),
    );
  }

  public async flowEnableChargeOnSolar(lowerLimit: number): Promise<void> {
    await this.sendChargeOnSolar(true, Math.round(lowerLimit));
  }

  public async flowDisableChargeOnSolar(): Promise<void> {
    const stored = this.getStoreValue(CHARGE_ON_SOLAR_LOWER_LIMIT_STORE_KEY) as unknown;
    await this.sendChargeOnSolar(
      false,
      typeof stored === "number" ? stored : CHARGE_ON_SOLAR_LOWER_LIMIT_DEFAULT,
    );
  }

  /**
   * The car takes all three settings in every command, and reads a missing
   * one as 0, so the upper limit is always the car's own charge limit and the
   * lower limit never exceeds it.
   */
  private async sendChargeOnSolar(enabled: boolean, lowerLimit: number): Promise<void> {
    const chargeLimit = this.getCapabilityValue("charge_limit") as number | null;
    if (typeof chargeLimit !== "number") {
      throw new Error(this.homey.__("error.charge_limit_unknown"));
    }
    const upper = Math.round(chargeLimit * 100);
    const lower = Math.min(lowerLimit, upper);
    await this.vehicleAction(this.vehicle.api.chargeOnSolar(enabled, lower, upper));
    await this.setStoreValue(CHARGE_ON_SOLAR_LOWER_LIMIT_STORE_KEY, lower);
  }

  public async flowSetChargingAmps(amps: number): Promise<void> {
    await this.vehicleAction((this.bluetooth?.commands.set_charging_amps(amps) ?? this.vehicle.api.setChargingAmps(amps)));
  }

  public async flowEnableScheduledCharging(time: string): Promise<void> {
    await this.vehicleAction(
      this.vehicle.api.setScheduledCharging(true, timeArgToMinutesOfDay(time)),
    );
  }

  public async flowDisableScheduledCharging(): Promise<void> {
    await this.vehicleAction(this.vehicle.api.setScheduledCharging(false, 0));
  }

  public async flowEnableScheduledDeparture(args: {
    departureTime: string;
    preconditioningEnabled: boolean;
    preconditioningWeekdaysOnly: boolean;
    offPeakChargingEnabled: boolean;
    offPeakChargingWeekdaysOnly: boolean;
    endOffPeakTime: string;
  }): Promise<void> {
    await this.vehicleAction(
      this.vehicle.api.setScheduledDeparture({
        enable: true,
        departure_time: timeArgToMinutesOfDay(args.departureTime),
        preconditioning_enabled: args.preconditioningEnabled,
        preconditioning_weekdays_only: args.preconditioningWeekdaysOnly,
        off_peak_charging_enabled: args.offPeakChargingEnabled,
        off_peak_charging_weekdays_only: args.offPeakChargingWeekdaysOnly,
        end_off_peak_time: timeArgToMinutesOfDay(args.endOffPeakTime),
      }),
    );
  }

  public async flowDisableScheduledDeparture(): Promise<void> {
    await this.vehicleAction(
      this.vehicle.api.setScheduledDeparture({
        enable: false,
        departure_time: 0,
      }),
    );
  }

  public async flowAddChargeSchedule(args: {
    name: string; daysOfWeek: string; enabled: boolean; startEnabled: boolean;
    startTime: string; endEnabled: boolean; endTime: string; lat: number;
    lon: number; oneTime: boolean;
  }): Promise<void> {
    await this.vehicleAction(this.vehicle.api.addChargeSchedule({
      name: args.name,
      days_of_week: daysArgToDaysOfWeek(args.daysOfWeek),
      enabled: args.enabled,
      start_enabled: args.startEnabled,
      ...(args.startEnabled ? { start_time: timeArgToMinutesOfDay(args.startTime) } : {}),
      end_enabled: args.endEnabled,
      ...(args.endEnabled ? { end_time: timeArgToMinutesOfDay(args.endTime) } : {}),
      lat: args.lat,
      lon: args.lon,
      one_time: args.oneTime,
    }));
  }

  public async flowRemoveChargeSchedule(id: number): Promise<void> {
    await this.vehicleAction(this.vehicle.api.removeChargeSchedule(id));
  }

  public async flowAddPreconditionSchedule(args: {
    name: string; daysOfWeek: string; enabled: boolean; preconditionTime: string;
    lat: number; lon: number; oneTime: boolean;
  }): Promise<void> {
    await this.vehicleAction(this.vehicle.api.addPreconditionSchedule({
      name: args.name,
      days_of_week: daysArgToDaysOfWeek(args.daysOfWeek),
      enabled: args.enabled,
      precondition_time: timeArgToMinutesOfDay(args.preconditionTime),
      lat: args.lat,
      lon: args.lon,
      one_time: args.oneTime,
    }));
  }

  public async flowRemovePreconditionSchedule(id: number): Promise<void> {
    await this.vehicleAction(this.vehicle.api.removePreconditionSchedule(id));
  }

  // PIN arguments are handed straight to the Teslemetry SDK call and never
  // otherwise touched - never pass `pin` to this.log/this.error or any other
  // string built from these methods.
  public async flowEnableValetMode(pin: string): Promise<void> {
    await this.vehicleAction(this.vehicle.api.setValetMode(true, pin));
  }

  public async flowDisableValetMode(pin: string): Promise<void> {
    await this.vehicleAction(this.vehicle.api.setValetMode(false, pin));
  }

  public async flowActivateSpeedLimit(pin: string): Promise<void> {
    await this.vehicleAction(this.vehicle.api.speedLimitActivate(pin));
  }

  public async flowDeactivateSpeedLimit(pin: string): Promise<void> {
    await this.vehicleAction(this.vehicle.api.speedLimitDeactivate(pin));
  }

  public async flowNavigateToAddress(address: string): Promise<void> {
    await this.vehicleAction(
      this.vehicle.api.navigationRequest({ value: address }),
    );
  }

  public async flowNavigateToCoordinates(lat: number, lon: number): Promise<void> {
    await this.vehicleAction(
      this.vehicle.api.navigationGpsRequest({ lat, lon, order: NAVIGATION_ORDER_REPLACE }),
    );
  }

  public async flowSetSpeedLimit(kmh: number): Promise<void> {
    await this.vehicleAction(
      this.vehicle.api.speedLimitSetLimit(Math.round(kmh / MILES_TO_KILOMETERS)),
    );
  }

  public async flowStartLightShow(show: number, danceMoves: boolean): Promise<void> {
    await this.vehicleAction(
      this.vehicle.api.startLightShow(show, undefined, undefined, danceMoves),
    );
  }

  public async flowStopLightShow(): Promise<void> {
    await this.vehicleAction(this.vehicle.api.stopLightShow());
  }

  public async flowSaveDashcamClip(): Promise<void> {
    await this.vehicleAction(this.vehicle.api.dashcamSave());
  }

  public async flowPlayVideo(url: string): Promise<void> {
    await this.vehicleAction(this.vehicle.api.playVideo(url.trim()));
  }

  public async flowPlayBoomboxSound(sound: number): Promise<void> {
    await this.vehicleAction(this.vehicle.api.remoteBoombox(sound));
  }

  public async flowPlayFavorite(direction: "next" | "previous"): Promise<void> {
    await this.vehicleAction(
      direction === "next"
        ? this.vehicle.api.mediaNextFavorite()
        : this.vehicle.api.mediaPreviousFavorite(),
    );
  }

  /**
   * Sends one of the SDK's VEHICLE_COMMANDS that its vehicle client has no
   * method for, through the same authenticated client.
   */
  public async flowCustomCommand(
    command: string,
    body: Record<string, unknown>,
  ): Promise<void> {
    await this.vehicleAction(this.postCommand(command, body));
  }

  private async postCommand(
    command: string,
    body: Record<string, unknown>,
  ): Promise<{ response: { result: boolean; reason?: string } }> {
    const { teslemetry } = this.homey.app;
    if (!teslemetry) throw new Error(this.homey.__("error.teslemetry_connecting"));
    const { data } = await teslemetry.client.post({
      security: [{ scheme: "bearer", type: "http" }],
      url: VEHICLE_COMMANDS[command].path,
      path: { vin: this.getVin() },
      headers: { "Content-Type": "application/json" },
      body,
    });
    return data as { response: { result: boolean; reason?: string } };
  }

  public async flowSetCabinTemperature(temperature: number): Promise<void> {
    await this.vehicleAction(
      this.vehicle.api.setTemps(temperature, temperature),
    );
  }

  public async flowSetClimateMode(mode: string): Promise<void> {
    await this.setThermostatMode(mode);
  }

  public async flowSetCopMode(mode: string): Promise<void> {
    await this.setCopMode(mode);
  }

  public async flowSetCopTemperatureLimit(limit: string): Promise<void> {
    await this.setCopTemperatureLimit(limit);
  }

  public async flowSetBioweaponDefenseMode(state: string): Promise<void> {
    switch (state) {
      case "on":
        await this.vehicleAction(
          this.vehicle.api.setBioweaponDefenseMode(true, true),
        );
        return;
      case "off":
        await this.vehicleAction(
          this.vehicle.api.setBioweaponDefenseMode(false, true),
        );
        return;
      default:
        throw new Error("Invalid bioweapon defense mode state");
    }
  }

  public async flowSetSeatHeater(
    seat: "front_left" | "front_right" | "rear_left" | "rear_right" | "rear_center",
    level: string,
  ): Promise<void> {
    await this.vehicleAction(this.vehicle.api.setSeatHeater(seat, Number(level)));
  }

  public async flowSetSeatCooler(
    seat: "front_left" | "front_right",
    level: string,
  ): Promise<void> {
    await this.vehicleAction(this.vehicle.api.setSeatCooler(seat, Number(level)));
  }

  /**
   * Gated on the current software_update_status, not just Tesla's own
   * command rejection - mirrors the Teslemetry HA integration's update
   * entity, which only offers install while status is "available" or
   * "scheduled". An offset of 0 means "install now" (HA's async_install
   * does the same).
   */
  public async flowInstallSoftwareUpdate(): Promise<void> {
    const status = this.getCapabilityValue("software_update_status");
    if (status !== "available" && status !== "scheduled") {
      throw new Error(
        "No software update is available or scheduled to install",
      );
    }
    return this.vehicleAction(this.vehicle.api.scheduleSoftwareUpdate(0));
  }

  /**
   * Gated on the current software_update_status: Tesla only accepts a
   * cancel while a download is in progress or an install is scheduled but
   * not yet running, mirroring flowInstallSoftwareUpdate's gate above.
   */
  public async flowCancelSoftwareUpdate(): Promise<void> {
    const status = this.getCapabilityValue("software_update_status");
    if (status !== "downloading" && status !== "scheduled") {
      throw new Error(
        "No software update is downloading or scheduled to cancel",
      );
    }
    return this.vehicleAction(this.vehicle.api.cancelSoftwareUpdate());
  }
}
