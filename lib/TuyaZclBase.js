'use strict';

const { ZigBeeDevice } = require('homey-zigbeedriver');
const availability = require('./availability');
const { readAttrCatch } = require('./errorUtils');
const { getNodeDevices, updateSiblingNames } = require('./connectedDevices');
const { TimeServerBoundCluster } = require('./TimeCluster');
const { HEARTBEAT_FAST_MS } = require('./constants');

// LED re-enforce timing: first write 60-180 s after the trigger, then retries only on failure.
const RE_ENFORCE_FIRST_MS = 60_000;
const RE_ENFORCE_SPREAD_MS = 120_000;
const RE_ENFORCE_RETRY_MS = [120_000, 300_000];

/**
 * Shared base of the ZCL on/off devices (1-channel relay, power strip): Time server, availability,
 * Basic reads, the Tuya boot/rejoin signals, on/off with retry and the LED re-enforce after a
 * power restore. Switch-only behaviour lives in ZclMultiGangSwitch, the same file as in NovaDigital.
 * @extends ZigBeeDevice
 */
class TuyaZclBase extends ZigBeeDevice {

  // -- Sibling helpers ---------------------------------------------------------

  /** All Homey device instances sharing this physical Zigbee node. */
  _getNodeDevices() {
    return getNodeDevices(this);
  }

  _bindTimeServerCluster(zclNode) {
    for (const ep of Object.values(zclNode?.endpoints || {})) {
      try {
        ep.bind('time', new TimeServerBoundCluster({ getTimeZone: () => this.homey.clock.getTimezone() }));
      } catch { /* best-effort: only silences binding_unavailable logs */ }
    }
  }

  /**
   * Attach tuyaE000 boot/reconnect listener for power-restore detection.
   *
   * Tuya firmware reports inchingTime (0xD001) on every reconnect (power restore).
   * Since countdown is NOT implemented in Homey (flows are used instead), inchingTime
   * ONLY fires on device power restore - a reliable rejoin signal with zero false
   * positives in this deployment.
   *
   * The 30 s cooldown deduplicates bursts from the same rejoin event.
   *
   * Also suppresses inchingRemain (0xD002) noise (no handler needed).
   * Call on the main/single-gang device only (EP1 is the only endpoint with tuyaE000).
   */
  _attachTuyaBootListener(zclNode) {
    try {
      const cluster = zclNode.endpoints[1]?.clusters?.tuyaE000;
      if (!cluster) return;
      this.log('[Init] tuyaE000 boot listener attached');

      // Stable references so remove-then-add guards against duplicate
      // accumulation if onNodeInit runs again on a reused cluster object.
      this._onInchingTime ??= () => this._trackBootBurst('inchingTime');
      this._onInchingRemain ??= () => this._trackBootBurst('inchingRemain');
      // Per-gang inching list (0xD003): the device reports the full list on boot
      // (power-restore dump) and after any change. Decode and re-sync each gang's
      // settings to the device's actual state. setSettings() does NOT trigger
      // onSettings, so there is no write-back loop.
      this._onInchingList ??= (b64) => {
        this._trackBootBurst('inchingList');
        try {
          const TuyaE000Cluster = require('./TuyaE000Cluster');
          const list = TuyaE000Cluster.decodeInching(b64);
          this.log('[tuyaE000] inchingList ->', JSON.stringify(list));
          const devices = this._getNodeDevices();
          list.forEach(rec => {
            const dev = devices.find(d => d._endpoint === rec.gang);
            if (dev) dev.setSettings({
              inching_enabled: rec.enable,
              inching_time: rec.time,
            }).catch(() => {});
          });
        } catch (err) { this.error('[tuyaE000] inchingList decode failed:', err.message); }
      };

      cluster.removeListener('attr.inchingTime', this._onInchingTime);
      cluster.on('attr.inchingTime', this._onInchingTime);
      cluster.removeListener('attr.inchingRemain', this._onInchingRemain);
      cluster.on('attr.inchingRemain', this._onInchingRemain);
      cluster.removeListener('attr.inchingList', this._onInchingList);
      cluster.on('attr.inchingList', this._onInchingList);
    } catch { /* cluster without inching attributes: nothing to listen to */ }
  }

