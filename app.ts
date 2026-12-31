import sourceMapSupport from 'source-map-support';

import Homey from 'homey';
import { Products, Teslemetry } from '@teslemetry/api';
import type { TeslemetryStreamErrorEvent } from '@teslemetry/api';
import TeslemetryOAuth2Client from './lib/TeslemetryOAuth2Client.js';
import { appWideTriggers, isAppWideTrigger } from './lib/flowTriggers.js';
import toError from './lib/toError.js';
import TeslemetryDevice from './lib/TeslemetryDevice.js';
import type { AvailabilityReason } from './lib/TeslemetryDevice.js';
import { LocalPowerwallSite } from './lib/LocalPowerwall.js';
import type { LocalGateway } from './lib/LocalPowerwall.js';
import type { TeslemetryApiError } from './@types/error.d.ts';
import type VehicleDevice from './drivers/vehicle/device.js';
import type PowerwallDevice from './drivers/battery/device.js';
import type SolarDevice from './drivers/solar/device.js';
import type GatewayDevice from './drivers/gateway/device.js';

sourceMapSupport.install();

// Signal-carrying SSE events that only fire once the stream is genuinely
// connected and receiving data (unlike the SDK's "connect" event, which
// fires optimistically before the underlying HTTP request even completes).
// Includes one energy-site topic (live_status) so this also fires for
// accounts with energy sites but no vehicles.
const SSE_DATA_EVENTS = ['state', 'data', 'connectivity', 'live_status'] as const;

const METERS_PER_SECOND_TO_KMH = 3.6;

interface CustomCommandArgs {
  state: string;
  light: string;
  outlets: string;
  feed: string;
  percentage: number;
}

/** Each card that sends a command the SDK's vehicle client has no method for: its command and body. */
const CUSTOM_COMMAND_CARDS: Record<
  string,
  (args: CustomCommandArgs) => [command: string, body: Record<string, unknown>]
> = {
  set_low_power_mode: ({ state }) => ['set_low_power_mode', { on: state === 'on' }],
  set_keep_accessory_power: ({ state }) => ['set_keep_accessory_power_mode', { on: state === 'on' }],
  set_air_recirculation: ({ state }) => ['hvac_recirculation', { on: state === 'on' }],
  set_lightbar: ({ light, state }) => [
    light === 'ditch' ? 'set_lightbar_ditch' : 'set_lightbar_middle',
    { on: state === 'on' },
  ],
  set_outlets: ({ outlets }) => ['set_outlets', { outlet_request: outlets }],
  set_outlet_battery_limit: ({ percentage }) => ['set_outlet_soc_limit', { percent: percentage }],
  set_power_feed: ({ feed }) => ['set_power_feed', { power_feed_request: feed }],
  set_power_feed_battery_limit: ({ percentage }) => ['set_power_feed_soc_limit', { percent: percentage }],
  set_bed_light_auto: ({ state }) => ['set_truck_bed_light_auto', { on: state === 'on' }],
  set_tent_mode: ({ state }) => ['set_tent_mode', { on: state === 'on' }],
  set_powershare: ({ state }) => ['set_powershare_request', { request: state }],
  set_powershare_discharge_limit: ({ percentage }) => ['set_powershare_discharge_limit', { percent: percentage }],
};

/** The four tire pressure subcapabilities the shared tire_pressure condition scans. */
const TIRE_PRESSURE_CAPABILITIES = [
  'measure_pressure.fl',
  'measure_pressure.fr',
  'measure_pressure.rl',
  'measure_pressure.rr',
] as const;

// Exact wire topics this app consumes, passed explicitly to the stream so
// the server only forwards what's actually used - see drivers/vehicle/device.ts
// for the vehicle signals and drivers/battery|solar|gateway|wall-connector/device.ts
// for the energy events. It is an allowlist: an event from a new topic needs
// an entry here.
const SSE_TOPICS = [
  'state',
  'data',
  'connectivity',
  'live_status',
  'site_info',
  'tariff_content_v2',
  'energy_totals',
  'wall_connector_totals',
] as const;

/**
 * The subset of fields this app reads off a genuine (live, non-cache)
 * SSE_DATA_EVENTS payload to identify which product it belongs to. Matches
 * TeslemetryDevice.getProductKey()'s `vehicle:<vin>` / `site:<id>` shape.
 */
interface ProductEventPayload {
  vin?: string;
  // The wire sends `site_id` as a JSON number (only the legacy python
  // teslemetry-stream client gets a digit string), so this is never assumed
  // to be a string - see productKeyForEvent().
  site_id?: string | number;
  isCache?: boolean;
}

export default class TeslemetryApp extends Homey.App {
  public oauth!: TeslemetryOAuth2Client;
  public teslemetry?: Teslemetry;
  public products?: Products;

  /** Each enrolled site's local Powerwall link, by site id. Undefined until a site enrols. */
  public localPowerwallSites?: Map<string, LocalPowerwallSite>;

  // Every attempt to build/rebuild teslemetry/products is chained onto this
  // promise, so overlapping callers (concurrent getProducts()/getTeslemetry()
  // calls, a credential change landing mid-build) can never observe or publish
  // a half-built generation - see initializeTeslemetry().
  private initChain: Promise<void> = Promise.resolve();

  // A forced rebuild that is queued on initChain but has not started yet -
  // see initializeTeslemetry().
  private queuedForcedRebuild?: Promise<void>;
  private shuttingDown = false;

  // Bumped when a completed build is published and on every teardown. Captured by
  // each generation's own stream event handlers so a straggler event from an
  // already-superseded/closed SDK instance can't mutate current state. SDK
  // 0.11.x's close() is itself async and aborts the active fetch/reconnect
  // loop, so this check is defense-in-depth rather than a workaround for an
  // unabortable request.
  private generation = 0;

  // True once a Products generation has been fully built and published.
  private ready = false;

  // True while doInitialize() runs - see onTokenSaved in onInit().
  private initializing = false;

  private startupRetryTimer?: NodeJS.Timeout;
  private startupRetryAttempt = 0;
  private static readonly STARTUP_RETRY_BASE_MS = 5_000;
  private static readonly STARTUP_RETRY_MAX_MS = 300_000;

  // Set while the account's subscription has lapsed (a 402
  // subscription_required from /api/metadata or /sse), cleared by the next
  // published generation or genuine stream event. A renewal is retried at
  // the stream library's own reconnect ceiling rather than the transient
  // backoff - see scheduleStartupRetry().
  private subscriptionRequired = false;
  private static readonly SUBSCRIPTION_RETRY_MS = 600_000;

  // Per-product ("vehicle:<vin>" / "site:<id>") timestamp of the last
  // genuine (non-cache) data event, for the stream freshness watchdog.
  private lastProductEventAt = new Map<string, number>();
  private productStaleTimers = new Map<string, NodeJS.Timeout>();
  // A sleeping car's only genuine events are the server's state publishes,
  // every 90 s. Measured from the disconnect, a 90 s grace expired just
  // before the next publish whenever the one inside the reconnect backoff
  // was lost; 150 s covers one lost publish without hiding a real outage.
  private static readonly STREAM_STALE_GRACE_MS = 150_000;

  // A product can go silent while the stream itself stays healthy
  // (keepalives flow, so no disconnect ever arms the watchdog above), e.g.
  // when Tesla's energy API is down. A sweep every SILENCE_SWEEP_MS compares
  // each bound product's last genuine event against its threshold: an energy
  // site after 10 missed 30 s live_status publishes, a vehicle after about 6
  // missed 90 s state publishes. See sweepSilentProducts().
  private silenceSweepTimer?: NodeJS.Timeout;
  private generationReadyAt = 0;
  private silentProducts = new Set<string>();
  private static readonly SILENCE_SWEEP_MS = 30_000;
  private static readonly SITE_SILENCE_MS = 300_000;
  private static readonly VEHICLE_SILENCE_MS = 600_000;

