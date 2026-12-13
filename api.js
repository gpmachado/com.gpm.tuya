'use strict';

/**
 * App Settings API.
 *
 * Only devices with an availability manager (lib/availability.js) are returned. Multi-gang drivers
 * install the manager on their main/EP1 device only, producing one row per
 * physical Zigbee node.
 *
 * getAvailabilitySetting/setAvailabilitySetting cover the app-wide on/off switch (see
 * lib/availability.js, "Global switch"). Turning it off also restores every
 * device that is currently unavailable. Same contract as com.gpm.sonoff.
 */
const { AVAILABILITY_ENABLED_SETTING_KEY } = require('./lib/constants');

module.exports = {
  async getMessageStats({ homey }) {
    const rowsByPhysicalDevice = new Map();
    const drivers = homey.drivers.getDrivers();
    const rejoinSince = homey.settings.get('rejoin_tracking_since') || null;

    for (const [driverId, driver] of Object.entries(drivers)) {
      for (const device of driver.getDevices()) {
        const manager = device._availability;
        if (!manager || typeof manager.getMessageStats !== 'function') continue;

        const data = device.getData?.() || {};
        const settings = device.getSettings?.() || {};
        // Only the node object has the IEEE address (getData() holds a token, no zb_* settings).
        const physicalId = device.node?.ieeeAddress || device.getId();
        const fullStats = manager.getMessageStats();
        const stats = {
          mode: fullStats.mode,
          currentHour: fullStats.currentHour,
          previousHour: fullStats.previousHour,
          last24h: fullStats.last24h,
          lastMessageAt: fullStats.lastMessageAt,
        };

        const row = {
          id: device.getId(),
          physicalId,
          endpoint: 1,
          name: device.getName(),
          zone: device.getZone?.()?.getName?.() || '',
          driverId,
          modelId: data.modelId || settings.zb_product_id || '',
          manufacturerName:
            data.manufacturerName || settings.zb_manufacturer_name || '',
          available: device.getAvailable(),
          stats,
          rejoinCount: device.getStoreValue?.('rejoin_count') ?? null,
          rejoinLastAt: device.getStoreValue?.('rejoin_last_at') ?? null,
          rejoinSince,
        };

        const existing = rowsByPhysicalDevice.get(physicalId);
        const isMain = !data.subDeviceId;
        if (!existing || (isMain && existing.isSubDevice)) {
          rowsByPhysicalDevice.set(physicalId, {
            ...row,
            isSubDevice: Boolean(data.subDeviceId),
          });
        }
      }
    }

    return Array.from(rowsByPhysicalDevice.values())
      .map(({ isSubDevice, ...row }) => row);
  },

  async resetMessageStats({ homey }) {
    const managers = new Set();
    const drivers = homey.drivers.getDrivers();

    for (const driver of Object.values(drivers)) {
      for (const device of driver.getDevices()) {
        const manager = device._availability;
        if (manager && typeof manager.resetMessageStats === 'function') {
          managers.add(manager);
        }
      }
    }

    const results = await Promise.allSettled(
      Array.from(managers, manager => manager.resetMessageStats()),
    );
    const failures = results.filter(result => result.status === 'rejected');

    if (failures.length > 0) {
      throw new Error(
        `Failed to reset ${failures.length} of ${results.length} statistics counters`,
      );
    }

    return { reset: results.length };
  },

  async resetRejoinStats({ homey }) {
    const drivers = homey.drivers.getDrivers();
    const writes = [];

    for (const driver of Object.values(drivers)) {
      for (const device of driver.getDevices()) {
        if (device.getStoreValue?.('rejoin_count') !== undefined) {
          writes.push(device.setStoreValue('rejoin_count', 0));
          writes.push(device.setStoreValue('rejoin_last_at', null));
        }
      }
    }

    await Promise.allSettled(writes);
    homey.settings.set('rejoin_tracking_since', Date.now());

    return { since: homey.settings.get('rejoin_tracking_since') };
  },

  async getAvailabilitySetting({ homey }) {
    return { enabled: homey.settings.get(AVAILABILITY_ENABLED_SETTING_KEY) !== false };
  },

  /**
   * body.enabled must be an actual boolean, so {"enabled":"false"} errors instead of being
   * read as truthy. The setting is persisted before any restore; a partial restore failure is
   * reported back as `restoreFailures` rather than thrown.
   */
  async setAvailabilitySetting({ homey, body }) {
    if (typeof body?.enabled !== 'boolean') {
      throw new Error('enabled must be a boolean');
    }
    const { enabled } = body;
    homey.settings.set(AVAILABILITY_ENABLED_SETTING_KEY, enabled);
    homey.log(`[Availability] Global switch turned ${enabled ? 'on' : 'off'}`);

    let restoreFailures = 0;
    if (!enabled) {
      const restores = [];
      for (const driver of Object.values(homey.drivers.getDrivers())) {
        for (const device of driver.getDevices()) {
          const manager = device._availability;
          if (manager && typeof manager.markAvailable === 'function' && !device.getAvailable()) {
            restores.push(manager.markAvailable());
          }
        }
      }
      if (restores.length > 0) {
        homey.log(`[Availability] Restoring ${restores.length} device(s) that were unavailable`);
      }
      const results = await Promise.allSettled(restores);
      restoreFailures = results.filter(result => result.status === 'rejected').length;
    }

    return { enabled, restoreFailures };
  },
};
