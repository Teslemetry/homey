import { createPublicKey, generateKeyPair } from "node:crypto";
import { EventEmitter } from "node:events";
import { promisify } from "node:util";
import type { EnergyDetails, SseLiveStatus, TeslemetryEnergySiteStream } from "@teslemetry/api";
import type { LiveStatusMerge, PowerwallClient, SiteInfoMerge } from "tesla-fleet-api/powerwall";
import type { LiveStatusResponse, SiteInfoResponse } from "tesla-fleet-api/types";
import type TeslemetryApp from "../app.js";

/** A verified gateway, as the Powerwall device stores it once enrolment succeeds. */
export interface LocalGateway {
  host: string;
  password: string;
}

/**
 * Backup reserve, operation mode, grid import/export, battery dispatch,
 * backup events and island mode, local first and on the cloud when the gateway is unhealthy or unreachable.
 * Battery dispatch goes to the cloud alone when the gateway's firmware refuses it locally.
 * Every other command has no local mapping and stays on the app's own cloud
 * client.
 */
export interface LocalPowerwallCommands {
  backup(percent: number): Promise<unknown>;
  operation(mode: string): Promise<unknown>;
  grid_import_export(disallowChargeFromGrid: boolean | null, exportRule: string | null): Promise<unknown>;
  dispatch_battery_power(powerWatts: number, durationSeconds: number): Promise<unknown>;
  resume_battery_operation(): Promise<unknown>;
  set_island_mode(mode: 1 | 6, force?: boolean): Promise<unknown>;
  schedule_backup_event(startTime: string, durationSeconds: number): Promise<unknown>;
  cancel_backup_event(): Promise<unknown>;
}

/** What a Powerwall, Gateway or Solar device needs from its live_status source. */
export interface LiveStatusSource {
  on(event: "live_status", listener: (event: SseLiveStatus) => void): unknown;
  off(event: "live_status", listener: (event: SseLiveStatus) => void): unknown;
}

export function isLocalGateway(value: unknown): value is LocalGateway {
  const gateway = value as Partial<LocalGateway> | null;
  return typeof gateway?.host === "string" && typeof gateway.password === "string";
}

/** `TEGSetIslandModeResult`'s refusals, in enum order from 2. */
const ISLAND_REFUSALS = ["not_ready_for_islanding", "load_drop_expected", "low_energy", "excessive_solar"];

/**
 * The `error.island_*` locale key for a gateway's refusal to change island
 * mode, given the result's enum number or name: a JSON route may carry either.
 */
export function islandRefusal(result: unknown): string | undefined {
  const refusal =
    typeof result === "number"
      ? ISLAND_REFUSALS[result - 2]
      : ISLAND_REFUSALS.find(
          (name) => result === `TEG_SET_ISLAND_MODE_RESULT_REJECTED_${name.toUpperCase()}`,
        );
  return refusal && `error.island_${refusal}`;
}

/** A gateway's OUT_OF_RANGE (gRPC status 11), as the cloud words it in `error_description`. */
const CLOUD_OUT_OF_RANGE = /: status 11(?::|$)/;

/**
 * The locale text for a command outside the gateway's limits. Only the
 * gateway's words tell duration from power and carry the limit, such as
 * "duration 7200 exceeds limit 3600" or
 * "power 11000.000000 exceeds discharge limit 10000".
 */
function outOfRange(words: unknown): { key: string; tokens?: Record<string, string> } {
  const [, quantity, limit] =
    /\b(duration|power) \S+ exceeds (?:\w+ )?limit -?(\d+)/.exec(String(words)) ?? [];
  if (quantity === "duration") {
    // The gateway counts seconds and the Flow cards minutes; rounding up would name a refused value.
    return { key: "error.dispatch_duration_limit", tokens: { minutes: String(Math.floor(Number(limit) / 60)) } };
  }
  if (quantity === "power") return { key: "error.dispatch_power_limit", tokens: { watts: limit } };
  return { key: "error.dispatch_out_of_range" };
}

/**
 * The `error.*` locale key, and its tokens, for a refused battery dispatch,
 * resume or backup event that the owner can act on: the gateway's
 * OUT_OF_RANGE, or the cloud's code, which `tesla-fleet-api` carries under
 * `data` and `@teslemetry/api` rejects with as the bare body.
 */
