'use strict';

// Shared file: the same copy lives in com.gpm.tuya, com.gpm.moes, com.gpm.novadigital and
// homey.gpm.sonoff. Keep the copies byte-identical - change all four or none.

const { debug } = require('zigbee-clusters');

// zigbee-clusters' writeAttributes() resolves successfully even when the
// device rejects individual attributes - the per-attribute status array it
// sends back (SUCCESS / MALFORMED_COMMAND / UNSUPPORTED_ATTRIBUTE /
// INVALID_VALUE / etc, see zigbee-clusters/lib/Cluster.js writeAttributes
// command's `response.attributes`) is returned from the call but easy to
// never inspect, so a rejected write looks identical to a successful one
// in the logs.
//
// Use this instead of calling cluster.writeAttributes(...) directly whenever
// a rejection should actually show up in `homey app run` logs. Pass the device
// (for device.log / device.error) when calling from device.js code, or null
// when calling from inside a Cluster subclass method that has no device
// reference - it falls back to console.log / console.error.
//
// Accepted writes are logged too ("Write OK ..."), independent of ZCL_DEBUG,
// so a setting change is confirmed in the log without raw frame dumps. Per
// ZCL, an all-success response is a single SUCCESS record without attribute
// id - so "accepted" is every requested attribute that wasn't rejected.
async function writeAttributesVerbose(device, cluster, attributes) {
  const response = await cluster.writeAttributes(attributes);
  const endpointId = cluster._endpoint?._endpointId;
  const where = `${cluster.constructor.NAME}${typeof endpointId === 'number' ? ` ep${endpointId}` : ''}`;
  const log = typeof device?.log === 'function' ? device.log.bind(device) : console.log;
  const error = typeof device?.error === 'function' ? device.error.bind(device) : console.error;

  const rejectedIds = new Set();
  if (response && Array.isArray(response.attributes)) {
    for (const entry of response.attributes) {
      if (entry.status !== 'SUCCESS') {
        rejectedIds.add(entry.id);
        const attrName = Object.keys(cluster.constructor.attributes || {})
          .find((name) => cluster.constructor.attributes[name].id === entry.id) || `id_${entry.id}`;
        error(`Device REJECTED write to '${attrName}' on ${where}: ${entry.status}`);
      }
    }
  }

  const accepted = Object.entries(attributes)
    .filter(([name]) => !rejectedIds.has(cluster.constructor.attributes?.[name]?.id))
    .map(([name, value]) => `${name}=${Buffer.isBuffer(value) ? `0x${value.toString('hex')}` : value}`);
  if (accepted.length) log(`Write OK on ${where}: ${accepted.join(', ')}`);

  return response;
}

/**
 * Installs device.namedLog()/device.namedError() - NEW properties on the
 * instance, prefixed with the device's own name (e.g. "[Office
 * Power Supply]"), instead of relying on the SDK's [Device:<uuid>] prefix.
 *
 * Does NOT touch this.log/this.error: an earlier version tried to shadow
 * those directly and crashed every driver - confirmed on real hardware that
 * they're non-configurable on the instance (both a direct assignment and
 * Object.defineProperty throw). namedLog/namedError are plain new
 * properties, so there's no such restriction. Call once in onNodeInit, then
 * use this.namedLog(...)/this.namedError(...) instead of this.log(...)/
 * this.error(...) for lines you want prefixed.
 */
function installNamedLogging(device) {
  if (device._namedLoggingInstalled) return;
  device._namedLoggingInstalled = true;

  const originalLog = device.log.bind(device);
  const originalError = device.error.bind(device);

  device.namedLog = (...args) => originalLog(`[${device.getName()}]`, ...args);
  device.namedError = (...args) => originalError(`[${device.getName()}]`, ...args);
}

/**
 * The app's one debug switch: call it once from app.js, before any device initialises. When on,
 * zigbee-clusters dumps every frame and each Zigbee node logs its endpoints and clusters
 * (printNode) when it starts, so no device.js has to.
 *
 * Uses onMeshInit(): homey-zigbeedriver calls it on every device right before onNodeInit, with
 * zclNode ready, and its own version is empty (a leftover from homey-meshdriver). No driver here
 * overrides it. The gangs of a multi-gang node are sub devices of one node, printed only once.
 * @param {boolean} enabled - ZCL_DEBUG from lib/constants.js
 */
function setupZclDebug(enabled) {
  debug(enabled);
  if (!enabled) return;
  // Here, not at the top: it loads 'homey', and the cluster files that use this module do not need it.
  const { ZigBeeDevice } = require('homey-zigbeedriver');
  ZigBeeDevice.prototype.onMeshInit = function printNodeOnInit() {
    if (!this.isSubDevice()) this.printNode();
  };
}

module.exports = { writeAttributesVerbose, installNamedLogging, setupZclDebug };
