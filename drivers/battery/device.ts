import type { EventEmitter } from "node:events";
import {
  EnergyDetails,
  getTariffPeriods,
  SseEnergyTotals,
  SseLiveStatus,
  type TariffContentV2,
} from "@teslemetry/api";
import TeslemetryDevice from "../../lib/TeslemetryDevice.js";
import { isEnergySiteEligible } from "../../lib/TeslemetryDriver.js";
import {
  CALIBRATION_CAPABILITY,
  DISPATCH_CAPABILITY,
  hasKnownComponents,
  isComponentGatedCapability,
  isPowerwallCapabilitySupported,
} from "./driver.js";
import msUntilNextLocalMidnight from "../../lib/localMidnight.js";
import {
  dispatchRefusal,
  enrolLocalGateway,
  generateGatewayKey,
  isLocalGateway,
} from "../../lib/LocalPowerwall.js";
import type { CalibrationState } from "../../lib/powerwallCalibration.js";

/** The RSA key this device registered with its gateway, kept even while local is off. */
const LOCAL_KEY_STORE_KEY = "local_gateway_key";
/** The last gateway enrolment verified, which the local link starts from. */
const LOCAL_GATEWAY_STORE_KEY = "local_gateway";

const TODAY_TOTAL_CAPABILITIES = [
  "battery_charged_today",
  "battery_discharged_today",
] as const;

/** The fields this device reads off the merged site_info/tariff_content_v2
 *  document (`TeslemetryEnergySiteStream.siteInfoDocument`), which is
 *  otherwise an untyped `Record<string, unknown>`. */
interface SiteInfoDocument {
  backup_reserve_percent?: number;
  off_grid_vehicle_charging_reserve_percent?: number;
  default_real_mode?: string;
  components?: {
    battery?: boolean;
    solar?: boolean;
    storm_mode_capable?: boolean;
    customer_preferred_export_rule?: string;
    non_export_configured?: boolean;
    disallow_charge_from_grid_with_solar_installed?: boolean;
    off_grid_vehicle_charging_reserve_supported?: boolean;
  };
  user_settings?: { storm_mode_enabled?: boolean | null };
  installation_time_zone?: string;
  tariff_content_v2?: Record<string, unknown> | null;
}

/** The fields this device reads off the opaque `live_status` SSE payload. */
interface LiveStatusResponse {
  percentage_charged?: number;
  battery_power?: number;
  storm_mode_active?: boolean;
}

export default class PowerwallDevice extends TeslemetryDevice {
  site!: EnergyDetails;
  pollingCleanup!: Array<() => void>;
  private tariff: Record<string, unknown> | undefined;
  private tariffTimeZone: string | undefined;
  private tariffTimer: NodeJS.Timeout | undefined;
  private todayTotalsTimeZone: string | undefined;
  private midnightTimer: NodeJS.Timeout | undefined;

  /** Overridden by tests to control the clock without waiting real time. */
  protected now(): Date {
    return new Date();
  }

  /**
   * The new day's first `energy_totals` only arrives with the api's next
   * 5-minute poll, and a "today" gauge ignores the prior day's final
   * published after midnight (see energyTotalsDay), so without this timer
   * it would keep showing yesterday's value past the boundary. This timer
   * forces the reset at the actual local midnight boundary, using the
   * site's own installation timezone - see
   * SolarDevice.scheduleMidnightReset, the same fix applied there for
   * solar_generation_today.
   */
  private scheduleMidnightReset(timeZone: string): void {
    if (this.midnightTimer !== undefined) {
      this.homey.clearTimeout(this.midnightTimer);
    }
    const delay = msUntilNextLocalMidnight(this.now(), timeZone);
    const midnightTimer = this.homey.setTimeout(async () => {
      try {
        this.closeEnergyTotalsDay();
        for (const capability of TODAY_TOTAL_CAPABILITIES) {
          await this.update(capability, 0);
        }
        if (this.midnightTimer === midnightTimer && this.isLive()) {
          this.scheduleMidnightReset(timeZone);
        }
      } catch (e) {
        this.error("Failed to reset Powerwall midnight totals", e);
      }
    }, delay);
    this.midnightTimer = midnightTimer;
  }

  /** Whether this device started its site's local Powerwall link. */
  private localLink = false;

