import Homey from "homey";

interface TriggerManifest {
  id: string;
  args?: Array<{ type: string; filter?: string }>;
}

/**
 * Trigger cards that take a device but name no driver_id in its filter.
 * Homey files these under the app, not the device, and never starts a Flow
 * for them through a device trigger card. They start only as app triggers,
 * which reach every Flow on the card, so the run listener has to match the
 * device each Flow names. A driver_id filter would let Homey do the matching,
 * but it changes the card's id and silences every Flow already saved on it.
 */
export function appWideTriggers(): TriggerManifest[] {
  const triggers: TriggerManifest[] = Homey.manifest.flow?.triggers ?? [];
  return triggers.filter(({ args }) => {
    const device = args?.find(({ type }) => type === "device");
    return (
      device !== undefined &&
      !new URLSearchParams(device.filter).has("driver_id")
    );
  });
}

export function isAppWideTrigger(cardId: string): boolean {
  return appWideTriggers().some(({ id }) => id === cardId);
}
