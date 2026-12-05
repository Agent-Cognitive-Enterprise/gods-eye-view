/** Fork: panels that stay open side by side; each is read beside the other. */
const PANEL_COMPANIONS = Object.freeze({
  'intel-feeds-panel': 'fast-intel-panel',
  'fast-intel-panel': 'intel-feeds-panel',
});

/**
 * Fork: panels docked at the foot of their side (LIVE TV). The one-panel rule
 * never closes them and opening one closes nothing; the other open panel
 * shares the height above it (src/ui/leftPanelRail.js).
 */
const DOCKED_PANELS = Object.freeze(new Set(['live-tv-panel']));

/**
 * Fork: the right rail's panel that the one-panel rule keeps open when no
 * panel was just opened or holds focus (the AUTOPILOT queue and overview).
 */
export const FORK_DEFAULT_OWNER_ID = 'intel-panel';

/** @param {string} id Panel id. */
export const isDockedPanel = (id) => DOCKED_PANELS.has(id);

/**
 * Whether two panels may stay open together despite the one-panel rule.
 * @param {string} first Panel id.
 * @param {string} second Panel id.
 */
export const arePanelCompanions = (first, second) =>
  PANEL_COMPANIONS[first] === second;

/**
 * Keep one side panel open on desktop, and on phones put back the collapse
 * this applied, since a sheet shows several panels at once. The owner is the
 * most recently opened panel, then the one holding keyboard focus, then the
 * first. `accordion-collapsed` marks the collapse as presentation only, so
 * saved and shared preferences still report the panel as the user left it.
 * @param {object} options
 * @param {HTMLElement[]} options.panels The side's laid-out panels.
 * @param {boolean} options.enabled Whether the one-panel rule applies.
 * @param {string} [options.preferredPanelId] Most recently opened panel.
 * @param {Document} [options.documentRef] Document supplying keyboard focus.
 * @param {Function} options.onCollapse Present a panel's collapse:
 *   `(panel, {collapsed, auto})`.
 */
export function settleSideAccordion({
  panels,
  enabled,
  preferredPanelId,
  documentRef,
  onCollapse,
}) {
  if (!enabled) {
    for (const panel of panels) {
      if (!panel.classList.contains('accordion-collapsed')) continue;
      onCollapse(panel, { collapsed: false, auto: null });
    }
    return;
  }
  const expanded = panels.filter(
    (panel) =>
      !panel.classList.contains('collapsed') && !isDockedPanel(panel.id),
  );
  if (!expanded.length) return;
  const owner =
    expanded.find((panel) => panel.id === preferredPanelId) ||
    expanded.find((panel) => panel.contains(documentRef?.activeElement)) ||
    // Fork: with no panel just opened or focused, AUTOPILOT keeps the right
    // rail rather than the top panel (CONTEXT, open by default since v0.4.0).
    expanded.find((panel) => panel.id === FORK_DEFAULT_OWNER_ID) ||
    expanded[0];
  for (const panel of expanded) {
    if (panel === owner || arePanelCompanions(panel.id, owner.id)) continue;
    onCollapse(panel, { collapsed: true, auto: 'accordion' });
  }
}