  /**
   * Whether the owner has the local connection on. Homey commits the setting
   * only after onSettings() returns, so a change is kept here meanwhile.
   */
  private localWanted?: boolean;

  /** The last known calibration state, kept through unknown readings. */
  private lastCalibration?: CalibrationState;

  async onInit() {
    await super.onInit();
    await this.startLocalLink();
    this.rebindProduct();
  }

  /** Resumes a verified enrolment. A failure leaves the site on the cloud. */
  private async startLocalLink(): Promise<void> {
    const gateway = this.getStoreValue(LOCAL_GATEWAY_STORE_KEY) as unknown;
    const keyPem = this.getStoreValue(LOCAL_KEY_STORE_KEY) as unknown;
    if (!isLocalGateway(gateway) || typeof keyPem !== "string") return;
    if (!this.getSetting("local_enabled")) return;
    try {
      await this.homey.app.enableLocalPowerwall(this.getSiteId(), gateway, keyPem);
      this.localLink = true;
    } catch (error) {
      this.error("Failed to start the local Powerwall link", error);
    }
  }

  /**
   * The "Local connection" settings. Turning it on runs one enrolment pass
   * (lib/LocalPowerwall.ts): a key the gateway has not approved yet rejects
   * the save with what to do, so the owner saves again afterwards. The very
   * first pass outlasts a save, since Homey takes a while to generate the
   * key, so it runs on in the background and ends with a notification.
   */
  async onSettings({
    newSettings,
    changedKeys,
  }: {
    newSettings: Record<string, unknown>;
    changedKeys: string[];
  }): Promise<string | void> {
    if (!changedKeys.some((key) => key.startsWith("local_"))) return;
    const siteId = this.getSiteId();
    if (!newSettings.local_enabled) {
      this.localWanted = false;
      if (this.localLink) this.homey.app.disableLocalPowerwall(siteId);
      this.localLink = false;
      this.lastCalibration = undefined;
      this.reconcileCapabilities();
      return;
    }
    // Homey Cloud is not on the home network, so it could never reach the gateway.
    if (this.homey.platform === "cloud") throw new Error(this.homey.__("local_powerwall.needs_homey_pro"));

    const password = String(newSettings.local_password ?? "").trim();
    if (!password) throw new Error(this.homey.__("local_powerwall.password_required"));
    const host = String(newSettings.local_host ?? "").trim();
    const keyPem = this.getStoreValue(LOCAL_KEY_STORE_KEY) as unknown;
    // Also while one is still registering, so a key is never registered twice.
    if (this.keyRegistration || typeof keyPem !== "string") {
      this.keyRegistration ??= this.registerNewKey(siteId, host, password)
        .catch(this.error)
        .finally(() => {
          this.keyRegistration = undefined;
        });
      throw new Error(this.homey.__("local_powerwall.preparing"));
    }
    const result = await enrolLocalGateway({ app: this.homey.app, siteId, host, password, keyPem });
    if ("failure" in result) {
      throw new Error(this.homey.__(`local_powerwall.${result.failure}`));
    }

    const gateway = { host: result.host, password };
    await this.setStoreValue(LOCAL_GATEWAY_STORE_KEY, gateway);
    await this.homey.app.enableLocalPowerwall(siteId, gateway, keyPem);
    this.localWanted = true;
    this.localLink = true;
    return this.homey.__("local_powerwall.connected", { host: result.host });
  }

  /** The first enrolment's key generation and registration, while it runs. */
  private keyRegistration?: Promise<void>;

  private async registerNewKey(siteId: string, host: string, password: string): Promise<void> {
    let outcome: string;
    try {
      const keyPem = await generateGatewayKey();
      if (this.destroyed) return;
      await this.setStoreValue(LOCAL_KEY_STORE_KEY, keyPem);
      const result = await enrolLocalGateway({ app: this.homey.app, siteId, host, password, keyPem });
      // A key generated just now cannot be approved yet, so "approve" is the success here.
      outcome = "failure" in result && result.failure !== "approve" ? result.failure : "key_ready";
    } catch (error) {
      this.error("Failed to register Homey's key with the gateway", error);
      outcome = "registration_failed";
    }
    if (this.destroyed) return;
    await this.homey.notifications.createNotification({
      excerpt: `${this.getName()}: ${this.homey.__(`local_powerwall.${outcome}`)}`,
    });
  }