  private logger = {
    info: (...args: unknown[]) => this.log(...args),
    error: (...args: unknown[]) => this.error(...args),
    warn: (...args: unknown[]) => this.log(...args),
    debug: (...args: unknown[]) => this.log(...args),
  };

  /**
   * onInit is called when the app is initialized
   */
  async onInit() {
    this.log('Teslemetry App initializing...');

    this.oauth = new TeslemetryOAuth2Client(this);

    // Only a new authorization grant can point at a different account and
    // so need a fresh Products generation. A refresh just rotates the access
    // token of the account already connected, and the SDK resolves that
    // token through this same client on every request, so rebuilding for one
    // would tear down a working stream for nothing. That includes a build
    // still in flight: booting on an expired token (the normal case) refreshes
    // inside that build's own createProducts(), which then succeeds with it.
    this.oauth.onTokenSaved = (_token, reason) => {
      if (reason === 'refresh' && (this.ready || this.initializing)) return;
      this.log('Token saved, re-initializing Teslemetry...');
      this.initializeTeslemetry(true).catch((error) => {
        this.error('Failed to reinitialize after token save:', error);
        this.handleInitializeFailure(error);
      });
    };
    this.oauth.onCredentialsRejected = () => this.stopSseAndSurfaceReauth();

    // Register Flow card handlers
    this.registerFlowCards();

    // A transient failure here (network blip, momentary metadata error)
    // must not strand every device for the lifetime of the process - retry
    // with bounded backoff instead of letting this catch be the end of it.
    await this.initializeTeslemetry().catch((error) => {
      this.handleInitializeFailure(error);
    });
  }

  async onUninit(): Promise<void> {
    this.shuttingDown = true;
    this.oauth.onTokenSaved = undefined;
    this.oauth.onCredentialsRejected = undefined;
    if (this.startupRetryTimer !== undefined) {
      this.homey.clearTimeout(this.startupRetryTimer);
      this.startupRetryTimer = undefined;
    }
    this.cleanup();
  }

  /**
   * A saved Flow argument can outlive its device (removed and re-paired
   * elsewhere); TeslemetryDriver.getDeviceById then resolves it to undefined
   * instead of crashing the app. Actions must fail loudly and clearly;
   * conditions/trigger predicates must fail closed instead of silently
   * no-opping or matching by accident.
   */
  private requireFlowDevice<T>(device: T | undefined | null): T {
    if (!device) {
      throw new Error(this.homey.__('error.device_removed'));
    }
    return device;
  }