  // -- ZCL ON_OFF with retry ---------------------------------------------------

  /**
   * Checked after a failed on/off attempt. A lost response only surfaces after 10 s; resending the
   * old value then would undo a newer command.
   * @param {{value: boolean}} command - The command that failed
   * @returns {boolean} true when a newer command asks for the same state (nothing left to do)
   * @throws {Error} when a newer command asks for the opposite state: Homey stores the value of a
   *   command that resolves, so this one must not
   */
  _isReplacedOnOff(command) {
    if (this._onOffCommand === command) return false;
    this.log(`[${this._gangLabel}] ${command.value ? 'ON' : 'OFF'} retry dropped: a newer command replaced it`);
    if (this._onOffCommand.value === command.value) return true;
    throw new Error('Replaced by a newer command');
  }

  async _onCapabilityOnOff(value) {
    const cluster = this.zclNode.endpoints[this._endpoint].clusters.onOff;
    this.log(`[${this._gangLabel}] command: ${value ? 'ON' : 'OFF'}`);
    const command = this._onOffCommand = { value };
    let lastErr;
    for (let i = 0; i <= 2; i++) {
      try {
        if (value) await cluster.setOn();
        else await cluster.setOff();
        if (i > 0) this.log(`[${this._gangLabel}] retry succeeded on attempt ${i + 1}`);
        return;
      } catch (err) {
        lastErr = err;
        if (i < 2) {
          this.log(`[${this._gangLabel}] retry ${i + 1}/2...`);
          await new Promise(r => this.homey.setTimeout(r, 350));
        }
        if (this._isReplacedOnOff(command)) return;
      }
    }
    this.error(`[${this._gangLabel}] command failed after 3 attempts:`, lastErr.message);
    // Mark device unavailable immediately - don't wait for the watchdog timeout.
    // Delegate to the main sibling's availability manager so all gangs + flow cards update.
    if (lastErr.message && lastErr.message.includes('Could not reach device')) {
      this._markAllUnreachable();
    }
    // Homey stores the value of a command that resolves, and a flow would go on as if it worked.
    throw lastErr;
  }

  /**
   * Mark all sibling gangs unavailable through the main device's availability manager, the only
   * way to go unavailable (global switch, flow cards, is_availability). Sub-devices have no
   * _availability, so the main sibling is looked up. Without a manager (install failed) nothing
   * is marked: the device keeps no availability monitoring at all, as install() intends.
   */
  _markAllUnreachable() {
    try {
      const main = this._getNodeDevices().find(d => d._availability);
      main?._availability.markUnavailable('Device unreachable').catch(() => {});
    } catch (err) {
      this.error('[Availability] unreachable cascade error:', err.message);
    }
  }

  // -- Init helpers ------------------------------------------------------------

  /** Install passive availability (EP1 only, main device). Never throws: null on failure. */
  async _installAvailability() {
    this._availability = await availability.install(this, { timeout: HEARTBEAT_FAST_MS });
  }

  /**
   * Boot-burst detector for power-restore rejoin. Independent of the availability
   * window, so it catches outages SHORTER than the offline timeout (e.g. a 10-min
   * cut when the offline window is 20 min) - that's the whole point of the
   * device_rejoined trigger vs. availability_turned_on.
   *
   * A real power cut reboots the device, which then re-reports its full config -
   * several DISTINCT config attributes within ~2s (inching*, powerOnState,
   * backlight, childLock) plus optionally a ZDO announce. We fire only when 3+
   * DISTINCT sources arrive in the window. This rejects:
   *   - a bare ZDO announce (routing rejoin, no power cut) -> 1 source
   *   - periodic reporting / an active countdown (inchingTime + inchingRemain) ->
   *     2 sources (onOff is deliberately NOT a source, so a countdown firing the
   *     relay does not add a third).
   * Only the main/single device aggregates; _notifyRejoin cascades to siblings.
   * @param {string} source - distinct signal name
   */
  _trackBootBurst(source) {
    if (this._isMainDevice === false) return;        // sub-devices skip; main aggregates
    const now = Date.now();
    this._bootBurst = (this._bootBurst ?? []).filter(e => now - e.t < 2000);
    this._bootBurst.push({ t: now, source });
    const sources = [...new Set(this._bootBurst.map(e => e.source))];
    this.log(`[rejoin] boot-burst sources(${sources.length}): ${sources.join(', ')}`);
    if (sources.length >= 3) {
      this.log(`[rejoin] Power restore detected - triggering re-enforce`);
      this._notifyRejoin();                          // 30s cooldown dedup
    }
  }