  /** See TeslemetryDevice.rebindProduct(). */
  public rebindProduct(): void {
    this.unbindProduct();
    this.resolveAndBindSite();
    // A rebind follows a new Products generation or a local link starting or stopping.
    this.reconcileCapabilities();
  }

  /** See TeslemetryDevice.unbindProduct(). */
  public unbindProduct(): void {
    const pollingCleanup = this.pollingCleanup ?? [];
    this.pollingCleanup = [];
    pollingCleanup.forEach((stop) => stop());
    this.site = undefined!;
    // pollingCleanup just cleared the tariff and midnight timers; reset the
    // retained tariff/timezones so the next bind's site_info replay
    // recomputes and reschedules them rather than skipping an unchanged
    // timezone as "already scheduled". The rates themselves are left for
    // that replay to overwrite - clearing them here would put a null gap in
    // their Insights on every rebind. recomputeTariffRates() still clears
    // them when a site_info genuinely carries no tariff.
    this.tariff = undefined;
    this.tariffTimeZone = undefined;
    this.todayTotalsTimeZone = undefined;
  }

  private resolveAndBindSite(): void {
    const siteId = this.getSiteId();
    const site = this.homey.app.products?.energySites?.[siteId] ?? this.localOnlySite(siteId);
    if (!site) {
      if (!(this.homey.app.isReady?.() ?? true)) {
        this.markAppNotReady();
        return;
      }
      this.error(
        `Failed to initialize Powerwall device: energy site not found for id ${siteId}`,
      );
      this.markUnavailable("binding", this.homey.__("error.energy_site_not_found"));
      return;
    }
    // Present but ineligible (access revoked): revalidated with the exact
    // predicate pairing uses, so an already-paired site that loses access
    // doesn't stay bound with a frozen last-known state.
    if (!isEnergySiteEligible(site.metadata)) {
      this.error(
        `Failed to initialize Powerwall device: energy site ${siteId} is not eligible (access revoked)`,
      );
      this.markUnavailable(
        "eligibility",
        this.homey.__("error.energy_site_access_required"),
      );
      return;
    }
    this.bindSite(site);
  }

  /**
   * Applies pairing's component gating (PowerwallDriver.onPairListDevices)
   * to already-paired devices too: once this site's components are known, a
   * gated capability is present exactly when they say it is supported, so a
   * control the hardware can never honour is removed (breaking Flows built
   * on it, by design). While they are unknown the device keeps whatever
   * gated capabilities it has and gains none.
   */
  protected getExpectedCapabilities(): string[] {
    const current = new Set(this.getCapabilities());
    const components = this.siteComponents();
    const dispatch = this.gatewayCommandsReachable();
    return super.getExpectedCapabilities().filter((capability) => {
      if (capability === DISPATCH_CAPABILITY) return dispatch ?? current.has(capability);
      if (capability === CALIBRATION_CAPABILITY) return this.usesLocalConnection();
      return (
        !isComponentGatedCapability(capability) ||
        (hasKnownComponents(components)
          ? isPowerwallCapabilitySupported(capability, components)
          : current.has(capability))
      );
    });
  }

  /**
   * The saved enrolment counts as well as the running link, which has not
   * started when onInit() reconciles: removing the capability on every restart
   * would break the Flows built on it.
   */
  private usesLocalConnection(): boolean {
    if (this.localCommands()) return true;
    return (
      (this.localWanted ?? !!this.getSetting("local_enabled")) &&
      isLocalGateway(this.getStoreValue(LOCAL_GATEWAY_STORE_KEY))
    );
  }

  /** Read from homey.app.products, since ensureCapabilities() runs before bindSite(). */
  private siteComponents(): SiteInfoDocument["components"] {
    const siteInfo = this.homey.app.products?.energySites?.[this.getSiteId()]
      ?.sse?.siteInfoDocument as SiteInfoDocument | undefined;
    return siteInfo?.components;
  }

