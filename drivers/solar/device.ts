import { EnergyDetails, SseEnergyTotals, SseLiveStatus } from "@teslemetry/api";
import TeslemetryDevice from "../../lib/TeslemetryDevice.js";
import { isEnergySiteEligible } from "../../lib/TeslemetryDriver.js";

/** The fields this device reads off the opaque `live_status` SSE payload. */
interface LiveStatusResponse {
  solar_power?: number;
}

/** The fields this device reads off the merged site_info/tariff_content_v2
 *  document (`TeslemetryEnergySiteStream.siteInfoDocument`). */
interface SiteInfoDocument {
  installation_time_zone?: string;
}

const TODAY_TOTAL_CAPABILITIES = ["solar_generation_today"] as const;

export default class SolarDevice extends TeslemetryDevice {
  site!: EnergyDetails;
  pollingCleanup!: Array<() => void>;
  private timeZone: string | undefined;

  async onInit() {
    await super.onInit();
    this.rebindProduct();
  }

  /** See TeslemetryDevice.rebindProduct(). */
  public rebindProduct(): void {
    this.unbindProduct();
    this.resolveAndBindSite();
  }

  /** See TeslemetryDevice.unbindProduct(). */
  public unbindProduct(): void {
    const pollingCleanup = this.pollingCleanup ?? [];
    this.pollingCleanup = [];
    pollingCleanup.forEach((stop) => stop());
    this.site = undefined!;
    // pollingCleanup just cleared the midnight timer; reset so the next
    // bind's site_info replay doesn't treat an unchanged timezone as
    // "already scheduled" and skip rescheduling it.
    this.timeZone = undefined;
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
        `Failed to initialize Solar device: energy site not found for id ${siteId}`,
      );
      this.markUnavailable("binding", this.homey.__("error.energy_site_not_found"));
      return;
    }
    // Present but ineligible (access revoked): revalidated with the exact
    // predicate pairing uses, so an already-paired site that loses access
    // doesn't stay bound with a frozen last-known state.
    if (!isEnergySiteEligible(site.metadata)) {
      this.error(
        `Failed to initialize Solar device: energy site ${siteId} is not eligible (access revoked)`,
      );
      this.markUnavailable(
        "eligibility",
        this.homey.__("error.energy_site_access_required"),
      );
      return;
    }
    this.bindSite(site);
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
      this.updateWithThresholdTriggers(
        "measure_power",
        data.solar_power,
        "solar_power_above",
        "solar_power_below",
        "power",
      );
    };

    const handleEnergyTotals = async (event: SseEnergyTotals) => {
      const { total_solar_generation } = event.totals;
      if (total_solar_generation === null || total_solar_generation === undefined) {
        return;
      }
      const { date, current } = this.energyTotalsDay(event);
      if (current) {
        await this.update("solar_generation_today", total_solar_generation / 1000);
      }
      await this.updateCumulativeMeter(
        "meter_power",
        total_solar_generation / 1000,
        date,
      );
    };
    // EventEmitter doesn't await listeners, so an unhandled rejection here
    // would otherwise crash the app instead of just failing this update.
    const onEnergyTotals = (event: SseEnergyTotals) => {
      return handleEnergyTotals(event).catch(this.error);
    };

    // Essential behavior: live data and the today/cumulative totals.
    // Registered before the optional site-info timezone lookup below so a
    // malformed cached timezone can never leave this device without them.
    const live = this.liveStatusSource(site);
    live.on("live_status", onLiveStatus);
    this.site.sse.on("energy_totals", onEnergyTotals);

    this.pollingCleanup = [
      () => live.off("live_status", onLiveStatus),
      () => site.sse.off("energy_totals", onEnergyTotals),
      () => this.clearMidnightReset(),
    ];

    // Optional enrichment: site_info replays a cached value synchronously
    // from `site.sse.on`; Intl.DateTimeFormat throws on a malformed
    // timezone string, so this is guarded and can't undo the essential
    // registration above.
    const applySiteInfo = () => {
      try {
        const data = this.site.sse.siteInfoDocument as
          | SiteInfoDocument
          | undefined;
        const timeZone = data?.installation_time_zone;
        if (!timeZone || timeZone === this.timeZone) return;
        this.timeZone = timeZone;
        this.scheduleMidnightReset(timeZone, TODAY_TOTAL_CAPABILITIES);
      } catch (e) {
        this.error("Failed to schedule solar midnight reset", e);
      }
    };
    this.site.sse.on("site_info", applySiteInfo);
    this.pollingCleanup.push(() => site.sse.off("site_info", applySiteInfo));
  }

  async onUninit() {
    await super.onUninit();
    this.unbindProduct();
  }
}