  /**
   * Register Flow card action handlers
   */
  private registerFlowCards(): void {
    for (const { id, args } of appWideTriggers()) {
      // A card with more arguments registers its own check on them below.
      if (args?.length === 1) this.registerTrigger(id);
    }

    // Vehicle action cards
    this.homey.flow
      .getActionCard('flash_lights')
      .registerRunListener(async (args: { device?: VehicleDevice }) => {
        await this.requireFlowDevice(args.device).flowFlashLights();
      });

    this.homey.flow
      .getActionCard('honk_horn')
      .registerRunListener(async (args: { device?: VehicleDevice }) => {
        await this.requireFlowDevice(args.device).flowHonkHorn();
      });

    this.homey.flow
      .getActionCard('keyless_driving')
      .registerRunListener(async (args: { device?: VehicleDevice }) => {
        await this.requireFlowDevice(args.device).flowStartKeylessDriving();
      });

    this.homey.flow
      .getActionCard('homelink')
      .registerRunListener(async (args: { device?: VehicleDevice }) => {
        await this.requireFlowDevice(args.device).flowTriggerHomelink();
      });

    this.homey.flow
      .getActionCard('wake_up')
      .registerRunListener(async (args: { device?: VehicleDevice }) => {
        await this.requireFlowDevice(args.device).flowWakeUp();
      });

    this.homey.flow
      .getActionCard('set_steering_wheel_heater')
      .registerRunListener(
        async (args: { device?: VehicleDevice; level: string }) => {
          await this.requireFlowDevice(args.device).flowSetSteeringWheelHeater(
            args.level,
          );
        },
      );

    this.homey.flow
      .getActionCard('start_charging')
      .registerRunListener(async (args: { device?: VehicleDevice }) => {
        await this.requireFlowDevice(args.device).flowStartCharging();
      });

    this.homey.flow
      .getActionCard('stop_charging')
      .registerRunListener(async (args: { device?: VehicleDevice }) => {
        await this.requireFlowDevice(args.device).flowStopCharging();
      });

    this.homey.flow
      .getActionCard('set_charge_limit')
      .registerRunListener(
        async (args: { device?: VehicleDevice; percentage: number }) => {
          await this.requireFlowDevice(args.device).flowSetChargeLimit(
            args.percentage,
          );
        },
      );

    this.homey.flow
      .getActionCard('start_manual_preconditioning')
      .registerRunListener(async (args: { device?: VehicleDevice }) => {
        await this.requireFlowDevice(args.device).flowStartManualPreconditioning();
      });

    this.homey.flow
      .getActionCard('stop_manual_preconditioning')
      .registerRunListener(async (args: { device?: VehicleDevice }) => {
        await this.requireFlowDevice(args.device).flowStopManualPreconditioning();
      });

    this.homey.flow
      .getActionCard('enable_charge_on_solar')
      .registerRunListener(
        async (args: { device?: VehicleDevice; lower_limit: number }) => {
          await this.requireFlowDevice(args.device).flowEnableChargeOnSolar(
            args.lower_limit,
          );
        },
      );

    this.homey.flow
      .getActionCard('disable_charge_on_solar')
      .registerRunListener(async (args: { device?: VehicleDevice }) => {
        await this.requireFlowDevice(args.device).flowDisableChargeOnSolar();
      });

    this.homey.flow
      .getActionCard('set_charging_amps')
      .registerRunListener(
        async (args: { device?: VehicleDevice; amps: number }) => {
          await this.requireFlowDevice(args.device).flowSetChargingAmps(
            args.amps,
          );
        },
      );

    this.homey.flow
      .getActionCard('navigate_to_address')
      .registerRunListener(
        async (args: { device?: VehicleDevice; address: string }) => {
          await this.requireFlowDevice(args.device).flowNavigateToAddress(
            args.address,
          );
        },
      );

    this.homey.flow
      .getActionCard('set_cabin_temperature')
      .registerRunListener(
        async (args: { device?: VehicleDevice; temperature: number }) => {
          await this.requireFlowDevice(args.device).flowSetCabinTemperature(
            args.temperature,
          );
        },
      );

    this.homey.flow
      .getActionCard('set_climate_mode')
      .registerRunListener(
        async (args: { device?: VehicleDevice; mode: string }) => {
          await this.requireFlowDevice(args.device).flowSetClimateMode(
            args.mode,
          );
        },
      );

    this.homey.flow
      .getActionCard('set_cop_mode')
      .registerRunListener(
        async (args: { device?: VehicleDevice; mode: string }) => {
          await this.requireFlowDevice(args.device).flowSetCopMode(
            args.mode,
          );
        },
      );

    this.homey.flow
      .getActionCard('set_cop_temperature_limit')
      .registerRunListener(
        async (args: { device?: VehicleDevice; limit: string }) => {
          await this.requireFlowDevice(args.device).flowSetCopTemperatureLimit(
            args.limit,
          );
        },
      );

    this.homey.flow
      .getActionCard('set_bioweapon_defense_mode')
      .registerRunListener(
        async (args: { device?: VehicleDevice; state: string }) => {
          await this.requireFlowDevice(
            args.device,
          ).flowSetBioweaponDefenseMode(args.state);
        },
      );

    this.homey.flow
      .getActionCard('install_software_update')
      .registerRunListener(async (args: { device?: VehicleDevice }) => {
        await this.requireFlowDevice(args.device).flowInstallSoftwareUpdate();
      });

    this.homey.flow
      .getActionCard('cancel_software_update')
      .registerRunListener(async (args: { device?: VehicleDevice }) => {
        await this.requireFlowDevice(args.device).flowCancelSoftwareUpdate();
      });

    this.homey.flow
      .getActionCard('enable_scheduled_charging')
      .registerRunListener(
        async (args: { device?: VehicleDevice; time: string }) => {
          await this.requireFlowDevice(args.device).flowEnableScheduledCharging(
            args.time,
          );
        },
      );

    this.homey.flow
      .getActionCard('disable_scheduled_charging')
      .registerRunListener(async (args: { device?: VehicleDevice }) => {
        await this.requireFlowDevice(args.device).flowDisableScheduledCharging();
      });

    this.homey.flow
      .getActionCard('enable_scheduled_departure')
      .registerRunListener(
        async (args: {
          device?: VehicleDevice;
          departure_time: string;
          preconditioning_enabled: boolean;
          preconditioning_weekdays_only: boolean;
          off_peak_charging_enabled: boolean;
          off_peak_charging_weekdays_only: boolean;
          end_off_peak_time: string;
        }) => {
          await this.requireFlowDevice(args.device).flowEnableScheduledDeparture({
            departureTime: args.departure_time,
            preconditioningEnabled: args.preconditioning_enabled,
            preconditioningWeekdaysOnly: args.preconditioning_weekdays_only,
            offPeakChargingEnabled: args.off_peak_charging_enabled,
            offPeakChargingWeekdaysOnly: args.off_peak_charging_weekdays_only,
            endOffPeakTime: args.end_off_peak_time,
          });
        },
      );

    this.homey.flow
      .getActionCard('disable_scheduled_departure')
      .registerRunListener(async (args: { device?: VehicleDevice }) => {
        await this.requireFlowDevice(args.device).flowDisableScheduledDeparture();
      });

    this.homey.flow
      .getActionCard('add_charge_schedule')
      .registerRunListener(
        async (args: {
          device?: VehicleDevice; name: string; days_of_week: string;
          enabled: boolean; start_enabled: boolean; start_time: string;
          end_enabled: boolean; end_time: string; lat: number; lon: number;
          one_time: boolean;
        }) => {
          await this.requireFlowDevice(args.device).flowAddChargeSchedule({
            name: args.name, daysOfWeek: args.days_of_week, enabled: args.enabled,
            startEnabled: args.start_enabled, startTime: args.start_time,
            endEnabled: args.end_enabled, endTime: args.end_time,
            lat: args.lat, lon: args.lon, oneTime: args.one_time,
          });
        },
      );

    this.homey.flow
      .getActionCard('remove_charge_schedule')
      .registerRunListener(async (args: { device?: VehicleDevice; id: number }) => {
        await this.requireFlowDevice(args.device).flowRemoveChargeSchedule(args.id);
      });

    this.homey.flow
      .getActionCard('add_precondition_schedule')
      .registerRunListener(
        async (args: {
          device?: VehicleDevice; name: string; days_of_week: string;
          enabled: boolean; precondition_time: string; lat: number; lon: number;
          one_time: boolean;
        }) => {
          await this.requireFlowDevice(args.device).flowAddPreconditionSchedule({
            name: args.name, daysOfWeek: args.days_of_week, enabled: args.enabled,
            preconditionTime: args.precondition_time, lat: args.lat, lon: args.lon,
            oneTime: args.one_time,
          });
        },
      );

    this.homey.flow
      .getActionCard('remove_precondition_schedule')
      .registerRunListener(async (args: { device?: VehicleDevice; id: number }) => {
        await this.requireFlowDevice(args.device).flowRemovePreconditionSchedule(args.id);
      });

    // Valet mode / speed limit: args.pin is passed straight to the device
    // method and must never be logged - see VehicleDevice's flow* methods.
    this.homey.flow
      .getActionCard('enable_valet_mode')
      .registerRunListener(
        async (args: { device?: VehicleDevice; pin: string }) => {
          await this.requireFlowDevice(args.device).flowEnableValetMode(
            args.pin,
          );
        },
      );

    this.homey.flow
      .getActionCard('disable_valet_mode')
      .registerRunListener(
        async (args: { device?: VehicleDevice; pin: string }) => {
          await this.requireFlowDevice(args.device).flowDisableValetMode(
            args.pin,
          );
        },
      );

    this.homey.flow
      .getActionCard('activate_speed_limit')
      .registerRunListener(
        async (args: { device?: VehicleDevice; pin: string }) => {
          await this.requireFlowDevice(args.device).flowActivateSpeedLimit(
            args.pin,
          );
        },
      );

    this.homey.flow
      .getActionCard('deactivate_speed_limit')
      .registerRunListener(
        async (args: { device?: VehicleDevice; pin: string }) => {
          await this.requireFlowDevice(args.device).flowDeactivateSpeedLimit(
            args.pin,
          );
        },
      );

    // Vehicle seat climate action cards (subcapabilities get no auto-generated
    // Flow cards; the device capability filter Homey applies to driver-scoped
    // cards already hides these for seats a device wasn't paired with).
    const seatHeaterPositions = [
      'front_left',
      'front_right',
      'rear_left',
      'rear_right',
      'rear_center',
    ] as const;
    for (const position of seatHeaterPositions) {
      this.homey.flow
        .getActionCard(`seat_heater.${position}_set`)
        .registerRunListener(
          async (args: { device?: VehicleDevice; level: string }) => {
            await this.requireFlowDevice(args.device).flowSetSeatHeater(
              position,
              args.level,
            );
          },
        );
    }

    const seatCoolerPositions = ['front_left', 'front_right'] as const;
    for (const position of seatCoolerPositions) {
      this.homey.flow
        .getActionCard(`seat_cooler.${position}_set`)
        .registerRunListener(
          async (args: { device?: VehicleDevice; level: string }) => {
            await this.requireFlowDevice(args.device).flowSetSeatCooler(
              position,
              args.level,
            );
          },
        );
    }

    // Battery/Powerwall action cards
    this.homey.flow
      .getActionCard('set_backup_reserve')
      .registerRunListener(
        async (args: { device?: PowerwallDevice; percentage: number }) => {
          await this.requireFlowDevice(args.device).flowSetBackupReserve(
            args.percentage,
          );
        },
      );

    this.homey.flow
      .getActionCard('set_off_grid_vehicle_charging_reserve')
      .registerRunListener(
        async (args: { device?: PowerwallDevice; percentage: number }) => {
          await this.requireFlowDevice(
            args.device,
          ).flowSetOffGridVehicleChargingReserve(args.percentage);
        },
      );

    this.homey.flow
      .getActionCard('set_allow_export')
      .registerRunListener(
        async (args: {
          device?: PowerwallDevice;
          mode: 'battery_ok' | 'pv_only' | 'never';
        }) => {
          await this.requireFlowDevice(args.device).flowSetAllowExport(
            args.mode,
          );
        },
      );

    this.homey.flow
      .getActionCard('set_operation_mode')
      .registerRunListener(
        async (args: {
          device?: PowerwallDevice;
          mode: 'self_consumption' | 'backup' | 'autonomous';
        }) => {
          await this.requireFlowDevice(args.device).flowSetOperationMode(
            args.mode,
          );
        },
      );

    // The cards take positive watts and minutes; the api takes signed watts and seconds.
    this.homey.flow
      .getActionCard('dispatch_battery_charge')
      .registerRunListener(
        async (args: { device?: PowerwallDevice; power: number; duration: number }) => {
          await this.requireFlowDevice(args.device).flowDispatchBatteryPower(
            -args.power,
            Math.round(args.duration * 60),
          );
        },
      );

    this.homey.flow
      .getActionCard('dispatch_battery_discharge')
      .registerRunListener(
        async (args: { device?: PowerwallDevice; power: number; duration: number }) => {
          await this.requireFlowDevice(args.device).flowDispatchBatteryPower(
            args.power,
            Math.round(args.duration * 60),
          );
        },
      );

    this.homey.flow
      .getActionCard('resume_battery_operation')
      .registerRunListener(async (args: { device?: PowerwallDevice }) => {
        await this.requireFlowDevice(args.device).flowResumeBatteryOperation();
      });

    this.homey.flow
      .getActionCard('go_off_grid')
      .registerRunListener(async (args: { device?: GatewayDevice }) => {
        await this.requireFlowDevice(args.device).flowSetIslandMode(true);
      });

    this.homey.flow
      .getActionCard('reconnect_grid')
      .registerRunListener(async (args: { device?: GatewayDevice }) => {
        await this.requireFlowDevice(args.device).flowSetIslandMode(false);
      });

    this.homey.flow
      .getActionCard('start_backup_event')
      .registerRunListener(async (args: { device?: PowerwallDevice; duration: number }) => {
        await this.requireFlowDevice(args.device).flowStartBackupEvent(
          Math.round(args.duration * 60),
        );
      });

    this.homey.flow
      .getActionCard('cancel_backup_event')
      .registerRunListener(async (args: { device?: PowerwallDevice }) => {
        await this.requireFlowDevice(args.device).flowCancelBackupEvent();
      });

    this.homey.flow
      .getActionCard('start_light_show')
      .registerRunListener(
        async (args: { device?: VehicleDevice; show: number; dance: boolean }) => {
          await this.requireFlowDevice(args.device).flowStartLightShow(args.show, args.dance);
        },
      );

    this.homey.flow
      .getActionCard('stop_light_show')
      .registerRunListener(async (args: { device?: VehicleDevice }) => {
        await this.requireFlowDevice(args.device).flowStopLightShow();
      });

    this.homey.flow
      .getActionCard('save_dashcam_clip')
      .registerRunListener(async (args: { device?: VehicleDevice }) => {
        await this.requireFlowDevice(args.device).flowSaveDashcamClip();
      });

    this.homey.flow
      .getActionCard('play_video')
      .registerRunListener(async (args: { device?: VehicleDevice; url: string }) => {
        await this.requireFlowDevice(args.device).flowPlayVideo(args.url);
      });

    this.homey.flow
      .getActionCard('play_boombox_sound')
      .registerRunListener(async (args: { device?: VehicleDevice; sound: string }) => {
        await this.requireFlowDevice(args.device).flowPlayBoomboxSound(Number(args.sound));
      });

    for (const direction of ['next', 'previous'] as const) {
      this.homey.flow
        .getActionCard(`play_${direction}_favorite`)
        .registerRunListener(async (args: { device?: VehicleDevice }) => {
          await this.requireFlowDevice(args.device).flowPlayFavorite(direction);
        });
    }

    this.homey.flow
      .getActionCard('navigate_to_coordinates')
      .registerRunListener(
        async (args: { device?: VehicleDevice; lat: number; lon: number }) => {
          await this.requireFlowDevice(args.device).flowNavigateToCoordinates(args.lat, args.lon);
        },
      );

    this.homey.flow
      .getActionCard('set_speed_limit')
      .registerRunListener(async (args: { device?: VehicleDevice; speed: number }) => {
        await this.requireFlowDevice(args.device).flowSetSpeedLimit(args.speed);
      });

    for (const [cardId, toCommand] of Object.entries(CUSTOM_COMMAND_CARDS)) {
      this.homey.flow
        .getActionCard(cardId)
        .registerRunListener(
          async ({ device, ...args }: { device?: VehicleDevice } & CustomCommandArgs) => {
            await this.requireFlowDevice(device).flowCustomCommand(...toCommand(args));
          },
        );
    }

    // Condition cards
    this.homey.flow
      .getConditionCard('operation_mode_is')
      .registerRunListener(
        async (args: { device?: PowerwallDevice; mode: string }) => {
          if (!args.device) return false;
          return args.device.getCapabilityValue('operation_mode') === args.mode;
        },
      );

    this.homey.flow
      .getConditionCard('battery_level')
      .registerRunListener(
        async (args: { device?: PowerwallDevice; percentage: number }) => {
          if (!args.device) return false;
          return (
            args.device.getCapabilityValue('measure_battery') >= args.percentage
          );
        },
      );

    this.homey.flow
      .getConditionCard('is_charging')
      .registerRunListener(async (args: { device?: VehicleDevice }) => {
        if (!args.device) return false;
        return !!args.device.getCapabilityValue('evcharger_charging');
      });

    this.homey.flow
      .getConditionCard('is_plugged_in')
      .registerRunListener(async (args: { device?: VehicleDevice }) => {
        if (!args.device) return false;
        return args.device.isPluggedIn();
      });

    this.homey.flow
      .getConditionCard('tpms_warning_is')
      .registerRunListener(
        async (args: { device?: VehicleDevice; level: string }) => {
          if (!args.device) return false;
          return args.device.getCapabilityValue('tpms_warning') === args.level;
        },
      );

    // Speed cards are km/h; measure_speed is stored in m/s (see
    // VehicleDevice.handleSpeed, which fires the triggers already converted).
    this.homey.flow
      .getConditionCard('vehicle_speed')
      .registerRunListener(
        async (args: { device?: VehicleDevice; speed: number }) => {
          if (!args.device) return false;
          const metersPerSecond = args.device.getCapabilityValue(
            'measure_speed',
          ) as number | null;
          if (typeof metersPerSecond !== 'number') return false;
          return metersPerSecond * METERS_PER_SECOND_TO_KMH > args.speed;
        },
      );

    for (const cardId of ['vehicle_speed_above', 'vehicle_speed_below']) {
      this.registerTrigger(cardId, async (
        args: { device?: VehicleDevice; speed: number },
        state: { previous: number; current: number },
      ) => {
        if (!args.device) return false;
        return cardId === 'vehicle_speed_above'
          ? state.previous <= args.speed && state.current > args.speed
          : state.previous >= args.speed && state.current < args.speed;
      });
    }

    // Homey fires subcapability _true/_false triggers itself, but their
    // condition and action cards stay "not registered" without a listener.
    // Actions go through the capability listener, so routing and errors match
    // a device-tile command.
    const subcapabilityAction = /^(\w+\.\w+)_(on|off|toggle|open|close)$/;
    const flowManifest = this.manifest.flow ?? {};
    for (const { id } of flowManifest.conditions ?? []) {
      if (!id.includes('.')) continue;
      this.homey.flow
        .getConditionCard(id)
        .registerRunListener(
          async (args: { device?: TeslemetryDevice }) =>
            args.device?.getCapabilityValue(id) === true,
        );
    }
    for (const { id } of flowManifest.actions ?? []) {
      const match = subcapabilityAction.exec(id);
      if (!match) continue;
      const [, capability, verb] = match;
      this.homey.flow
        .getActionCard(id)
        .registerRunListener(async (args: { device?: TeslemetryDevice }) => {
          const device = this.requireFlowDevice(args.device);
          const value =
            verb === 'toggle'
              ? device.getCapabilityValue(capability) !== true
              : verb === 'on' || verb === 'close';
          await device.triggerCapabilityListener(capability, value);
        });
    }

    // driver_seat_occupied is a custom boolean capability, not a
    // subcapability, so it has its own condition card.
    this.homey.flow
      .getConditionCard('driver_seat_occupied')
      .registerRunListener(async (args: { device?: VehicleDevice }) => {
        if (!args.device) return false;
        return args.device.getCapabilityValue('driver_seat_occupied') === true;
      });

    this.homey.flow
      .getConditionCard('gear_is')
      .registerRunListener(
        async (args: { device?: VehicleDevice; gear: string }) => {
          if (!args.device) return false;
          return args.device.getCapabilityValue('gear') === args.gear;
        },
      );

    this.homey.flow
      .getConditionCard('cop_mode_is')
      .registerRunListener(
        async (args: { device?: VehicleDevice; mode: string }) => {
          if (!args.device) return false;
          return args.device.getCapabilityValue('cop_mode') === args.mode;
        },
      );

    this.homey.flow
      .getConditionCard('powershare_status_is')
      .registerRunListener(
        async (args: { device?: VehicleDevice; status: string }) => {
          if (!args.device) return false;
          return (
            args.device.getCapabilityValue('powershare_status') ===
            args.status
          );
        },
      );

    this.homey.flow
      .getConditionCard('cop_temperature_limit_is')
      .registerRunListener(
        async (args: { device?: VehicleDevice; limit: string }) => {
          if (!args.device) return false;
          return (
            args.device.getCapabilityValue('cop_temperature_limit') ===
            args.limit
          );
        },
      );

    this.homey.flow
      .getConditionCard('software_update_status_is')
      .registerRunListener(
        async (args: { device?: VehicleDevice; status: string }) => {
          if (!args.device) return false;
          return (
            args.device.getCapabilityValue('software_update_status') ===
            args.status
          );
        },
      );

    this.homey.flow
      .getConditionCard('island_status')
      .registerRunListener(
        async (args: { device?: GatewayDevice; status: string }) => {
          if (!args.device) return false;
          return args.device.getCapabilityValue('island_status') === args.status;
        },
      );

    // measure_distance.home is null whenever either position is unknown
    // (see VehicleDevice.updateDistanceFromHome) - fail closed rather than
    // let a stale/missing distance read as "within range".
    this.homey.flow
      .getConditionCard('distance_from_home')
      .registerRunListener(
        async (args: { device?: VehicleDevice; radius: number }) => {
          if (!args.device) return false;
          const distance = args.device.getCapabilityValue(
            'measure_distance.home',
          );
          if (typeof distance !== 'number' || !Number.isFinite(distance)) {
            return false;
          }
          return distance <= args.radius;
        },
      );

    // A device starts its threshold cards on every change, so each card
    // checks whether that change crossed the Flow's own threshold.
    this.registerTrigger('battery_below', async (
      args: {
        device?: VehicleDevice | PowerwallDevice;
        percentage: number;
      },
      state: { previous: number; current: number },
    ) => {
      if (!args.device) return false;
      return state.previous >= args.percentage && state.current < args.percentage;
    });

    // Tire pressure: one shared trigger/condition pair across all four
    // tires (see VehicleDevice.handleTirePressure for why). The trigger
    // does the usual crossing check on whichever tire fired; the condition
    // answers "is ANY tire below this", ignoring tires that have not
    // reported a pressure yet - an unreported tire is unknown, not low.
    this.registerTrigger('tire_pressure_below', async (
      args: { device?: VehicleDevice; bar: number },
      state: { previous: number; current: number },
    ) => {
      if (!args.device) return false;
      return state.previous >= args.bar && state.current < args.bar;
    });

    this.homey.flow
      .getConditionCard('tire_pressure')
      .registerRunListener(async (args: { device?: VehicleDevice; bar: number }) => {
        if (!args.device) return false;
        return TIRE_PRESSURE_CAPABILITIES.some((capability) => {
          const pressure = args.device?.getCapabilityValue(capability) as
            | number
            | null;
          return typeof pressure === 'number' && pressure < args.bar;
        });
      });

    // Power/tariff threshold trigger and condition cards: same
    // above/below-crossing pattern as battery_below, registered once per
    // capability across the three energy drivers that carry power/rate
    // values (Solar, Gateway, Powerwall).
    this.registerThresholdCards('solar_power', 'measure_power', 'watts');
    this.registerThresholdCards('grid_power', 'measure_power', 'watts');
    this.registerThresholdCards('load_power', 'measure_power.load', 'watts');
    this.registerThresholdCards(
      'generator_power',
      'measure_power.generator',
      'watts',
    );
    this.registerThresholdCards('battery_power', 'measure_power', 'watts');
    this.registerThresholdCards('grid_buy_rate', 'grid_buy_rate', 'rate');
    this.registerThresholdCards('grid_sell_rate', 'grid_sell_rate', 'rate');

    // Vehicle sensor threshold cards: same pattern, Vehicle-only.
    this.registerThresholdCards(
      'range_remaining',
      'measure_distance.range',
      'kilometers',
    );
    this.registerThresholdCards(
      'time_to_full_charge',
      'time_to_full_charge',
      'minutes',
    );
    this.registerThresholdCards(
      'outside_temperature',
      'measure_temperature.outside',
      'degrees',
    );

    // Route/ETA threshold cards: same pattern, Vehicle-only.
    this.registerThresholdCards(
      'minutes_to_arrival',
      'minutes_to_arrival',
      'minutes',
    );
    this.registerThresholdCards(
      'distance_to_arrival',
      'measure_distance.arrival',
      'kilometers',
    );
    this.registerThresholdCards(
      'route_traffic_delay',
      'route_traffic_delay',
      'minutes',
    );
    this.registerThresholdCards(
      'energy_at_arrival',
      'measure_battery.arrival',
      'percentage',
    );

    this.log('Flow card handlers registered');
  }

