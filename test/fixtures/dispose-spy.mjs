/* global process */
// Preloaded with `node --import`: logs each Tracker.dispose call of the built proxy to DISPOSE_LOG.
import { appendFileSync } from "node:fs";
import { Tracker } from "../../.aoe-build/dist/interpreters/tracker.js";

const dispose = Tracker.prototype.dispose;
Tracker.prototype.dispose = function (...args) {
  appendFileSync(process.env.DISPOSE_LOG, "disposed\n");
  return dispose.apply(this, args);
};