  /**
   * Signal that this device rejoined the Zigbee network (called by _trackBootBurst
   * once a boot-dump burst is confirmed).
   * Guard: 30s cooldown de-duplicates the burst of reports in the same rejoin event.
   */
  _notifyRejoin() {
    const now = Date.now();
    if ((now - (this._lastRejoinTs ?? 0)) < 30_000) return; // burst cooldown
    this._lastRejoinTs = now;
    this.log(`[${this._gangLabel}] Power restore detected - re-enforcing settings`);
    this._scheduleReEnforceSettings('power-restore');
    this.onDeviceRejoin(0);  // gap duration unknown via this path
  }

  /**
   * Called by _notifyRejoin once a power-restore boot burst is confirmed.
   * Fires the device_rejoined flow trigger card for this device.
   * @param {number} gapMs - Gap in milliseconds since last frame (0 when unknown)
   */
  onDeviceRejoin(gapMs) {
    this.log(`[${this._gangLabel}] Device rejoined (gap ${Math.round(gapMs / 1000)}s)`);
    const RejoinManager = require('./RejoinManager');
    RejoinManager.triggerRejoin(this, gapMs);
  }

  /** Read basic cluster attributes (device info). */
  async _readBasicAttributes(zclNode) {
    await zclNode.endpoints[1].clusters.basic
      .readAttributes([
        'manufacturerName', 'zclVersion', 'appVersion',
        'modelId', 'powerSource', 'attributeReportingStatus',
      ])
      .catch(readAttrCatch(this, '[EP1] readAttributes basic'));
  }

  // -- Sibling name sync -------------------------------------------------------

  onRenamed(name) {
    this.log(`Device renamed to: ${name}`);
    this._updateSiblingNames();
  }

  async _updateSiblingNames() {
    await updateSiblingNames(this);
  }

  // -- Availability lifecycle --------------------------------------------------

  onEndDeviceAnnounce() {
    this.log(`[${this._gangLabel}] rejoined network (ZDO Device Announce)`);
    // Fire device_rejoined flow only from main/single-gang device.
    // Sub-devices of multi-gang switches (this._isMainDevice === false) are skipped
    // because RejoinManager.triggerRejoin already cascades to all siblings.
    if (this._isMainDevice !== false) {
      this._scheduleReEnforceSettings('device-announce');
      this._trackBootBurst('announce');
    }
    // Restore availability immediately on ZDO announce - the device just joined the network.
    // Without this, a plug that lost Zigbee has its polling stopped; if the reporting config
    // was also lost on rejoin (common on Tuya TS011F), no ZCL frames arrive to trigger the
    // handleFrame hook, and the device stays stuck as unavailable until an app restart.
    if (!this.getAvailable()) {
      this._availability?.markAvailable().catch(() => {});
    }
  }

  /**
   * Re-enforce backlight and indicator mode after power restore.
   * Called from onEndDeviceAnnounce, onBecameAvailable, the backlight report listener and
   * _notifyRejoin. The LED is cosmetic, so the first write waits until the mesh has settled
   * after a house-wide power return and is spread over 2 min so switches don't write at once.
   * Retries happen only when a write fails.
   */
  _scheduleReEnforceSettings(reason = 'power-restore') {
    if (this._isMainDevice === false) return;

    const backlightEnabled = this.getSetting('backlight_enabled');
    const indicatorMode = this.getSetting('indicator_mode');
    const needsBacklight = backlightEnabled === false;
    const needsIndicator = indicatorMode && indicatorMode !== 'status';
    if (!needsBacklight && !needsIndicator) {
      this.log(`[EP1] re-enforce skipped (${reason}) - no stored LED preference`);
      return;
    }

    if (this._reEnforceTimers?.length) {
      this.log(`[EP1] re-enforce already scheduled (${reason})`);
      return;
    }

    const firstDelay = RE_ENFORCE_FIRST_MS + Math.floor(Math.random() * RE_ENFORCE_SPREAD_MS);
    this.log(`[EP1] scheduling re-enforce (${reason}) in ${Math.round(firstDelay / 1000)}s`);
    this._queueReEnforce(reason, 1, firstDelay);
  }