  /**
   * Registers the run listener deciding whether a started trigger card runs a
   * given Flow. `matches` checks the card's own arguments; without it, every
   * Flow for the device runs. The state comes from
   * TeslemetryDevice.triggerFlow().
   */
  private registerTrigger<Args extends { device?: TeslemetryDevice }, State>(
    cardId: string,
    matches: (args: Args, state: State) => Promise<boolean> = async () => true,
  ): void {
    if (!isAppWideTrigger(cardId)) {
      this.homey.flow.getDeviceTriggerCard(cardId).registerRunListener(matches);
      return;
    }
    this.homey.flow
      .getTriggerCard(cardId)
      .registerRunListener(
        async (args: Args, state: State & { device: TeslemetryDevice }) =>
          args.device === state.device && matches(args, state),
      );
  }

  /**
   * Registers the <prefix>_above/<prefix>_below trigger cards and the
   * <prefix> condition card for a numeric capability, using the same
   * crossing-check pattern as battery_below: the device fires the trigger
   * on every real value change with {previous,current} state, and this
   * listener decides whether *that* flow's own threshold argument was
   * actually crossed.
   */
  private registerThresholdCards(
    cardPrefix: string,
    capability: string,
    argName: string,
  ): void {
    type ThresholdArgs = {
      device?: SolarDevice | GatewayDevice | PowerwallDevice | VehicleDevice;
      [key: string]: unknown;
    };

    this.registerTrigger(`${cardPrefix}_above`, async (
      args: ThresholdArgs,
      state: { previous: number; current: number },
    ) => {
      if (!args.device) return false;
      const threshold = args[argName] as number;
      return state.previous <= threshold && state.current > threshold;
    });

    this.registerTrigger(`${cardPrefix}_below`, async (
      args: ThresholdArgs,
      state: { previous: number; current: number },
    ) => {
      if (!args.device) return false;
      const threshold = args[argName] as number;
      return state.previous >= threshold && state.current < threshold;
    });

    this.homey.flow
      .getConditionCard(cardPrefix)
      .registerRunListener(async (args: ThresholdArgs) => {
        if (!args.device) return false;
        // A cleared (null) value must fail closed - `null >= 0` is true in JS.
        const value = args.device.getCapabilityValue(capability);
        if (typeof value !== 'number' || !Number.isFinite(value)) {
          return false;
        }
        return value >= (args[argName] as number);
      });
  }

