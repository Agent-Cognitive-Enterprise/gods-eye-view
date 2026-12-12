/**
 * Fork: submarine cable lines are 2.5 px, the width the user chose, where
 * upstream draws 2 px. Kept here so upstream can rework
 * src/layers/submarineCables/rendering.js freely: that file only reads this
 * value. Keep the lines solid with no outline: an outlined line draws by its
 * own material, outside the draw port's batches, and the bundled cables come
 * in 534 colours (the cost the fork's 11-05 lag fix removed).
 */
export const FORK_CABLE_WIDTH_PX = 2.5;