export function dispatchRefusal(
  error: unknown,
): { key: string; tokens?: Record<string, string> } | undefined {
  const { name, code, status_message, data, ...body } = (error ?? {}) as {
    name?: unknown;
    code?: unknown;
    status_message?: unknown;
    data?: { error?: unknown; error_description?: unknown };
    error?: unknown;
    error_description?: unknown;
  };
  if (name === "PowerwallCommandError" && code === 11) return outOfRange(status_message);
  const refusal = data ?? body;
  switch (refusal.error) {
    case "energy_site_not_paired":
      return { key: "error.dispatch_not_paired" };
    case "energy_remote_access_disabled":
      return { key: "error.energy_remote_access_disabled" };
    case "energy_signed_command_fault":
      return CLOUD_OUT_OF_RANGE.test(String(refusal.error_description))
        ? outOfRange(refusal.error_description)
        : undefined;
    default:
      return undefined;
  }
}

/** A device's refusal resolves as `{ response: { result: false } }` instead of throwing. */
function refused(result: unknown): boolean {
  return (result as { response?: { result?: unknown } } | null)?.response?.result === false;
}

/**
 * One enrolled site's local Powerwall link. It reads the gateway's
 * live_status every 5 s and overlays the keys the gateway owns on the latest
 * cloud live_status, so the site's Powerwall, Gateway and Solar devices get
 * one merged view. Every other key keeps its cloud value, and a failed read
 * falls back to the cloud values (LiveStatusMerge). Every 30 s it does the
 * same for the backup reserve and operation mode in site_info (SiteInfoMerge).
 *
 * `island_status` is never overlaid: the gateway only knows "off grid", and
 * the grid outage and island test Flow cards need the cloud's reason.
 */
export class LocalPowerwallSite extends EventEmitter implements LocalPowerwallCommands {
  private cloud?: TeslemetryEnergySiteStream;
  private cloudInfo?: Record<string, unknown>;
  private readonly configTimer: NodeJS.Timeout;
  private cloudEvent?: SseLiveStatus;
  private latest?: SseLiveStatus;
  private lastHealth: boolean | null = null;
  private stopped = false;
  private readonly timer: NodeJS.Timeout;

  /**
   * The site a device binds to while there is no Products generation: no
   * cloud events, and a Teslemetry API that refuses until the cloud is back.
   */
  readonly standIn: EnergyDetails;

  /** Loads `tesla-fleet-api` only now, so a site that never enrols costs nothing. */
  static async start(app: TeslemetryApp, siteId: string, gateway: LocalGateway, keyPem: string) {
    const {
      ENERGY_CONFIG_INTERVAL_MS,
      ENERGY_LIVE_INTERVAL_MS,
      LiveStatusMerge,
      PowerwallClient,
      PowerwallEnergySite,
      PowerwallError,
      SiteInfoMerge,
    } = await import("tesla-fleet-api/powerwall");
    const { EnergySiteRouter, LOCAL_LIVE_STATUS_KEYS } = await import("tesla-fleet-api/router");
    const { select_dispatch_route, Teslemetry } = await import("tesla-fleet-api");
    const client = new PowerwallClient({
      host: gateway.host,
      gatewayPassword: gateway.password,
      rsaPrivateKeyPem: keyPem,
    });
    const local = new PowerwallEnergySite(client);
    const merge = new LiveStatusMerge(local, {}, {
      owned_keys: LOCAL_LIVE_STATUS_KEYS.filter((key) => key !== "island_status"),
    });
    const cloud = new Teslemetry(app.oauth.getAccessToken).energySites!.create(Number(siteId));
    const commands = new EnergySiteRouter([local, cloud], {
      // A gateway that is not answering costs a command no wait at all.
      health: () => merge.healthy === true,
      logger: { debug: (message) => app.log(`Local Powerwall ${siteId}: ${message}`) },
    });
    const info = new SiteInfoMerge(local, {} as SiteInfoResponse);
    const dispatchCommands = async (siteInfoVersion: string | undefined): Promise<LocalPowerwallCommands> => {
      if (merge.healthy !== true) return cloud;
      let firmware = siteInfoVersion;
      try {
        firmware = (await client.get_firmware_details()).system.version.text || siteInfoVersion;
      } catch (error) {
        if (!(error instanceof PowerwallError)) throw error;
        app.log(`Local Powerwall ${siteId}: firmware read failed, using site_info's: ${error.message}`);
      }
      // The cloud reads Remote Services itself and turns it on where it can, so its state is not read here.
      const { route, reason } = select_dispatch_route({ firmware, locally_paired: true, remote_services: null });
      app.log(`Local Powerwall ${siteId}: dispatch route for firmware ${firmware}: ${route} (${reason})`);
      return route === "local" ? commands : cloud;
    };
    return new LocalPowerwallSite(app, siteId, client, merge, info, commands, dispatchCommands, {
      live: ENERGY_LIVE_INTERVAL_MS,
      config: ENERGY_CONFIG_INTERVAL_MS,
    });
  }