  /**
   * Rejects a command the site's hardware can't honour, for a Flow card
   * still pointing at a capability getExpectedCapabilities() removed.
   */
  private assertCapabilitySupported(capability: string): void {
    const components = this.siteComponents();
    if (
      hasKnownComponents(components) &&
      !isPowerwallCapabilitySupported(capability, components)
    ) {
      throw new Error(this.homey.__("error.energy_site_feature_unsupported"));
    }
  }

  public getProductKey(): string | undefined {
    return this.site ? `site:${String(this.site.id)}` : undefined;
  }

  public getSiteId(): string {
    return String(this.getData().id);
  }

  private bindSite(site: EnergyDetails): void {
    this.site = site;
    this.clearAvailabilityReason("startup");
    this.clearAvailabilityReason("binding");
    this.clearAvailabilityReason("eligibility");

    const onLiveStatus = (event: SseLiveStatus) => {
      const data = event.live_status as LiveStatusResponse;

      this.handleBatteryLevel(data.percentage_charged);
      this.updateWithThresholdTriggers(
        "measure_power",
        data.battery_power !== undefined ? data.battery_power * -1 : undefined,
        "battery_power_above",
        "battery_power_below",
        "power",
      );
      this.update("alarm_generic.storm", data.storm_mode_active);
    };

    // An enrolled site's link overlays the gateway's reserve and mode.
    const info: Pick<EventEmitter, "on" | "off"> & { siteInfoDocument?: unknown } =
      this.localCommands() ?? site.sse;
    const applySiteInfo = () => {
      const data = info.siteInfoDocument as SiteInfoDocument | undefined;
      if (!data) return;

      this.reconcileCapabilities();
      this.update(
        "backup_reserve",
        data.backup_reserve_percent !== undefined
          ? data.backup_reserve_percent / 100
          : undefined,
      );
      this.update(
        "off_grid_vehicle_charging_reserve",
        data.components?.off_grid_vehicle_charging_reserve_supported &&
          data.off_grid_vehicle_charging_reserve_percent !== undefined
          ? data.off_grid_vehicle_charging_reserve_percent / 100
          : null,
      );
      this.update("operation_mode", data.default_real_mode);
      this.update(
        "allow_export",
        // Tesla omits the rule on VPP sites; only non_export_configured
        // implies "never", otherwise the rule is unknown, never guessed.
        data.components?.customer_preferred_export_rule ??
          (data.components?.non_export_configured ? "never" : null),
      );
      this.update(
        "onoff.charge_grid",
        // When this is missing, its allowed
        !data.components?.disallow_charge_from_grid_with_solar_installed,
      );
      this.update("onoff.storm", data.user_settings?.storm_mode_enabled);
      this.tariff = data.tariff_content_v2 ?? undefined;
      this.tariffTimeZone = data.installation_time_zone;
      try {
        this.recomputeTariffRates();
      } catch (e) {
        this.error("Failed to update Powerwall tariff rates", e);
      }

      const timeZone = data.installation_time_zone;
      if (timeZone && timeZone !== this.todayTotalsTimeZone) {
        this.todayTotalsTimeZone = timeZone;
        try {
          this.scheduleMidnightReset(timeZone);
        } catch (e) {
          this.error("Failed to schedule Powerwall midnight reset", e);
        }
      }
    };

    const handleEnergyTotals = async (event: SseEnergyTotals) => {
      const { date, current } = this.energyTotalsDay(event);
      const { total_battery_charge, total_battery_discharge } = event.totals;

      if (total_battery_charge !== null && total_battery_charge !== undefined) {
        if (current) {
          await this.update("battery_charged_today", total_battery_charge / 1000);
        }
        await this.updateCumulativeMeter(
          "meter_power.charged",
          total_battery_charge / 1000,
          date,
        );
      }
      if (
        total_battery_discharge !== null &&
        total_battery_discharge !== undefined
      ) {
        if (current) {
          await this.update(
            "battery_discharged_today",
            total_battery_discharge / 1000,
          );
        }
        await this.updateCumulativeMeter(
          "meter_power.discharged",
          total_battery_discharge / 1000,
          date,
        );
      }
    };
    // EventEmitter doesn't await listeners, so an unhandled rejection here
    // would otherwise crash the app instead of just failing this update.
    const onEnergyTotals = (event: SseEnergyTotals) => {
      return handleEnergyTotals(event).catch(this.error);
    };

    // Essential behavior: live data and commands. Registered before the
    // optional site-info/tariff enrichment below so a malformed cached
    // tariff/timezone can never leave this device without them.
    const live = this.liveStatusSource(site);
    live.on("live_status", onLiveStatus);
    const link = this.localCommands();
    const onCalibration = (state: CalibrationState | null) => {
      this.handleCalibration(state).catch(this.error);
    };
    link?.on("calibration", onCalibration);
    if (this.getCapabilities().includes(CALIBRATION_CAPABILITY)) {
      this.lastCalibration ??= this.getCapabilityValue(CALIBRATION_CAPABILITY) ?? undefined;
      if (!link) this.update(CALIBRATION_CAPABILITY, null);
    }

    this.registerCommandListener("backup_reserve", async (value) => {
      this.log(
        `Setting backup reserve to ${Math.round(value * 100)} (from ${value})`,
      );
      return this.action(this.sendBackupReserve(Math.round(value * 100)));
    });

    this.registerCommandListener(
      "off_grid_vehicle_charging_reserve",
      async (value) => {
        this.assertCapabilitySupported("off_grid_vehicle_charging_reserve");
        this.log(
          `Setting off-grid vehicle charging reserve to ${Math.round(value * 100)} (from ${value})`,
        );
        return this.action(
          this.site.api.setOffGridVehicleChargingReserve(
            Math.round(value * 100),
          ),
        );
      },
    );

    this.registerCommandListener("allow_export", async (value) =>
      this.setAllowExport(value),
    );

    this.registerCommandListener("operation_mode", async (value) => {
      this.log(`Setting operation mode to ${value}`);
      return this.action(this.sendOperationMode(value));
    });

    this.registerCommandListener("onoff.charge_grid", async (value) => {
      this.assertCapabilitySupported("onoff.charge_grid");
      if (typeof value !== "boolean") {
        throw new Error(`Invalid charge from grid value: ${value}`);
      }
      this.log(`Setting charge from grid to ${value}`);
      return this.action(this.sendDisallowChargeFromGrid(!value));
    });

    this.registerCommandListener("onoff.storm", async (value) => {
      this.assertCapabilitySupported("onoff.storm");
      return this.action(this.site.api.setStormMode(value));
    });

    this.pollingCleanup = [
      () => live.off("live_status", onLiveStatus),
      () => link?.off("calibration", onCalibration),
      () => {
        if (this.tariffTimer !== undefined) {
          this.homey.clearTimeout(this.tariffTimer);
          this.tariffTimer = undefined;
        }
      },
      () => {
        if (this.midnightTimer !== undefined) {
          this.homey.clearTimeout(this.midnightTimer);
          this.midnightTimer = undefined;
        }
      },
    ];

    // Optional enrichment: site_info/tariff_content_v2 replay a cached value
    // synchronously from `site.sse.on`, and `applySiteInfo` itself never
    // throws (its only fallible step, tariff resolution, is caught above),
    // so this can't undo the essential registration above.
    info.on("site_info", applySiteInfo);
    info.on("tariff_content_v2", applySiteInfo);
    this.site.sse.on("energy_totals", onEnergyTotals);

    this.pollingCleanup.push(
      () => info.off("site_info", applySiteInfo),
      () => info.off("tariff_content_v2", applySiteInfo),
      () => site.sse.off("energy_totals", onEnergyTotals),
    );

    this.log("Powerwall device initialized: live and command listeners registered");
  }

