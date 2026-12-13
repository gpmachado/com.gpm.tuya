'use strict';

const { ZigBeeDevice } = require('homey-zigbeedriver');
const availability = require('./availability');
const { readAttrCatch } = require('./errorUtils');
const { getNodeDevices, updateSiblingNames } = require('./connectedDevices');
const OnOffBoundCluster = require('./OnOffBoundCluster');
const { TimeServerBoundCluster } = require('./TimeCluster');
const { HEARTBEAT_FAST_MS, ONOFF_REPORT_MAX_INTERVAL_S } = require('./constants');
const {
  normalizePowerOnState, normalizeIndicatorMode,
  POWER_ON_DISPLAY, powerOnSettingsPatch,
  getPowerOnLabel, applyJitter, INDICATOR_LABELS,
} = require('./ZclOnOffSettings');
const { writeAttributesVerbose } = require('./zclDebug');
const { isOwnWriteEcho, wasWriteEchoed } = require('./ownWrites');

const SWITCH_DISPLAY   = { toggle: 'Toggle (Standard)', momentary: 'Momentary (Pulse)' };
const SWITCH_NORMALIZE = v => (v === 'toggle' || v === 'momentary') ? v : 'toggle';

// LED re-enforce timing: first write 60-180 s after the trigger, then retries only on failure.
const RE_ENFORCE_FIRST_MS = 60_000;
const RE_ENFORCE_SPREAD_MS = 120_000;
const RE_ENFORCE_RETRY_MS = [120_000, 300_000];