  private constructor(
    private readonly app: TeslemetryApp,
    readonly siteId: string,
    private readonly client: PowerwallClient,
    private readonly merge: LiveStatusMerge,
    private readonly info: SiteInfoMerge,
    private readonly router: LocalPowerwallCommands,
    /** Where a dispatch and its resume go, given site_info's firmware for when the gateway's cannot be read. */
    private readonly dispatchCommands: (siteInfoVersion: string | undefined) => Promise<LocalPowerwallCommands>,
    intervalMs: { live: number; config: number },
  ) {
    super();
    const offline = () => Promise.reject(new Error(app.homey.__("error.teslemetry_connecting")));
    this.standIn = {
      id: Number(siteId),
      name: "",
      api: new Proxy({}, { get: (_api, method) => (method === "then" ? undefined : offline) }),
      sse: new EventEmitter(),
      metadata: { access: true },
    } as unknown as EnergyDetails;
    this.timer = app.homey.setInterval(() => {
      this.poll().catch((error) => this.app.error(`Local Powerwall ${siteId}: poll failed`, error));
    }, intervalMs.live);
    this.configTimer = app.homey.setInterval(() => {
      this.pollConfig().catch((error) => this.app.error(`Local Powerwall ${siteId}: config poll failed`, error));
    }, intervalMs.config);
  }

  async backup(percent: number): Promise<unknown> {
    const result = await this.router.backup(percent);
    if (!refused(result)) this.hold("backup_reserve_percent", percent);
    return result;
  }

  async operation(mode: string): Promise<unknown> {
    const result = await this.router.operation(mode);
    if (!refused(result)) this.hold("default_real_mode", mode);
    return result;
  }

  async grid_import_export(disallowChargeFromGrid: boolean | null, exportRule: string | null): Promise<unknown> {
    const result = await this.router.grid_import_export(disallowChargeFromGrid, exportRule);
    if (!refused(result)) {
      // site_info nests both settings, and a held key replaces the cloud's whole value.
      this.hold("components", {
        ...(this.info.merged as Record<string, any>).components,
        ...(disallowChargeFromGrid !== null && {
          disallow_charge_from_grid_with_solar_installed: disallowChargeFromGrid,
        }),
        ...(exportRule !== null && { customer_preferred_export_rule: exportRule }),
      });
    }
    return result;
  }

  async dispatch_battery_power(powerWatts: number, durationSeconds: number): Promise<unknown> {
    const commands = await this.dispatchCommands(this.siteInfoVersion);
    return commands.dispatch_battery_power(powerWatts, durationSeconds);
  }

  async resume_battery_operation(): Promise<unknown> {
    const commands = await this.dispatchCommands(this.siteInfoVersion);
    return commands.resume_battery_operation();
  }

  schedule_backup_event(startTime: string, durationSeconds: number): Promise<unknown> {
    return this.router.schedule_backup_event(startTime, durationSeconds);
  }

  cancel_backup_event(): Promise<unknown> {
    return this.router.cancel_backup_event();
  }

  private get siteInfoVersion(): string | undefined {
    const version = this.cloudInfo?.version;
    return typeof version === "string" ? version : undefined;
  }

