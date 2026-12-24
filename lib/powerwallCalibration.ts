export type CalibrationState = "not_requested" | "requested" | "likely_running";

/** One reading of the gateway's status, with each field as the gateway sent it. */
export interface CalibrationReading {
  /** `control.alerts.active` */
  alerts: unknown;
  /** The BATTERY meter in watts, positive while the battery discharges. */
  batteryPower: unknown;
  /** The LOAD meter in watts. */
  homePower: unknown;
}

const OMISSIONS_TO_CLEAR = 2;
const DISCHARGE_ABOVE_HOME_W = 1000;
const DISCHARGE_MS = 180_000;
/** With a reading every 30 s, one missed reading keeps the discharge and two end it. */
const MAX_DISCHARGE_GAP_MS = 75_000;

/**
 * Whether a Powerwall is calibrating, from its gateway's status readings.
 *
 * Tesla lists the same CalibrationRequested alert while a calibration is
 * postponed, under way and for days after it, so "likely_running" is a guess
 * from the battery sending out well more than the home uses. Discharge alone
 * is no sign of it: a battery serves the home most evenings.
 *
 * This rule must match CalibrationTracker in python-tesla-fleet-api, so that
 * Homey and Home Assistant give the same state for the same readings.
 */
export class PowerwallCalibration {
  /** The lists in a row that have left each alert out since it was last seen. */
  private readonly omissions = { CalibrationRequested: Infinity, BatteryCalibration: Infinity };
  private dischargeSince?: number;
  private lastDischargeAt = 0;

  /**
   * The state after one reading, or null when it carries no alert list, which
   * leaves everything remembered as it was. `now` is a monotonic clock in ms.
   */
  read({ alerts, batteryPower, homePower }: CalibrationReading, now: number): CalibrationState | null {
    if (!Array.isArray(alerts)) return null;
    const running = this.isListed("BatteryCalibration", alerts);
    const requested = this.isListed("CalibrationRequested", alerts);
    if (!requested) this.dischargeSince = undefined;
    else this.readDischarge(batteryPower, homePower, now);
    if (running) return "likely_running";
    if (!requested) return "not_requested";
    return this.dischargeSince !== undefined && this.lastDischargeAt - this.dischargeSince >= DISCHARGE_MS
      ? "likely_running"
      : "requested";
  }

  private isListed(alert: keyof typeof this.omissions, alerts: unknown[]): boolean {
    this.omissions[alert] = alerts.includes(alert) ? 0 : this.omissions[alert] + 1;
    return this.omissions[alert] < OMISSIONS_TO_CLEAR;
  }

  private readDischarge(batteryPower: unknown, homePower: unknown, now: number): void {
    if (now - this.lastDischargeAt > MAX_DISCHARGE_GAP_MS) this.dischargeSince = undefined;
    if (!Number.isFinite(batteryPower) || !Number.isFinite(homePower)) return;
    if ((batteryPower as number) - (homePower as number) < DISCHARGE_ABOVE_HOME_W) {
      this.dischargeSince = undefined;
      return;
    }
    this.dischargeSince ??= now;
    this.lastDischargeAt = now;
  }
}
