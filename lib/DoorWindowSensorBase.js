'use strict';

/**
 * @file DoorWindowSensorBase.js
 * @description Tuya TS0203 door & window sensor, shared by the CR2032 variant
 * (drivers/doorwindowsensor) and the 2x AAA variant (drivers/doorwindowsensor_2). The two
 * drivers differ only in fingerprints, images and battery type; each device.js just extends
 * this class.
 * Protocol: ZCL IAS Zone (cluster 0x0500), battery-powered. Zone type: contactSwitch.
 *
 * IAS Zone zoneStatus bitmap (ZCL spec 8.2.2.2.1.6):
 *   Bit 0 (0x0001) alarm1   -> alarm_contact (open = true)
 *   Bit 1 (0x0002) alarm2   -> logged only
 *   Bit 3 (0x0008) battery  -> logged only (the driver has measure_battery)
 *
 * Availability: lib/availability passive mode (passive handleFrame hook, 24 h timeout -
 * field-confirmed ~14 h overnight gaps between contact events are normal for this
 * device, not a fault; own tier, DOOR_SENSOR_HEARTBEAT_MS, not shared HEARTBEAT_SLOW_MS).
 * Any inbound Zigbee frame counts as activity, including:
 *   - Basic cluster reports (0x0000)
 *   - Identify cluster frames (0x0003)
 *   - IAS Zone status change notifications (0x0500)
 *   - battery percentage reports (Power Configuration 0x0001)
 *
 * Battery reporting is configured with minChange=1 so the device reports
 * periodically (up to maxInterval) and on small battery-level changes.
 * No active polling fallback: this is a sleepy end-device (Receive when idle:
 * false) that does not answer readAttributes while asleep - field-tested,
 * ~100% timeout rate during genuine idle stretches (only responds around real
 * wake events, e.g. a contact change or rejoin). Polling it was pure dead
 * Zigbee traffic/error noise with no working heartbeat benefit, so
 * availability instead relies on passive activity plus wake-triggered retries.
 *
 * Spontaneous battery reporting is unreliable under Homey, not a firmware
 * limitation: sniffing this same unit under a Tuya gateway, a Sonoff iHost
 * and a Zigbee2MQTT instance (3 independent captures) confirmed it sends
 * real spontaneous reports once its ZDO binding for Power Configuration
 * (0x0001) is established. iHost and Z2M (both zigbee-herdsman) do this
 * explicitly and identically - Bind Request, then configReport for
 * batteryPercentageRemaining AND batteryVoltage separately - before
 * touching reporting. Homey does not expose that step -
 * configureAttributeReporting() only sends the ZCL command (verified in
 * homey-zigbeedriver's source), never a binding. Binding-from-manifest
 * (`bindings: [1, 1280]`) runs once at pairing time, on Homey's closed
 * platform layer, with no retry if the device was asleep. Not actionable
 * from driver code - documented to avoid re-diagnosing.
 *
 * Enrollment:
 *   zoneEnrollResponse sent on every init (via IASZoneHelper).
 *   onZoneEnrollRequest handles re-enrollment after factory reset.
 *   IASZoneHelper.retryOnWake() re-attempts enrollment on later wake-ups
 *   (not only on a full network rejoin) - sleepy end-devices often reject
 *   the CIE write / miss the enroll response while asleep at app boot.
 *   Without a valid enroll response, some TS0203 units stop sending
 *   zoneStatusChangeNotification entirely - causing silent false-unavailable.
 */

const { ZigBeeDevice } = require('homey-zigbeedriver');
const { CLUSTER } = require('zigbee-clusters');
const availability = require('./availability');
const { TimeServerBoundCluster } = require('./TimeCluster');
const IASZoneHelper = require('./IASZoneHelper');
const { APP_VERSION, DOOR_SENSOR_HEARTBEAT_MS } = require('./constants');

// -----------------------------------------------------------------------------

const ENDPOINT_ID  = 1;
const IAS_ZONE_ID  = 1;

// IAS zoneStatus bitmask positions (ZCL spec 8.2.2.2.1.6)
const IAS_BIT_ALARM1   = 0x0001; // door/window open
const IAS_BIT_ALARM2   = 0x0002; // logged only
const IAS_BIT_BATTERY  = 0x0008; // low battery

// Battery reporting: keep a gentle periodic report and report on 1 raw-unit change.
// TS0203 availability is tracked from any inbound frame, not only battery reports.
const BATTERY_REPORT_MAX_INTERVAL_S = 14400; // 4 h
const BATTERY_REPORT_MIN_INTERVAL_S = 3600;  // 1 h
const BATTERY_REPORT_MIN_CHANGE = 1;

// -----------------------------------------------------------------------------

class DoorWindowSensorBase extends ZigBeeDevice {

  /** Driver name from the manifest, for the log lines. */
  get _driverName() {
    return this.driver?.manifest?.name?.en ?? 'Door & Window Sensor';
  }