// -----------------------------------------------------------------------------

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

  // -- ZCL on/off setup --------------------------------------------------------

  /**
   * Wire up attr.onOff listener + OnOffBoundCluster binding + capability listener
   * for this._endpoint. Returns the onOff cluster for further listener attachment.
   * Requires this._endpoint and this._gangLabel to be set before calling.
   */
  _setupOnOffEndpoint(zclNode) {
    const ep = zclNode.endpoints[this._endpoint];
    const onOffCluster = ep.clusters.onOff;

    // Stable reference so remove-then-add guards against duplicate
    // accumulation if onNodeInit runs again on a reused cluster object.
    this._onOnOffAttr ??= value => {
      this.log(`[${this._gangLabel}] attr.onOff: ${value}`);
      this.setCapabilityValue('onoff', value)
        .catch(err => this.error(`[${this._gangLabel}] setCapabilityValue onoff:`, err));
    };
    onOffCluster.removeListener('attr.onOff', this._onOnOffAttr);
    onOffCluster.on('attr.onOff', this._onOnOffAttr);

    try {
      ep.bind('onOff', new OnOffBoundCluster({
        onSetOn:  () => { this.log(`[${this._gangLabel}] bound setOn`);  this.setCapabilityValue('onoff', true).catch(() => {}); },
        onSetOff: () => { this.log(`[${this._gangLabel}] bound setOff`); this.setCapabilityValue('onoff', false).catch(() => {}); },
        onToggle: () => { this.log(`[${this._gangLabel}] bound toggle`); this.setCapabilityValue('onoff', !this.getCapabilityValue('onoff')).catch(() => {}); },
      }));
    } catch (err) {
      this.log(`[${this._gangLabel}] OnOffBoundCluster bind failed:`, err.message);
    }

    this.registerCapabilityListener('onoff', v => this._onCapabilityOnOff(v));
    return onOffCluster;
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

  /** @deprecated Use _attachTuyaBootListener instead. */
  _suppressTuyaE000(zclNode) { this._attachTuyaBootListener(zclNode); }

  /**
   * Build the per-gang inching list from every sibling's settings and write it to
   * EP1 (tuyaE000 is EP1-only; the list is global but covers all gangs). Callable
   * from any gang sub-device - the shared zclNode exposes EP1.
   *
   * During onSettings the changed device's new values are not committed yet, so
   * pass `selfOverride = { enable, time }` (from newSettings) for the caller.
   *
   * @param {{enable:boolean, time:number}|null} selfOverride  time in seconds
   */
  async _applyInching(selfOverride = null) {
    const TuyaE000Cluster = require('./TuyaE000Cluster');
    const records = this._getNodeDevices()
      .filter(d => d._endpoint)
      .map(d => {
        const s = (d === this && selfOverride) ? selfOverride : {
          enable: !!d.getSetting('inching_enabled'),
          time:   Number(d.getSetting('inching_time')) || 0,
        };
        return {
          gang:   d._endpoint,
          enable: !!s.enable,
          time:   Math.min(3600, Math.max(0, Number(s.time) || 0)),
        };
      })
      .sort((a, b) => a.gang - b.gang);

    const b64 = TuyaE000Cluster.encodeInching(records);
    this.log('[tuyaE000] setInching ->', JSON.stringify(records), b64);
    await this.zclNode.endpoints[1].clusters.tuyaE000
      .setInching({ data: Buffer.from(b64, 'ascii') })
      .catch(err => this.error('[tuyaE000] setInching failed:', err.message));
  }

  // -- Backlight ---------------------------------------------------------------

  /**
   * Live-read the device's actual backlight state for the "Backlight is on" flow
   * condition. Falls back to the last-known backlight_enabled setting when the
   * device is unreachable (e.g. the mesh route isn't stable yet right after a
   * power restore - same window where re-enforce writes can time out).
   */
  async isBacklightOn() {
    try {
      const { backlightControl } = await this.zclNode.endpoints[1].clusters.onOff
        .readAttributes(['backlightControl']);
      const isOn = backlightControl === 'on' || backlightControl === 1 || backlightControl === true;
      this._applyBacklight(isOn);
      return isOn;
    } catch (err) {
      this.log('[EP1] isBacklightOn: live read failed, falling back to cached setting:', err.message);
      return !!this.getSetting('backlight_enabled');
    }
  }

  /** Persist device backlight state to the backlight_enabled setting. */
  _applyBacklight(isOn) {
    this.setSettings({ backlight_enabled: !!isOn }).catch(() => {});
  }

  /**
   * Attach attr.backlightControl listener on onOffCluster (EP1).
   * Race-condition guard: device always reports ON after power restore even when
   * user preference is OFF - re-enforce without flipping the setting back to true.
   */
  _attachBacklightListener(onOffCluster) {
    // Stable reference so remove-then-add guards against duplicate
    // accumulation if onNodeInit runs again on a reused cluster object.
    this._onBacklightControl ??= value => {
      const isOn = (value === 'on' || value === 1 || value === true);
      // Echo of our own write: onSettings / re-enforce already own the setting.
      if (isOwnWriteEcho(onOffCluster, 'backlightControl', isOn ? 'on' : 'off')) {
        this.log(`[EP1] backlightControl: ${isOn ? 'on' : 'off'} (echo of our write)`);
        return;
      }
      this._trackBootBurst('backlight');
      const currentSetting = this.getSetting('backlight_enabled');

      this.log(`[EP1] backlightControl report: value=${value}, isOn=${isOn}, setting=${currentSetting}`);

      if (isOn && !currentSetting) {
        this.log('[EP1] backlightControl: on - user wants OFF, re-enforcing');
        this._scheduleReEnforceSettings('backlight-report');
        return;
      }

      this.log('[EP1] backlightControl: updating setting to', isOn);
      this._applyBacklight(isOn);
    };
    onOffCluster.removeListener('attr.backlightControl', this._onBacklightControl);
    onOffCluster.on('attr.backlightControl', this._onBacklightControl);
  }

  /**
   * Attach attr.powerOnStateGlobal listener on onOffCluster (EP1).
   * powerOnStateGlobal is uint8 - device reports raw numbers 0/1/2.
   * Also re-enforces backlight OFF after power restore if backlight_enabled = false.
   *
   * @param {object} onOffCluster
   * @param {string} behaviorKey  dropdown setting key (e.g. 'power_on_behavior_global')
   * @param {string} currentKey   label   setting key (e.g. 'power_on_current_global')
   */
  _attachPowerOnGlobalListener(onOffCluster, behaviorKey, currentKey) {
    // Stable reference so remove-then-add guards against duplicate
    // accumulation if onNodeInit runs again on a reused cluster object.
    this._onPowerOnStateGlobal ??= value => {
      if (!isOwnWriteEcho(onOffCluster, 'powerOnStateGlobal', normalizePowerOnState(value))) {
        this._trackBootBurst('powerOnGlobal');
      }
      this.log('[EP1] powerOnStateGlobal:', value);
      this.setSettings(powerOnSettingsPatch(behaviorKey, currentKey, value))
        .catch(err => this.error('setSettings powerOnStateGlobal:', err));
    };
    onOffCluster.removeListener('attr.powerOnStateGlobal', this._onPowerOnStateGlobal);
    onOffCluster.on('attr.powerOnStateGlobal', this._onPowerOnStateGlobal);
  }

  /**
   * Read backlightControl + powerOnStateGlobal from EP1 - first pairing only.
   * On normal boot these reads always fail (mesh timing); all state is covered by:
   *   - attr listeners (live reports on rejoin)
   *   - onEndDeviceAnnounce (backlight re-enforcement after power loss)
   *   - non-volatile memory on device (powerOn/switchMode survive power loss)
   */
  async _readExtendedOnOffAttrs(onOffCluster, behaviorKey, currentKey) {
    if (!this.isFirstInit() && this.getSetting(behaviorKey)) return;

    await onOffCluster
      .readAttributes(['backlightControl', 'powerOnStateGlobal'])
      .then(attrs => {
        this.log('[EP1] read onOff extended:', attrs);
        const s = {};
        if (attrs.backlightControl != null) {
          const isOn = (attrs.backlightControl === 'on' || attrs.backlightControl === 1 || attrs.backlightControl === true);
          const willForce = !this.getSetting('backlight_enabled') && isOn;
          if (!willForce) this._applyBacklight(isOn);
        }
        if (attrs.powerOnStateGlobal != null)
          Object.assign(s, powerOnSettingsPatch(behaviorKey, currentKey, attrs.powerOnStateGlobal));
        return Object.keys(s).length ? this.setSettings(s) : null;
      })
      .catch(readAttrCatch(this, '[EP1] readAttributes onOff extended'));
  }


  // -- Indicator mode ----------------------------------------------------------

  /**
   * Attach attr.indicatorMode listener - stores normalized enum string in settings.
   * @param {object} onOffCluster
   * @param {string} [settingKey='indicator_mode']
   */
  _attachIndicatorModeListener(onOffCluster, settingKey = 'indicator_mode', currentKey = null) {
    // Stable reference so remove-then-add guards against duplicate
    // accumulation if onNodeInit runs again on a reused cluster object.
    this._onIndicatorMode ??= value => {
      const observed = normalizeIndicatorMode(value);
      const desired  = this.getSetting(settingKey);

      // Master setting: the desired value is owned by the user (onSettings) and is
      // never overwritten here. Re-enforce it on the device only when the device
      // drifted from it - e.g. it reset to its default on power loss and
      // re-reported that on rejoin. If observed === desired the device already does
      // what the user wants, so do nothing (same rule as the backlight listener:
      // only act when it would otherwise be wrong). Debounced to avoid storms.
      const isEcho = isOwnWriteEcho(onOffCluster, 'indicatorMode', observed);
      if (desired && observed !== desired && !isEcho) {
        const now = Date.now();
        if (this._lastIndicatorEnforceTs && (now - this._lastIndicatorEnforceTs) < 20_000) return;
        this._lastIndicatorEnforceTs = now;
        this.log(`[EP1] indicatorMode: device=${observed}, user wants ${desired} - re-enforcing`);
        onOffCluster.setIndicatorMode(desired)
          .catch(err => this.error('Error re-enforcing indicatorMode:', err));
        return;
      }

      // In sync (or no desired stored yet): update only the observed label,
      // never the master setting (settingKey).
      this.log('[EP1] indicatorMode:', observed);
      if (currentKey) {
        this.setSettings({ [currentKey]: INDICATOR_LABELS[observed] ?? observed }).catch(() => {});
      }
    };
    onOffCluster.removeListener('attr.indicatorMode', this._onIndicatorMode);
    onOffCluster.on('attr.indicatorMode', this._onIndicatorMode);
  }

  // -- Child lock --------------------------------------------------------------

  /**
   * Attach attr.childLock listener - stores boolean in settings.
   * @param {object} onOffCluster
   * @param {string} [settingKey='child_lock']
   */
  _attachChildLockListener(onOffCluster, settingKey = 'child_lock') {
    // Stable reference so remove-then-add guards against duplicate
    // accumulation if onNodeInit runs again on a reused cluster object.
    this._onChildLock ??= value => {
      if (!isOwnWriteEcho(onOffCluster, 'childLock', Boolean(value))) this._trackBootBurst('childLock');
      this.log('[EP1] childLock:', value);
      this.setSettings({ [settingKey]: Boolean(value) }).catch(() => {});
    };
    onOffCluster.removeListener('attr.childLock', this._onChildLock);
    onOffCluster.on('attr.childLock', this._onChildLock);
  }

  // -- onSettings helpers ------------------------------------------------------

  /** Handle backlight_enabled setting change - write + re-sync checkbox. */
  async _onSettingBacklight(value) {
    const { onOff } = this.zclNode.endpoints[1].clusters;
    // A pending re-enforce still reads the old OFF setting and would undo this change.
    if (value) this._cancelReEnforceSettings();
    await onOff.setBacklight(value).catch(err => {
      // Only the write response got lost: the device has already reported the new value.
      if (wasWriteEchoed(onOff, 'backlightControl')) {
        this.log(`[EP1] backlight write: no response (${err.message}), but the device confirmed the value`);
        return;
      }
      this.error('Write backlightControl:', err);
      throw err;
    });
    setImmediate(() => this._applyBacklight(value));
  }

  /**
   * Handle switch_mode / switch_mode_global setting change.
   * @param {string} value      - 'toggle' or 'momentary'
   * @param {string} currentKey - label setting key (default: 'switch_mode_current')
   */
  async _onSettingSwitchMode(value, currentKey = 'switch_mode_current') {
    await writeAttributesVerbose(this, this.zclNode.endpoints[1].clusters.tuyaPowerOnState, { switchMode: value })
      .catch(err => this.error('Write switchMode:', err));
    setImmediate(() => this.setSettings({ [currentKey]: SWITCH_DISPLAY[value] || value }).catch(() => {}));
  }

  // -- Gang powerOnState helpers -----------------------------------------------

  /**
   * Attach attr.powerOnStateGang listener on a tuyaPowerOnState cluster.
   * If behaviorKey is null, only the display label (currentKey) is updated -
   * useful for cross-endpoint listeners on the main device.
   * @param {object} gangCluster
   * @param {number} epId
   * @param {string|null} behaviorKey  - enum setting key  (e.g. 'power_on_behavior_gang1')
   * @param {string}      currentKey   - label setting key (e.g. 'power_on_current_gang1')
   */
  _attachGangPowerOnListener(gangCluster, epId, behaviorKey, currentKey) {
    // Stable references (keyed by epId - a device can have several gang
    // endpoints) so remove-then-add guards against duplicate accumulation
    // if onNodeInit runs again on a reused cluster object.
    this._onPowerOnStateGang ??= {};
    this._onPowerOnStateGang[epId] ??= value => {
      // Writing the global behavior makes every gang report its own attribute too.
      const written = normalizePowerOnState(value);
      const isEcho = isOwnWriteEcho(gangCluster, 'powerOnStateGang', written)
        || isOwnWriteEcho(this.zclNode?.endpoints?.[1]?.clusters?.onOff, 'powerOnStateGlobal', written);
      if (!isEcho) this._trackBootBurst('powerOnGang');
      this.log(`[EP${epId}] powerOnStateGang:`, value);
      const patch = behaviorKey
        ? powerOnSettingsPatch(behaviorKey, currentKey, value)
        : { [currentKey]: getPowerOnLabel(value) };
      this.setSettings(patch)
        .catch(err => this.error(`setSettings powerOnStateGang EP${epId}:`, err));
    };
    gangCluster.removeListener('attr.powerOnStateGang', this._onPowerOnStateGang[epId]);
    gangCluster.on('attr.powerOnStateGang', this._onPowerOnStateGang[epId]);
  }

  /**
   * Read powerOnStateGang once and persist to settings.
   * If behaviorKey is null, only the display label (currentKey) is written.
   * @param {object}      gangCluster
   * @param {number}      epId
   * @param {string|null} behaviorKey
   * @param {string}      currentKey
   */
  async _readGangPowerOnState(gangCluster, epId, behaviorKey, currentKey) {
    await gangCluster
      .readAttributes(['powerOnStateGang'])
      .then(attrs => {
        this.log(`[EP${epId}] read powerOnStateGang:`, attrs.powerOnStateGang);
        if (attrs.powerOnStateGang == null) return;
        const patch = behaviorKey
          ? powerOnSettingsPatch(behaviorKey, currentKey, attrs.powerOnStateGang)
          : { [currentKey]: getPowerOnLabel(attrs.powerOnStateGang) };
        return this.setSettings(patch);
      })
      .catch(readAttrCatch(this, `[EP${epId}] readAttributes tuyaPowerOnState`));
  }

  /**
   * Write powerOnStateGang to the device and sync the display-label setting.
   * @param {number} epId
   * @param {string} value       - enum value chosen in the UI
   * @param {string} currentKey  - label setting key to update after write
   */
  async _writeGangPowerOnState(epId, value, currentKey) {
    await writeAttributesVerbose(this, this.zclNode.endpoints[epId].clusters.tuyaPowerOnState, { powerOnStateGang: value })
      .catch(err => { this.error(`Write powerOnStateGang EP${epId}:`, err); throw err; });
    setImmediate(() =>
      this.setSettings({ [currentKey]: getPowerOnLabel(value) }).catch(() => {}));
  }

  // -- Reporting helper --------------------------------------------------------

  /**
   * Configure onOff reporting on a list of endpoints. Best-effort - errors are
   * logged but not thrown so boot/rejoin continues even if the device is slow.
   * @param {object}   zclNode
   * @param {number[]} endpointIds
   */
  async _configureOnOffReporting(zclNode, endpointIds) {
    for (const epId of endpointIds) {
      await zclNode.endpoints[epId].clusters.onOff
        .configureReporting({ onOff: { minInterval: 0, maxInterval: applyJitter(ONOFF_REPORT_MAX_INTERVAL_S, 10), minChange: 0 } })
        .catch(err => this.error(`configureReporting onOff EP${epId}:`, err));
    }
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

module.exports = {
  TuyaZclBase,
  POWER_ON_DISPLAY,
  SWITCH_DISPLAY,
  SWITCH_NORMALIZE,
};