  /** 6 opens the grid contactor and 1 closes it. */
  set_island_mode(mode: 1 | 6, force?: boolean): Promise<unknown> {
    return this.router.set_island_mode(mode, force).catch(this.explainIslandRefusal);
  }

  /**
   * The gateway's refusal, in words. Locally it is a PowerwallCommandError
   * whose `status_message` names the result; the cloud fallback rejects with
   * the name as `data.message`.
   */
  private explainIslandRefusal = (error: unknown): never => {
    const { status_message, data } = (error ?? {}) as {
      status_message?: unknown;
      data?: { error?: unknown; message?: unknown };
    };
    const key = islandRefusal(status_message) ?? islandRefusal(data?.message);
    if (key) throw new Error(this.app.homey.__(key));
    if (data?.error === "energy_site_not_paired") {
      throw new Error(this.app.homey.__("error.energy_site_not_paired"));
    }
    throw error;
  };

  /**
   * The cloud's site_info document with the gateway's backup reserve and
   * operation mode, and any held grid settings, overlaid. Undefined until the cloud has sent one: the
   * gateway alone cannot fill the rest of it.
   */
  get siteInfoDocument(): Record<string, unknown> | undefined {
    if (!this.cloudInfo) return undefined;
    const { tariff_content_v2: _held, ...merged } = this.info.merged as Record<string, unknown>;
    return "tariff_content_v2" in this.cloudInfo
      ? { ...merged, tariff_content_v2: this.cloudInfo.tariff_content_v2 }
      : merged;
  }

  /**
   * The live_status source for a device bound to `cloud`, this site's
   * current stream. A rebuilt Products generation brings a new stream, so
   * the first device to bind to it moves the subscription over.
   */
  attach(cloud: TeslemetryEnergySiteStream): this {
    if (this.cloud === cloud) return this;
    this.detach();
    this.cloud = cloud;
    // Each replays the stream's cached payload synchronously.
    cloud.on("live_status", this.onCloud);
    cloud.on("site_info", this.onCloudSiteInfo);
    cloud.on("tariff_content_v2", this.onCloudTariff);
    return this;
  }

  /** Replays the latest merged view to a new listener, as the cloud stream does. */
  on(event: string | symbol, listener: (...args: any[]) => void): this {
    super.on(event, listener);
    if (event === "live_status" && this.latest) listener(this.latest);
    if (event === "site_info" && this.cloudInfo) listener();
    return this;
  }

  /** Whether the last gateway read succeeded. */
  get healthy(): boolean {
    return !this.stopped && this.merge.healthy === true;
  }

  stop(): void {
    this.stopped = true;
    this.app.homey.clearInterval(this.timer);
    this.app.homey.clearInterval(this.configTimer);
    this.detach();
    this.client.close();
    this.removeAllListeners();
  }

  private detach(): void {
    this.cloud?.off("live_status", this.onCloud);
    this.cloud?.off("site_info", this.onCloudSiteInfo);
    this.cloud?.off("tariff_content_v2", this.onCloudTariff);
    this.cloud = undefined;
  }

  /** A site_info report covers every held command value. */
  private onCloudSiteInfo = () => {
    const document = this.cloud?.siteInfoDocument;
    if (!document) return;
    this.cloudInfo = document;
    this.info.set_cloud(document as SiteInfoResponse);
    this.emit("site_info");
  };

  /** A tariff change says nothing of the held settings, so they stay. */
  private onCloudTariff = () => {
    const document = this.cloud?.siteInfoDocument;
    if (!document) return;
    this.cloudInfo = document;
    this.emit("site_info");
  };

  private async pollConfig(): Promise<void> {
    if ((await this.info.poll()) !== null && this.cloudInfo) this.emit("site_info");
  }

  /** Keeps a command's value through a config read that started before it. */
  private hold(key: string, value: unknown): void {
    this.info.hold_command_value(key, value);
    if (this.cloudInfo) this.emit("site_info");
  }

  private onCloud = (event: SseLiveStatus) => {
    this.cloudEvent = event;
    this.publish(this.merge.set_cloud((event.live_status ?? {}) as LiveStatusResponse));
  };

