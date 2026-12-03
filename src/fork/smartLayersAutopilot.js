// Fork: upstream's Smart Layers switches layers on and off after each camera
// stop, by height. Autopilot moves the camera on its own, landing on an event
// and climbing away again, so Smart Layers would flip flights, vessels, transit
// and other layers at every event. While Autopilot is on (flying or held on an
// event), Smart Layers holds still, as it does for the opening, the cockpit and
// scene playback. Autopilot marks the page's root element with
// `gev-autopilot-on` for exactly that time (src/ui/intelConsole.js), and Smart
// Layers already re-checks its pause whenever that element's classes change
// (observeCoreSmartLayersPause in src/app/smartLayersPause.js).

/** The root class Autopilot holds while it is on. */
export const AUTOPILOT_ON_CLASS = 'gev-autopilot-on';

/**
 * Whether Autopilot is on in `doc`.
 * @param {Document | null | undefined} doc
 */
export function autopilotIsOn(doc = globalThis.document) {
  return Boolean(doc?.documentElement?.classList?.contains(AUTOPILOT_ON_CLASS));
}

/**
 * The `smartLayers` option for createApplicationTools with the Autopilot hold
 * added. `false` (Smart Layers not built) stays `false`. A host object is
 * kept whole, behind a thin object that inherits from it, so its methods and
 * getters (own or inherited) still answer, and its own `paused` still pauses.
 * @param {false | object | undefined} smartLayers
 * @param {() => Document | null | undefined} [docOf]
 */
export function withAutopilotHold(
  smartLayers,
  docOf = () => globalThis.document,
) {
  if (smartLayers === false) return false;
  const host =
    smartLayers && typeof smartLayers === 'object' ? smartLayers : {};
  const held = Object.create(host);
  Object.defineProperty(held, 'paused', {
    value: () => autopilotIsOn(docOf()) || Boolean(host.paused?.()),
    enumerable: true,
  });
  return held;
}