  async onUninit(): Promise<void> {
    await super.onUninit();
    this.unbindProduct();
    if (this.localLink) this.homey.app.disableLocalPowerwall(this.getSiteId());
    this.localLink = false;
  }

  /**
   * Resolves the buy/sell rate for the retained tariff/timezone at the
   * current moment, applies it, and schedules a Homey timeout at the
   * resolution's own next period boundary so a later call recomputes and
   * reschedules itself with no further site_info/tariff_content_v2 event
   * required. Clears the rates/currency (and any pending timer) when the
   * tariff or timezone is absent, or when the tariff can't be resolved at
   * all (e.g. no season covers the current date).
   */
  private recomputeTariffRates(): void {
    if (this.tariffTimer !== undefined) {
      this.homey.clearTimeout(this.tariffTimer);
      this.tariffTimer = undefined;
    }

    if (!this.tariff || !this.tariffTimeZone) {
      this.clearTariffRates();
      return;
    }

    const resolution = getTariffPeriods(
      this.tariff as unknown as TariffContentV2,
      this.now(),
      { timeZone: this.tariffTimeZone },
    );
    if (!resolution) {
      this.clearTariffRates();
      return;
    }

    // A side with no price (no sell_tariff, or a period without a rate) is
    // written as null rather than skipped - updateWithThresholdTriggers()
    // no-ops on null, which would leave the previous price in place.
    for (const [capability, price] of [
      ["grid_buy_rate", resolution.buy.price],
      ["grid_sell_rate", resolution.sell.price],
    ] as const) {
      if (price === null) {
        this.update(capability, null);
      } else {
        this.updateWithThresholdTriggers(
          capability,
          price,
          `${capability}_above`,
          `${capability}_below`,
          capability,
        );
      }
    }

    if (resolution.currency) {
      this.setCapabilityOptions("grid_buy_rate", {
        ...this.driver.manifest.capabilitiesOptions["grid_buy_rate"],
        units: resolution.currency,
      }).catch(this.error);
      this.setCapabilityOptions("grid_sell_rate", {
        ...this.driver.manifest.capabilitiesOptions["grid_sell_rate"],
        units: resolution.currency,
      }).catch(this.error);
    }

    const delay = Math.max(
      0,
      resolution.nextChange.getTime() - this.now().getTime(),
    );
    this.tariffTimer = this.homey.setTimeout(() => {
      try {
        this.recomputeTariffRates();
      } catch (e) {
        this.error("Failed to update Powerwall tariff rates", e);
      }
    }, delay);
  }