  /**
   * Ensures teslemetry/products reflect a fully-built Products generation.
   * Single-flight and generation-safe: every call - concurrent or
   * sequential, from onInit, a token refresh, driver pairing, or the
   * startup retry timer - chains onto the same promise, so two builds can
   * never run at once and no caller can ever observe a half-built or
   * already-superseded generation. `forceRebuild` (a saved-token change)
   * always builds a fresh generation even if the current one is `ready`;
   * otherwise an already-ready generation is left alone.
   * @throws Error if this attempt's build fails (no token, or the build
   * itself failed) - callers decide whether that's fatal or retryable.
   */
  private initializeTeslemetry(forceRebuild = false): Promise<void> {
    // A forced rebuild that hasn't started yet will already pick up whatever
    // made this caller ask for one, so a burst of credential changes builds a
    // single generation instead of one per change. Cleared as that rebuild
    // starts, so a change arriving mid-build still gets its own.
    if (forceRebuild && this.queuedForcedRebuild) return this.queuedForcedRebuild;

    // While this one holds the slot no later forced rebuild can queue behind
    // it, so releasing the slot here can only ever release this rebuild's own.
    let holdsQueuedSlot = forceRebuild;
    const run = async () => {
      if (holdsQueuedSlot) {
        holdsQueuedSlot = false;
        this.queuedForcedRebuild = undefined;
      }
      if (this.shuttingDown) return;
      if (!forceRebuild && this.ready) return;
      this.initializing = true;
      try {
        await this.doInitialize();
      } finally {
        this.initializing = false;
      }
    };
    const queued = this.initChain.then(run, run);
    this.initChain = queued;
    if (forceRebuild) this.queuedForcedRebuild = queued;
    return queued;
  }