  // --- Init --------------------------------------------------------------

  /**
   * @param {object} params
   * @param {import('zigbee-clusters').ZCLNode} params.zclNode
   */
  async onNodeInit({ zclNode }) {
    this.log(`${this._driverName} v${APP_VERSION} - init`);
    // The node's address next to the device id of every log line: ties a Zigbee frame, a sniffer
    // capture or a binding error to the device it came from.
    this.log(`[Node] ieee=${this.node?.ieeeAddress ?? '-'}`);

    // alarm_battery was dropped: Homey's guidelines allow measure_battery or alarm_battery, never
    // both. Devices paired before keep it until removed here.
    if (this.hasCapability('alarm_battery'))
      await this.removeCapability('alarm_battery').catch(err => this.error('removeCapability alarm_battery:', err));
    this._zclNode = zclNode;
    this._batteryReportingConfigured = false;
    this._batteryReportingConfiguring = false;
    this._lastBatteryReportingAttemptTs = 0;

    if (!this.hasCapability('is_availability'))
      await this.addCapability('is_availability')
        .catch(err => this.error('addCapability is_availability:', err));

    this._availability = await availability.install(this, { timeout: DOOR_SENSOR_HEARTBEAT_MS });

    this._bindTimeServerCluster(zclNode);
    await this._setupIASZone(zclNode);
    await this._setupBatteryReporting(zclNode);

    await this.ready();
    this.log(`${this._driverName} - ready`);
  }

  // --- IAS Zone ----------------------------------------------------------

  /**
   * Configure IAS Zone cluster: enroll, listen for status changes, write CIE Address.
   * @param {import('zigbee-clusters').ZCLNode} zclNode
   */
  async _setupIASZone(zclNode) {
    this._iasHelper = new IASZoneHelper(this, {
      endpointId: ENDPOINT_ID,
      zoneId: IAS_ZONE_ID,
      configureCieAddress: true,
      onActivity: source => {
        this._notifyAvailability(source);
        this._retryBatteryReportingOnWake(source);
      },
      onStatus: zoneStatus => this._applyZoneStatus(zoneStatus),
    });

    this._iasZone = await this._iasHelper.init(zclNode);
  }

  // --- Battery -----------------------------------------------------------

  /**
   * Listen for battery percentage reports and configure periodic reporting.
   * minChange=1 keeps the reporting gentle while still giving us a periodic
   * heartbeat when the device accepts the configuration.
   * @param {import('zigbee-clusters').ZCLNode} zclNode
   */
  async _setupBatteryReporting(zclNode) {
    const powerConfiguration = zclNode.endpoints[ENDPOINT_ID].clusters.powerConfiguration;
    if (!powerConfiguration) {
      this.log('[Battery] Power Configuration cluster missing on endpoint 1');
      return;
    }
    this._powerConfiguration = powerConfiguration;
    this._absorbLateGlobalResponses(powerConfiguration);

    this._onBatteryPercentage ??= value => {
      this._applyBatteryPercentage(value, 'battery');
    };
    powerConfiguration.removeListener('attr.batteryPercentageRemaining', this._onBatteryPercentage);
    powerConfiguration.on('attr.batteryPercentageRemaining', this._onBatteryPercentage);

    if (!this.isFirstInit()) {
      this.log('[Battery] Initial read/reporting deferred until wake');
      return;
    }

    try {
      const attrs = await powerConfiguration.readAttributes(['batteryPercentageRemaining']);
      if (attrs.batteryPercentageRemaining !== undefined) {
        this._applyBatteryPercentage(attrs.batteryPercentageRemaining, 'battery-read');
      }
    } catch (err) {
      this.log('[Battery] Could not read initial battery percentage (non-fatal):', err.message);
    }

    await this._configureBatteryReporting('init');
  }

  /**
   * Configure periodic battery reporting. Sleepy TS0203 devices often reject
   * this at app boot because they are already asleep, so IAS wakeups retry it.
   * @param {string} source
   */
  async _configureBatteryReporting(source) {
    if (this._batteryReportingConfigured || this._batteryReportingConfiguring) return;

    this._batteryReportingConfiguring = true;
    this._lastBatteryReportingAttemptTs = Date.now();
    try {
      await this.configureAttributeReporting([{
        endpointId:    ENDPOINT_ID,
        cluster:       CLUSTER.POWER_CONFIGURATION,
        attributeName: 'batteryPercentageRemaining',
        minInterval:   BATTERY_REPORT_MIN_INTERVAL_S,
        maxInterval:   BATTERY_REPORT_MAX_INTERVAL_S,
        minChange:     BATTERY_REPORT_MIN_CHANGE,
      }]);
      this._batteryReportingConfigured = true;
      this.log(`[Battery] Reporting configured (${source})`);
    } catch (err) {
      this.log(`Battery reporting config failed (${source}, non-fatal):`, err.message);
    } finally {
      this._batteryReportingConfiguring = false;
    }
  }