  private async poll(): Promise<void> {
    const merged = await this.merge.poll();
    if (merged === null) return;
    this.publish(merged);
    if (this.merge.healthy !== this.lastHealth) {
      this.lastHealth = this.merge.healthy;
      this.app.log(
        this.lastHealth
          ? `Local Powerwall ${this.siteId}: reading the gateway at ${this.client.host}`
          : `Local Powerwall ${this.siteId}: gateway read failed, using cloud values: ${this.merge.last_error?.message}`,
      );
      if (!this.lastHealth) this.app.handleLocalPowerwallLost(this.siteId);
    }
    if (this.lastHealth) this.app.handleLocalPowerwallRead(this.siteId);
  }

  private publish(liveStatus: unknown): void {
    this.latest = { ...this.cloudEvent, live_status: liveStatus } as SseLiveStatus;
    this.emit("live_status", this.latest);
  }
}

/** Why enrolment stopped short of a verified gateway, as a `local_powerwall.*` locale key. */
export type EnrolmentFailure =
  | "approve"
  | "host_not_found"
  | "wrong_password"
  | "gateway_unreachable"
  | "cloud_unreachable";

/** The RSA-4096 key a Powerwall v1r gateway pairs with, as a PKCS#1 PEM. */
export async function generateGatewayKey(): Promise<string> {
  const { privateKey } = await promisify(generateKeyPair)("rsa", {
    modulusLength: 4096,
    publicKeyEncoding: { type: "pkcs1", format: "pem" },
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
  });
  return privateKey;
}

/**
 * Home Assistant's enrolment, in one pass: register this key through the
 * cloud if the gateway does not know it, stop until the owner approves it on
 * the Powerwall, then prove the password and key against the gateway itself.
 * Each run is one Settings save; a pending key asks the owner to save again.
 */
export async function enrolLocalGateway(options: {
  app: TeslemetryApp;
  siteId: string;
  host: string;
  password: string;
  keyPem: string;
}): Promise<{ host: string } | { failure: EnrolmentFailure }> {
  const { app, siteId, password, keyPem } = options;
  let { host } = options;
  const { Teslemetry, AuthorizedClientKeyType, AuthorizedClientState, AuthorizedClientType, EnergyGatewayUnreachable } =
    await import("tesla-fleet-api");
  const {
    PowerwallAuthenticationError,
    PowerwallClient,
    PowerwallError,
    PowerwallKeyRejectedError,
    verify_local_gateway,
  } = await import("tesla-fleet-api/powerwall");

  const cloud = new Teslemetry(app.oauth.getAccessToken).energySites!.create(Number(siteId));
  const publicKey = createPublicKey(keyPem).export({ type: "pkcs1", format: "der" });

  try {
    const { clients } = await cloud.find_authorized_clients();
    const state = clients.find((client) => client.public_key === publicKey.toString("base64"))?.state;
    if (state !== AuthorizedClientState.VERIFIED) {
      // Re-registering a pending key would restart its approval window.
      if (state !== AuthorizedClientState.PENDING_VERIFICATION) {
        app.log(`Local Powerwall ${siteId}: registering Homey's key with the gateway`);
        await cloud.add_authorized_client(
          publicKey,
          "Homey",
          AuthorizedClientKeyType.RSA,
          AuthorizedClientType.CUSTOMER_MOBILE_APP,
        );
      }
      return { failure: "approve" };
    }
    host ||= (await cloud.find_gateway_address()) ?? "";
  } catch (error) {
    if (error instanceof EnergyGatewayUnreachable) return { failure: "cloud_unreachable" };
    throw error;
  }
  if (!host) return { failure: "host_not_found" };

  const client = new PowerwallClient({ host, gatewayPassword: password, rsaPrivateKeyPem: keyPem });
  try {
    await verify_local_gateway(client);
  } catch (error) {
    if (!(error instanceof PowerwallError)) throw error;
    app.log(`Local Powerwall ${siteId}: verifying the gateway at ${host} failed: ${error.message}`);
    if (error instanceof PowerwallKeyRejectedError) return { failure: "approve" };
    if (error instanceof PowerwallAuthenticationError) return { failure: "wrong_password" };
    return { failure: "gateway_unreachable" };
  } finally {
    client.close();
  }
  return { host };
}