  /**
   * Builds one Products generation into local variables, attaches its
   * stream handlers to that local instance, and only touches
   * `this.teslemetry`/`this.products` after the build fully succeeds - so a
   * failed build never leaves those fields half-updated, and no code path
   * can observe an SDK instance whose Products came from a different
   * instance. The previous generation's stream (if any) is closed only
   * after the new one is live, so there's no gap with no active stream at
   * all during a token-refresh rebuild.
   */
  private async doInitialize(): Promise<void> {
    if (!this.oauth.hasValidToken()) {
      throw new Error('No OAuth2 token available. User needs to authenticate.');
    }

    const baseGeneration = this.generation;
    this.log('Initializing Teslemetry...');

    const sdk = new Teslemetry(this.oauth.getAccessToken, {
      logger: this.logger,
      stream: {
        cache: true,
        topics: SSE_TOPICS,
      },
    });

    let products: Products;
    try {
      products = await sdk.createProducts();
    } catch (error) {
      sdk.sse.close();
      // A token-fetch failure is already a translated Error (the OAuth2
      // client's own handleApiError); a metadata failure (402
      // subscription_required) is the SDK's raw error body - every caller
      // (startup, pairing, logs) gets a coded Error either way.
      throw toError(error, (key) => this.homey.__(key));
    }

    if (this.shuttingDown || this.generation !== baseGeneration || !this.oauth.hasValidToken()) {
      sdk.sse.close();
      return;
    }

    const generation = baseGeneration + 1;
    this.attachStreamHandlers(sdk, generation);

    const oldSdk = this.teslemetry;
    this.generation = generation;
    this.cancelAllProductStaleChecks();
    this.teslemetry = sdk;
    this.products = products;
    this.ready = true;
    this.generationReadyAt = Date.now();
    this.cancelSilenceSweep();
    this.scheduleSilenceSweep(generation);
    this.subscriptionRequired = false;
    this.startupRetryAttempt = 0;
    if (this.startupRetryTimer !== undefined) {
      this.homey.clearTimeout(this.startupRetryTimer);
      this.startupRetryTimer = undefined;
    }

    sdk.sse.connect();
    if (oldSdk && oldSdk !== sdk) {
      oldSdk.sse.close();
    }

    const vehicleCount = Object.keys(products.vehicles).length;
    const energyCount = Object.keys(products.energySites).length;
    this.log(
      `Teslemetry initialized successfully! Found ${vehicleCount} vehicles and ${energyCount} energy sites. (generation ${generation})`,
    );

    // A no-op on first boot (no devices are paired yet at this point in
    // startup); load-bearing whenever this is a rebuild of an already
    // running app (token refresh, or a lazy re-init after teardown) or the
    // startup retry recovering from a transient failure - see
    // rebindAllDeviceProducts().
    this.rebindAllDeviceProducts();
  }

  /**
   * Attaches this generation's stream event handlers to its own local `sdk`
   * instance. Every handler checks `generation !== this.generation` first so
   * a straggler event from an already-superseded/closed generation can't
   * mutate current freshness/availability state.
   */
  private attachStreamHandlers(sdk: Teslemetry, generation: number): void {
    for (const event of SSE_DATA_EVENTS) {
      sdk.sse.on(event, (payload: ProductEventPayload) =>
        this.handleGenuineStreamEvent(generation, payload),
      );
    }
    sdk.sse.on('disconnect', () => this.handleStreamDisconnect(generation));
    sdk.sse.on('stream_error', (event) =>
      this.handleStreamError(generation, event).catch(this.error),
    );
    sdk.sse.on('auth_failure', () => {
      if (generation !== this.generation) return;
      this.stopSseAndSurfaceReauth();
    });
  }

  /**
   * A failed build (boot, the startup retry, or a new grant's rebuild). A
   * lapsed subscription is the one account-level cause no device can name
   * for itself, so it's surfaced on every device before retrying.
   */
  private handleInitializeFailure(error: Error & { code?: string }): void {
    this.log(error.message);
    if (error.code === 'subscription_required') this.markSubscriptionRequired();
    this.scheduleStartupRetry();
  }

  /**
   * A transient startup/rebuild failure must not strand every device for
   * the lifetime of the process. Retries with bounded exponential backoff
   * (a lapsed subscription at a slow fixed interval instead, so a renewal
   * still recovers); a successful doInitialize() cancels this on its own.
   * Does not schedule without a valid token - that's an auth problem the
   * OAuth pairing/repair flow must resolve, not a timer.
   */
  private scheduleStartupRetry(): void {
    if (this.startupRetryTimer !== undefined) return;
    if (!this.oauth.hasValidToken()) return;

    const delay = this.subscriptionRequired
      ? TeslemetryApp.SUBSCRIPTION_RETRY_MS
      : Math.min(
        TeslemetryApp.STARTUP_RETRY_BASE_MS * 2 ** this.startupRetryAttempt,
        TeslemetryApp.STARTUP_RETRY_MAX_MS,
      );
    this.startupRetryAttempt++;
    this.log(
      `Retrying Teslemetry startup in ${Math.round(delay / 1000)}s (attempt ${this.startupRetryAttempt})`,
    );
    this.startupRetryTimer = this.homey.setTimeout(() => {
      this.startupRetryTimer = undefined;
      this.initializeTeslemetry().catch((error) => {
        this.handleInitializeFailure(error);
      });
    }, delay);
  }

  /**
   * Rebinds every already-paired device across every driver to the
   * `products` object that was just (re)built. Every device captures its
   * own site/vehicle reference and registers SSE listeners on it during its
   * own onInit(); recreating `this.products` here without this would leave
   * those devices listening on the old, now-dead per-product streams
   * forever - staying "available" while silently never receiving another
   * update again. See TeslemetryDevice.rebindProduct().
   */
  private rebindAllDeviceProducts(): void {
    this.forEachTeslemetryDevice((device) => device.rebindProduct());
  }