  /**
   * Updates measure_battery and fires the shared battery_below trigger.
   *
   * battery_below is deliberately not vehicle-only: its wording ("Battery
   * level drops below") and its measure_battery device filter apply just as
   * well to a Powerwall's state of charge, and the battery_level condition
   * already reached both drivers through that same filter. Without this the
   * card was visible to Powerwall users but could never fire. Mirrors
   * VehicleDevice.handleBatteryLevel, minus the vehicle-only
   * charge_limit_reached branch.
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
    if (!this.isLive()) return;
    this.homey.flow
      .getDeviceTriggerCard("battery_below")
      .trigger(this, { battery: value }, { previous, current: value })
      .catch(this.error);
  }

  /**
   * Shows the state, or no value while it is unknown. The changed card compares
   * known states only, so losing the gateway and getting it back fires nothing
   * unless the state moved meanwhile.
   */
  private async handleCalibration(state: CalibrationState | null): Promise<void> {
    if (!(await this.update(CALIBRATION_CAPABILITY, state)) || state === null) return;
    const previous = this.lastCalibration;
    this.lastCalibration = state;
    if (previous === undefined || previous === state || !this.isLive()) return;
    this.homey.flow
      .getDeviceTriggerCard("battery_calibration_changed")
      .trigger(this, { [CALIBRATION_CAPABILITY]: state })
      .catch(this.error);
  }

  private clearTariffRates(): void {
    this.update("grid_buy_rate", null);
    this.update("grid_sell_rate", null);
    this.setCapabilityOptions("grid_buy_rate", {
      ...this.driver.manifest.capabilitiesOptions["grid_buy_rate"],
    }).catch(this.error);
    this.setCapabilityOptions("grid_sell_rate", {
      ...this.driver.manifest.capabilitiesOptions["grid_sell_rate"],
    }).catch(this.error);
  }

  /**
   * The site's local Powerwall link once enrolled, which routes backup
   * reserve, operation mode, grid import/export, battery dispatch and backup
   * events local first. Everything else stays on `this.site.api`.
   */
  private localCommands() {
    return this.homey.app.localPowerwallSites?.get(this.getSiteId());
  }

  private sendBackupReserve(percent: number): Promise<unknown> {
    const local = this.localCommands();
    return local ? local.backup(percent) : this.site.api.setBackupReserve(percent);
  }

  private sendOperationMode(mode: string): Promise<unknown> {
    const local = this.localCommands();
    return local ? local.operation(mode) : this.site.api.setOperationMode(mode as never);
  }

