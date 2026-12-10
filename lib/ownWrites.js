'use strict';

/**
 * @file ownWrites.js
 * @description Tells a device's echo of a write made by this app from a report it sent by itself.
 *
 * Shared file: the same copy lives in com.gpm.tuya and com.gpm.novadigital. Keep the copies
 * byte-identical.
 *
 * Tuya switches and plugs report a config attribute back right after it is written. Several
 * settings saved together therefore look like the config dump of a power restore, and fired
 * device_rejoined; and the backlight ON echo, arriving before Homey stored the new setting, was
 * taken for a post-power-cut default and switched off again (both seen on a 3-gang, 2026-12-10).
 *
 * Only a report with the value just written counts as an echo. A real power restore stays
 * detectable even while a write is in flight, because the dump carries other attributes.
 */

// Echoes arrive 0.1-0.9 s after the write.
const ECHO_WINDOW_MS = 5000;

/** cluster -> Map(attribute name -> { value, at, echoed }) */
const writes = new WeakMap();

/** Call before writing `attributes` to `cluster`. */
function recordOwnWrite(cluster, attributes) {
  let byName = writes.get(cluster);
  if (!byName) writes.set(cluster, byName = new Map());
  const at = Date.now();
  for (const [name, value] of Object.entries(attributes)) byName.set(name, { value, at, echoed: false });
}

/** True when `value` is what this app wrote to the attribute within the echo window. */
function isOwnWriteEcho(cluster, name, value) {
  const write = cluster && writes.get(cluster)?.get(name);
  if (!write || write.value !== value || Date.now() - write.at > ECHO_WINDOW_MS) return false;
  write.echoed = true;
  return true;
}

/** True when the device already reported the last written value back (the write took effect). */
function wasWriteEchoed(cluster, name) {
  return writes.get(cluster)?.get(name)?.echoed === true;
}

module.exports = { recordOwnWrite, isOwnWriteEcho, wasWriteEchoed };