  /**
   * Starts (or restarts, with new credentials) a site's local Powerwall link
   * and rebinds the site's devices, so its Gateway and Solar devices move
   * onto the merged live_status too. Called by the Powerwall device.
   */
  public async enableLocalPowerwall(siteId: string, gateway: LocalGateway, keyPem: string): Promise<void> {
    const site = await LocalPowerwallSite.start(this, siteId, gateway, keyPem);
    this.localPowerwallSites ??= new Map();
    this.localPowerwallSites.get(siteId)?.stop();
    this.localPowerwallSites.set(siteId, site);
    this.rebindSiteDevices(siteId);
  }

  /** Stops a site's local Powerwall link and puts its devices back on the cloud stream. */
  public disableLocalPowerwall(siteId: string): void {
    const site = this.localPowerwallSites?.get(siteId);
    if (!site) return;
    site.stop();
    this.localPowerwallSites?.delete(siteId);
    this.rebindSiteDevices(siteId);
  }

  /**
   * A site's local link just read its gateway: the devices it feeds have
   * live data whatever the cloud stream is doing.
   */
  public handleLocalPowerwallRead(siteId: string): void {
    for (const device of this.getDevicesForProductKey(`site:${siteId}`)) {
      if (!device.isLocallyLive()) continue;
      device.clearAvailabilityReason('stream');
      device.clearProductSilence();
      if (!this.ready) device.clearAvailabilityReason('startup');
    }
  }

  /**
   * A site's local link stopped reading its gateway. With no Products
   * generation the devices bound to it alone have nothing left; otherwise
   * the cloud's own watchdogs take over.
   */
  public handleLocalPowerwallLost(siteId: string): void {
    if (this.ready) return;
    const { reason, message } = this.notReadyAvailability();
    for (const device of this.getDevicesForProductKey(`site:${siteId}`)) {
      device.markUnavailable(reason, message);
    }
  }

  /** Every device of the site, bound or not, so an unbound one can bind to the link. */
  private rebindSiteDevices(siteId: string): void {
    this.forEachTeslemetryDevice((device) => {
      if (device.getSiteId() === siteId) device.rebindProduct();
    });
  }

  private forEachTeslemetryDevice(callback: (device: TeslemetryDevice) => void): void {
    const drivers = Object.values(this.homey.drivers.getDrivers());
    for (const driver of drivers) {
      for (const device of driver.getDevices()) {
        if (device instanceof TeslemetryDevice) callback(device);
      }
    }
  }

  private getDevicesForProductKey(key: string): TeslemetryDevice[] {
    const matches: TeslemetryDevice[] = [];
    this.forEachTeslemetryDevice((device) => {
      if (device.getProductKey() === key) matches.push(device);
    });
    return matches;
  }

  /**
   * Clean up Teslemetry connection and resources. Bumps `generation`
   * unconditionally (even with no active teslemetry) so any already
   * in-flight/queued stream event from a just-closed SDK is recognized as
   * stale by attachStreamHandlers' generation check.
   */
  cleanup(): void {
    this.generation++;
    this.cancelAllProductStaleChecks();
    this.cancelSilenceSweep();
    this.lastProductEventAt.clear();
    this.silentProducts.clear();
    this.ready = false;
    if (this.teslemetry) {
      this.teslemetry.sse.close();
      this.teslemetry = undefined;
      this.products = undefined;
      this.log('Teslemetry connection cleaned up');
    }
  }

  /**
   * Get the current Teslemetry instance, initializing if needed. Errors
   * propagate to the caller (driver pairing flows already handle an
   * undefined/thrown result with their own user-facing message).
   */
  async getTeslemetry(): Promise<Teslemetry | undefined> {
    await this.initializeTeslemetry();
    return this.teslemetry;
  }

  /**
   * Get the current Products instance, initializing if needed.
   */
  async getProducts(): Promise<Products | undefined> {
    await this.initializeTeslemetry();
    return this.products;
  }

  /**
   * The Products instance from metadata requested for this call, so vehicle
   * pairing sees setup the user finished since the last build. It is a full
   * rebuild because a device binds to the published generation and its stream.
   * A build already in flight, as right after signing in, is joined instead.
   * @throws Error if the build fails, rather than answering with the old list.
   */
  async refreshProducts(): Promise<Products | undefined> {
    await (this.initializing ? this.initChain : this.initializeTeslemetry(true));
    return this.products;
  }

  /** Whether the current Products generation has been fully built and published. */
  isReady(): boolean {
    return this.ready;
  }

  /**
   * Why a device that found no ready Products generation to bind against is
   * unavailable: the account-level cause the user has to act on when there
   * is one, otherwise a build that is still in progress or retrying.
   */
  notReadyAvailability(): { reason: AvailabilityReason; message: string } {
    if (!this.oauth.hasValidToken()) {
      return { reason: 'auth', message: this.homey.__('error.account_disconnected') };
    }
    if (this.subscriptionRequired) {
      return { reason: 'auth', message: this.homey.__('error.subscription_required') };
    }
    return { reason: 'startup', message: this.homey.__('error.teslemetry_connecting') };
  }

  /**
   * Check if the app is properly configured with OAuth2
   */
  isConfigured(): boolean {
    return this.oauth.hasValidToken() && this.ready;
  }

  public handleApiError = (apiError: TeslemetryApiError | Error): never => {
    // A plain Error means a lower layer already logged and translated it;
    // JSON.stringify(Error) is "{}" (message/stack aren't enumerable), so
    // rethrow it as-is instead of re-wrapping it into a blank-message Error.
    if (apiError instanceof Error) {
      this.error(`API Error: ${apiError.name}: ${apiError.message}`, apiError.stack);
      throw apiError;
    }
    this.error('API Error:', JSON.stringify(apiError));
    const error = toError(apiError, (key) => this.homey.__(key));
    this.error(error.message);
    throw error;
  };

  /**
   * The product key ("vehicle:<vin>" / "site:<id>") a genuine SSE_DATA_EVENTS
   * payload belongs to, matching TeslemetryDevice.getProductKey()'s shape.
   */
  private productKeyForEvent(payload: ProductEventPayload): string | undefined {
    if (payload.vin) return `vehicle:${payload.vin}`;
    if (payload.site_id) return `site:${String(payload.site_id)}`;
    return undefined;
  }

  /**
   * Fires on every state/data/connectivity/live_status event from the
   * current generation's stream. A cached replay (`isCache`) is not
   * evidence of a live connection, only a genuine event is: it proves the
   * stream authenticated and is actively delivering data for that specific
   * product. This both cancels a pending stream-stale escalation and clears
   * that one device's own "stream"/"auth" unavailability reason. It never
   * touches devices for other products, and never blindly calls
   * setAvailable() - clearAvailabilityReason() is a no-op unless the
   * device's current reason matches.
   */
  private handleGenuineStreamEvent(
    generation: number,
    payload: ProductEventPayload,
  ): void {
    if (generation !== this.generation) return;
    if (payload.isCache) return;

    const key = this.productKeyForEvent(payload);
    if (!key) return;

    this.lastProductEventAt.set(key, Date.now());
    this.subscriptionRequired = false;
    this.cancelProductStaleCheck(key);
    if (this.silentProducts.delete(key)) {
      this.log(`Product silence: ${key} sent genuine data again (generation ${generation})`);
    }
    for (const device of this.getDevicesForProductKey(key)) {
      device.clearAvailabilityReason('stream');
      device.clearAvailabilityReason('auth');
      device.clearProductSilence();
    }
  }

  private scheduleSilenceSweep(generation: number): void {
    this.silenceSweepTimer = this.homey.setTimeout(() => {
      this.silenceSweepTimer = undefined;
      try {
        this.sweepSilentProducts(generation);
      } catch (error) {
        this.error('Product silence sweep failed:', error);
      }
      if (generation === this.generation && this.ready) this.scheduleSilenceSweep(generation);
    }, TeslemetryApp.SILENCE_SWEEP_MS);
  }

