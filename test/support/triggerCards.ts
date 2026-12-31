import { readFileSync } from "node:fs";

const manifest = JSON.parse(
  readFileSync(new URL("../../app.json", import.meta.url), "utf8"),
);
const deviceFilters = new Map<string, string | undefined>(
  manifest.flow.triggers.map((card: any) => [
    card.id,
    card.args?.find((arg: any) => arg.type === "device")?.filter,
  ]),
);

/**
 * Homey's two trigger card lookups over one per-card stand-in whose
 * `trigger` takes (device, tokens, state). As counted on a Homey Pro, a
 * device trigger starts no Flow on a card whose device filter has no
 * driver_id; that card starts only as an app trigger, with the device in its
 * state.
 */
export default function triggerCards(card: (id: string) => any) {
  const appWide = (id: string) =>
    deviceFilters.has(id) && !/\bdriver_id=/.test(deviceFilters.get(id) ?? "");
  return {
    getDeviceTriggerCard: (id: string) =>
      appWide(id)
        ? { registerRunListener: () => {}, trigger: async () => {} }
        : card(id),
    getTriggerCard: (id: string) => {
      if (!appWide(id)) throw new Error(`${id} is a device trigger card`);
      const target = card(id);
      return {
        registerRunListener: (listener: unknown) =>
          target.registerRunListener(listener),
        trigger: (tokens: unknown, { device, ...state }: any) =>
          target.trigger(device, tokens, state),
      };
    },
  };
}