  // --- Zone status -------------------------------------------------------

  /**
   * Parse IAS zoneStatus bitmap and update capabilities.
   * Open is alarm 1 only, as in zigbee-herdsman-converters (TS0203): on a sensor with a single
   * alarm the alarm 2 bit can be stuck or random. It is still logged.
   * @param {number|Buffer|object} zoneStatus
   */
  _applyZoneStatus(zoneStatus) {
    const bitmap = IASZoneHelper.toUint16(zoneStatus);
    const open = !!(bitmap & IAS_BIT_ALARM1);
    const alarm2 = !!(bitmap & IAS_BIT_ALARM2);
    const batteryLow = !!(bitmap & IAS_BIT_BATTERY);

    this.log(`[IAS] open=${open} (alarm2=${alarm2}) batteryLow=${batteryLow} (0x${bitmap.toString(16).padStart(4, '0')})`);

    this._setCapSafe('alarm_contact', open);
  }

  // --- Availability ------------------------------------------------------

  onEndDeviceAnnounce() {
    this.log('Device rejoined network (End Device Announce)');
    this._notifyAvailability('rejoin');
    this._iasHelper?.retryOnWake('rejoin').catch(() => {});
    this._retryBatteryReportingOnWake('end-device-announce');
  }

  async onBecameAvailable() {
    this.log('Device became available');
  }

  async onBecameUnavailable(reason) {
    this.log(`Device became unavailable (${reason})`);
  }

  // --- Helpers -----------------------------------------------------------

  /**
   * Set capability only when value changes; silently skip missing capabilities.
   * @param {string} capability
   * @param {*} value
   */
  _setCapSafe(capability, value) {
    if (!this.hasCapability(capability)) return;
    if (this.getCapabilityValue(capability) === value) return;
    this.setCapabilityValue(capability, value)
      .catch(err => this.error(`Failed to set ${capability}:`, err.message));
  }

  /**
   * Convert ZCL batteryPercentageRemaining (0-200) to Homey percent (0-100).
   * 0xFF means "unknown" and is ignored.
   * @param {number} value
   * @param {string} source
   */
  _applyBatteryPercentage(value, source) {
    if (typeof value !== 'number' || value > 200) return;
    const percentage = Math.max(0, Math.min(100, Math.round(value / 2)));
    this._notifyAvailability(source);
    this.log(`[Battery] ${percentage}% (raw=${value})`);
    this._setCapSafe('measure_battery', percentage);
  }

  /**
   * Explicit activity marker for events that may not pass through handleFrame.
   * @param {string} source
   */
  _notifyAvailability(source) {
    this._availability?.notifyActivity?.(source).catch(() => {});
  }

  /**
   * Retry battery reporting when the sensor is known to be awake.
   * @param {string} source
   */
  _retryBatteryReportingOnWake(source) {
    if (this._batteryReportingConfigured || !this._zclNode) return;
    const now = Date.now();
    if ((now - this._lastBatteryReportingAttemptTs) < 60_000) return;
    this._configureBatteryReporting(`${source}-wake`).catch(err => {
      this.log(`Battery reporting retry failed (${source}, non-fatal):`, err.message);
    });
  }

  /**
   * Some sleepy TS0203 devices repeat global responses after the transaction
   * handler has already resolved or timed out. Absorb those late responses so
   * zigbee-clusters does not log unknown_command_received for successful battery
   * reads/reporting configuration.
   * @param {object} cluster
   */
  _absorbLateGlobalResponses(cluster) {
    if (!cluster || cluster._lateResponsesAbsorbed) return;
    cluster._lateResponsesAbsorbed = true;

    const noop = () => {};
    cluster['onReadAttributes.response'] = noop;
    cluster['onReadAttributesStructured.response'] = noop;
    cluster['onConfigureReporting.response'] = noop;
    cluster.onDefaultResponse = noop;
  }

  _bindTimeServerCluster(zclNode) {
    try {
      const endpoint = zclNode.endpoints[ENDPOINT_ID];
      if (!endpoint) return;
      endpoint.bind('time', new TimeServerBoundCluster({ getTimeZone: () => this.homey.clock.getTimezone() }));
      this.log('[Time] Silent bound cluster installed');
    } catch (err) {
      this.log('[Time] Silent bind skipped:', err.message);
    }
  }

  // --- Lifecycle ---------------------------------------------------------

  async onUninit() {
    this._iasHelper?.dispose();
    this._powerConfiguration?.removeListener?.('attr.batteryPercentageRemaining', this._onBatteryPercentage);
    await this._availability?.uninstall().catch(() => {});
  }

  onDeleted() {
    this._iasHelper?.dispose();
    this._powerConfiguration?.removeListener?.('attr.batteryPercentageRemaining', this._onBatteryPercentage);
    this._availability?.uninstall().catch(() => {});
    this.log(`${this._driverName} - removed`);
  }

}

module.exports = DoorWindowSensorBase;