  private cancelSilenceSweep(): void {
    if (this.silenceSweepTimer === undefined) return;
    this.homey.clearTimeout(this.silenceSweepTimer);
    this.silenceSweepTimer = undefined;
  }

  /**
   * Hands every bound product with no genuine event past its threshold to
   * its devices' markProductSilent() - an energy site goes unavailable, a
   * vehicle shows a warning - and logs the transition once per silent
   * period. A product with no genuine event yet in this app run is measured
   * from when the current generation was published. The next genuine event
   * reverses it (handleGenuineStreamEvent).
   */
  private sweepSilentProducts(generation: number): void {
    if (generation !== this.generation || !this.ready) return;
    // A lapsed subscription is why data stopped; keep saying so.
    if (this.subscriptionRequired) return;
    const now = Date.now();
    const keys = new Set<string>();
    this.forEachTeslemetryDevice((device) => {
      const key = device.getProductKey();
      if (key !== undefined) keys.add(key);
    });
    for (const key of keys) {
      const lastEventAt = this.lastProductEventAt.get(key) ?? this.generationReadyAt;
      const threshold = key.startsWith('vehicle:')
        ? TeslemetryApp.VEHICLE_SILENCE_MS
        : TeslemetryApp.SITE_SILENCE_MS;
      if (now - lastEventAt < threshold) continue;
      // A dropped stream is the disconnect watchdog's to report.
      if (this.productStaleTimers.has(key)) continue;
      if (!this.silentProducts.has(key)) {
        this.silentProducts.add(key);
        this.log(
          `Product silence: ${key} has sent no genuine data for ${now - lastEventAt}ms (threshold ${threshold}ms, generation ${generation})`,
        );
      }
      for (const device of this.getDevicesForProductKey(key)) {
        if (!device.isLocallyLive()) device.markProductSilent(lastEventAt);
      }
    }
  }

  /**
   * Fires on every failed/dropped connection attempt (the SDK emits this
   * before every reconnect retry, auth or not). Starts the stale-check grace
   * period if one isn't already running; a genuine event or a full teardown
   * cancels it. Doesn't itself mark anything unavailable - see
   * markStreamStale().
   */
  private handleStreamDisconnect(generation: number): void {
    if (generation !== this.generation) return;
    this.forEachTeslemetryDevice((device) => {
      const key = device.getProductKey();
      if (key !== undefined) this.scheduleProductStaleCheck(generation, key);
    });
  }

  private scheduleProductStaleCheck(generation: number, key: string): void {
    if (this.productStaleTimers.has(key)) return;
    const timer = this.homey.setTimeout(() => {
      this.productStaleTimers.delete(key);
      this.markProductStale(generation, key);
    }, TeslemetryApp.STREAM_STALE_GRACE_MS);
    this.productStaleTimers.set(key, timer);
  }

  private cancelProductStaleCheck(key: string): void {
    const timer = this.productStaleTimers.get(key);
    if (timer === undefined) return;
    this.homey.clearTimeout(timer);
    this.productStaleTimers.delete(key);
  }

  private cancelAllProductStaleChecks(): void {
    for (const timer of this.productStaleTimers.values()) {
      this.homey.clearTimeout(timer);
    }
    this.productStaleTimers.clear();
  }

  private markProductStale(generation: number, key: string): void {
    if (generation !== this.generation) return;
    // A lapsed subscription is why the stream is down; keep saying so.
    if (this.subscriptionRequired) return;
    const lastEventAt = this.lastProductEventAt.get(key);
    const lastEventAge = lastEventAt === undefined ? 'never' : `${Date.now() - lastEventAt}ms`;
    this.log(
      `Stream freshness watchdog: ${key} has no genuine data after ${TeslemetryApp.STREAM_STALE_GRACE_MS}ms grace period; last event age ${lastEventAge} (generation ${generation})`,
    );
    const message = this.homey.__('error.stream_disconnected');
    for (const device of this.getDevicesForProductKey(key)) {
      device.markStreamStale(message);
    }
  }

  /**
   * Called on every SSE reconnect failure. The stream itself owns backoff,
   * auth-failure classification, and the stop-loss policy (see
   * `auth_failure` in attachStreamHandlers). The app has no hook to bound the
   * backoff, so change it upstream in @teslemetry/api. What's left for the app:
   * name an account-level cause (no token left, a lapsed subscription) on every
   * device, and give the stream's single same-attempt auth retry a token
   * that's actually fresh, covering a token that was revoked early enough
   * that our proactive expiry-based refresh wouldn't have caught it.
   */
  private async handleStreamError(
    generation: number,
    event: TeslemetryStreamErrorEvent,
  ): Promise<void> {
    if (generation !== this.generation) return;
    this.log(
      `SSE stream error (generation ${generation}, retry ${event.retries}, status ${event.status ?? 'n/a'}): ${event.error instanceof Error ? event.error.message : String(event.error)}`,
    );
    // Checked before the status: a token cleared while the SDK prepared its
    // own request fails that attempt with no HTTP status at all.
    if (!this.oauth.hasValidToken()) {
      this.stopSseAndSurfaceReauth();
      return;
    }
    if (event.status === 402) {
      this.markSubscriptionRequired();
      return;
    }
    if (event.status !== 401 && event.status !== 403) return;

    this.log('SSE auth failure; forcing a token refresh before the SDK retries');
    await this.oauth.refreshToken().catch((refreshError) => {
      this.error('Token refresh after SSE auth failure failed:', refreshError);
    });
    if (generation !== this.generation) return; // superseded while refreshing
    if (!this.oauth.hasValidToken()) {
      // refreshToken() already determined the refresh token itself is
      // dead and cleared it - no need to wait for the SDK's own second
      // consecutive auth failure to surface reauth.
      this.stopSseAndSurfaceReauth();
    }
  }

  private stopSseAndSurfaceReauth(): void {
    this.teardownCredentials(this.homey.__('error.invalid_refresh_token'));
  }

  /**
   * The subscription lapsed (402 from /api/metadata or /sse): every device
   * says so under the "auth" reason, so only its own product's genuine data
   * after a renewal clears it. The stream keeps retrying on its own backoff
   * and a failed build on scheduleStartupRetry()'s slow interval.
   */
  private markSubscriptionRequired(): void {
    this.subscriptionRequired = true;
    const message = this.homey.__('error.subscription_required');
    this.forEachTeslemetryDevice((device) => device.markUnavailable('auth', message));
  }

  /**
   * The single teardown path for every credential-removal event: the
   * terminal SSE auth_failure above, a refresh token the server rejected
   * (TeslemetryOAuth2Client.onCredentialsRejected), and the manual
   * Disconnect action (api.ts, via disconnectAccount()). Closes the stream,
   * clears the token, unbinds every device (stopping its REST polling and
   * timers), and marks every device unavailable with the "auth" reason - no
   * later unrelated event (a stray reconnect, a different device's data) can
   * declare them healthy again; only that specific device's own genuine
   * post-reauth data event can (handleGenuineStreamEvent).
   */
  private teardownCredentials(message: string): void {
    this.cleanup();
    if (this.oauth.hasValidToken()) this.oauth.clearToken();
    if (this.startupRetryTimer !== undefined) {
      this.homey.clearTimeout(this.startupRetryTimer);
      this.startupRetryTimer = undefined;
    }
    this.startupRetryAttempt = 0;
    this.forEachTeslemetryDevice((device) => {
      device.unbindProduct();
      device.markUnavailable('auth', message);
    });
  }

  /** Called by api.ts's manual Disconnect action. */
  public disconnectAccount(): void {
    this.teardownCredentials(this.homey.__('error.account_disconnected'));
  }
}