  // The two grid settings are sent one at a time, so the other is never
  // rewritten from a derived value: both clients drop an absent one.
  private sendExportRule(rule: "battery_ok" | "pv_only" | "never"): Promise<unknown> {
    const local = this.localCommands();
    return local ? local.grid_import_export(null, rule) : this.site.api.gridImportExport(rule);
  }

  private sendDisallowChargeFromGrid(disallow: boolean): Promise<unknown> {
    const local = this.localCommands();
    // The SDK types the rule as required, hence the cast.
    return local
      ? local.grid_import_export(disallow, null)
      : this.site.api.gridImportExport(undefined as never, disallow);
  }

  // Public action methods for Flow cards
  public async flowSetBackupReserve(percentage: number): Promise<void> {
    this.log(`Setting backup reserve to ${percentage}%`);
    await this.action(this.sendBackupReserve(percentage));
  }

  public async flowSetOffGridVehicleChargingReserve(
    percentage: number,
  ): Promise<void> {
    this.assertCapabilitySupported("off_grid_vehicle_charging_reserve");
    this.log(`Setting off-grid vehicle charging reserve to ${percentage}%`);
    await this.action(
      this.site.api.setOffGridVehicleChargingReserve(percentage),
    );
  }

  public async flowSetAllowExport(
    mode: "battery_ok" | "pv_only" | "never",
  ): Promise<void> {
    await this.setAllowExport(mode);
  }

  /**
   * Sends only the export rule; grid charging is left out of the body so it
   * is never rewritten from a possibly-null capability value.
   */
  private async setAllowExport(
    mode: "battery_ok" | "pv_only" | "never" | null,
  ): Promise<void> {
    if (mode !== "battery_ok" && mode !== "pv_only" && mode !== "never") {
      throw new Error(`Invalid allow export value: ${mode}`);
    }
    this.assertCapabilitySupported("allow_export");
    this.log(`Setting allow export to ${mode}`);
    await this.action(this.sendExportRule(mode));
  }

  public async flowSetOperationMode(
    mode: "self_consumption" | "backup" | "autonomous",
  ): Promise<void> {
    this.log(`Setting operation mode to ${mode}`);
    await this.action(this.sendOperationMode(mode));
  }

  /** Positive `powerWatts` discharges and negative charges, as the api takes it. */
  public async flowDispatchBatteryPower(
    powerWatts: number,
    durationSeconds: number,
  ): Promise<void> {
    this.log(`Dispatching battery at ${powerWatts} W for ${durationSeconds} s`);
    const local = this.localCommands();
    await this.action(
      this.explainDispatchRefusal(
        local
          ? local.dispatch_battery_power(powerWatts, durationSeconds)
          : this.site.api.dispatchBatteryPower(powerWatts, durationSeconds),
      ),
    );
  }

  public async flowResumeBatteryOperation(): Promise<void> {
    this.log("Resuming normal battery operation");
    const local = this.localCommands();
    await this.action(
      this.explainDispatchRefusal(
        local ? local.resume_battery_operation() : this.site.api.resumeBatteryOperation(),
      ),
    );
  }

  /** The gateway ignores the start time and starts at once; the cloud needs one. */
  public async flowStartBackupEvent(durationSeconds: number): Promise<void> {
    this.log(`Starting a backup event for ${durationSeconds} s`);
    const startTime = new Date().toISOString();
    const local = this.localCommands();
    await this.action(
      this.explainDispatchRefusal(
        local
          ? local.schedule_backup_event(startTime, durationSeconds)
          : this.site.api.scheduleBackupEvent({
              start_time: startTime,
              duration_seconds: durationSeconds,
            }),
      ),
    );
  }

  public async flowCancelBackupEvent(): Promise<void> {
    this.log("Cancelling the backup event");
    const local = this.localCommands();
    await this.action(
      this.explainDispatchRefusal(
        local ? local.cancel_backup_event() : this.site.api.cancelBackupEvent(),
      ),
    );
  }

  private async explainDispatchRefusal(command: Promise<unknown>): Promise<unknown> {
    try {
      return await command;
    } catch (error) {
      const key = dispatchRefusal(error);
      throw key ? new Error(this.homey.__(key)) : error;
    }
  }
}