  /** Runs one re-enforce attempt after `delay`; queues the next one only if a write failed. */
  _queueReEnforce(reason, attempt, delay) {
    const timer = this.homey.setTimeout(async () => {
      const ok = await this._reEnforceSettings(reason, attempt).catch(err => {
        this.log(`[EP1] re-enforce attempt ${attempt} failed:`, err.message);
        return false;
      });
      // Cancelled (or replaced) while the writes were in flight.
      if (this._reEnforceTimers?.[0] !== timer) return;

      const retryDelay = RE_ENFORCE_RETRY_MS[attempt - 1];
      if (ok || retryDelay === undefined) {
        this._reEnforceTimers = [];
        if (!ok) this.log(`[EP1] re-enforce gave up after ${attempt} attempts (${reason})`);
        return;
      }
      this.log(`[EP1] re-enforce attempt ${attempt} incomplete - retrying in ${retryDelay / 1000}s`);
      this._queueReEnforce(reason, attempt + 1, retryDelay);
    }, delay);
    this._reEnforceTimers = [timer];
  }

  _cancelReEnforceSettings() {
    this._reEnforceTimers?.forEach(timer => this.homey.clearTimeout(timer));
    this._reEnforceTimers = [];
  }

  /** Writes the stored LED preferences. Resolves true when every needed write succeeded. */
  async _reEnforceSettings(reason = 'manual', attempt = 1) {
    const onOff = this.zclNode?.endpoints?.[1]?.clusters?.onOff;
    if (!onOff) {
      this.log('[EP1] _reEnforceSettings: onOff cluster not available');
      return false;
    }
    let ok = true;

    const backlightEnabled = this.getSetting('backlight_enabled');
    this.log(`[EP1] _reEnforceSettings(${reason} #${attempt}): backlight_enabled=${backlightEnabled}`);
    if (backlightEnabled === false && onOff.setBacklight) {
      this.log('[EP1] Power restore: re-enforcing backlight OFF');
      await onOff.setBacklight(false)
        .then(() => this.log('[EP1] Backlight OFF applied'))
        .catch(err => {
          ok = false;
          this.log('[EP1] Re-enforcing backlight off failed:', err.message);
        });
    }

    const indicatorMode = this.getSetting('indicator_mode');
    this.log(`[EP1] _reEnforceSettings(${reason} #${attempt}): indicator_mode=${indicatorMode}`);
    if (indicatorMode && indicatorMode !== 'status' && onOff.setIndicatorMode) {
      this.log(`[EP1] Power restore: re-enforcing indicatorMode -> ${indicatorMode}`);
      await onOff.setIndicatorMode(indicatorMode)
        .then(() => this.log(`[EP1] indicatorMode ${indicatorMode} applied`))
        .catch(err => {
          ok = false;
          this.log('[EP1] Re-enforcing indicatorMode failed:', err.message);
        });
    }
    return ok;
  }

  // Runs when the device instance is destroyed without being removed
  // (app restart, update, node re-interview). onDeleted only fires on user
  // removal, so cleanup must also live here to avoid orphaned hooks/timers.
  async onUninit() {
    await this._teardown();
  }

  onDeleted() {
    this._teardown();
  }

  /** Idempotent cleanup - safe to call from both onUninit and onDeleted. */
  async _teardown() {
    this._cancelReEnforceSettings();
    await this._availability?.uninstall().catch(() => {});
  }

  async onBecameAvailable() {
    this.log(`[${this._gangLabel}] became available`);
    // Flow is already fired by markAvailable() in lib/availability.js.
    // Reporting config survives a power cut (verified on TS0003 _TZ3000_qxcnwv26), and the
    // app start already re-sends it spaced out, so nothing is reconfigured here.
    this._scheduleReEnforceSettings('became-available');
  }

  async onBecameUnavailable(reason) {
    this.log(`[${this._gangLabel}] became unavailable (${reason})`);
    // Flow is already fired by markUnavailable() in lib/availability.js.
  }

}

module.exports = { TuyaZclBase };
