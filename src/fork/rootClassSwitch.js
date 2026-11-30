// Fork: a switch for a class on the page's root element, as upstream's
// src/ui/rail/rootClass.js keeps for its own classes (privately since its
// whole-project cleanup). Autopilot holds `gev-autopilot-on` and
// `gev-autopilot-paused` with it.
import { holdRootClass } from '../ui/rail/rootClass.js';

/**
 * Hold `name` on `doc`'s root element while `set(true)` was the last call.
 * @param {Document | null | undefined} doc
 * @param {string} name
 * @returns {{set: (on: boolean) => void, release: () => void}}
 */
export function rootClassSwitch(doc, name) {
  let release = null;
  const set = (on) => {
    if (on && !release) release = holdRootClass(doc, name);
    else if (!on && release) {
      release();
      release = null;
    }
  };
  return { set, release: () => set(false) };
}
