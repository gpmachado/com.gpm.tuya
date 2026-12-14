'use strict';

const { BasicSilentBoundCluster } = require('./TimeCluster');
const { readAttrCatch } = require('./errorUtils');
const { updateSiblingNames } = require('./connectedDevices');
const OnOffBoundCluster = require('./OnOffBoundCluster');
const { ONOFF_REPORT_MAX_INTERVAL_S, SWITCH_LOG_NAME } = require('./constants');
const {
  normalizePowerOnState, normalizeIndicatorMode,
  POWER_ON_DISPLAY, powerOnSettingsPatch,
  getPowerOnLabel, applyJitter,
} = require('./ZclOnOffSettings');
const { writeAttributesVerbose } = require('./zclDebug');
const { isOwnWriteEcho, wasWriteEchoed } = require('./ownWrites');
const { TuyaZclBase } = require('./TuyaZclBase');

const SWITCH_DISPLAY   = { toggle: 'Toggle (Standard)', momentary: 'Momentary (Pulse)' };
const SWITCH_NORMALIZE = v => (v === 'toggle' || v === 'momentary') ? v : 'toggle';

/** Setting keys, the same for every gang count. */
const KEYS = Object.freeze({
  global:            'power_on_global',
  globalCurrent:     'power_on_global_current',
  switchMode:        'switch_mode',
  switchModeCurrent: 'switch_mode_current',
  gang:              n => `power_on_gang${n}`,
  gangCurrent:       n => `power_on_gang${n}_current`,
});

/**
 * Store flag: this device's settings were read from the switch under KEYS.
 * The 1- and 2-gang drivers used other key names (power_on_behavior_gang1, switch_mode_global, ...).
 * Homey does not move a value to a renamed key, so a device without this flag reads its power-on
 * and switch mode settings from the switch again, as at pairing. The switch keeps them in
 * non-volatile memory. The flag is set only once the switch has answered, so a switch that is
 * off at that start is read again at the next one.
 */
const KEYS_READ_FLAG = 'settingKeysV2';

const SUB_DEVICE_IDS = ['secondSwitch', 'thirdSwitch', 'fourthSwitch'];

/**
 * NovaDigital ZCL wall switch with 1 to 4 gangs (TS0001 to TS0004 style).
 *
 * One Homey device per gang; gang 1 is the main device and holds the endpoint-1 extras
 * (backlight, global power-on, switch mode, indicator, Tuya boot signal, availability) and
 * the power-on settings of every gang. Each other gang handles only its own onOff and
 * power-on state.
 *
 * A driver sets `static config`:
 *   - gangs          number of gangs (1-4)
 *   - indicatorMode  true: indicator_mode is a setting; false: only logged
 *   - backlight      true (default): backlight_enabled is a setting; false (no LED, e.g. an
 *                    inline relay): backlightControl is only logged and counted as a boot signal
 *
 * @extends TuyaZclBase
 */
class ZclMultiGangSwitch extends TuyaZclBase {

  static config = { gangs: 1, indicatorMode: true, backlight: true };

  get _config() {
    return this.constructor.config;
  }

  /** Endpoints of all gangs: [1..gangs]. */
  get _gangEndpoints() {
    return Array.from({ length: this._config.gangs }, (_, i) => i + 1);
  }

  async onNodeInit({ zclNode }) {
    // The node's address next to the device id of every log line: ties a Zigbee frame, a sniffer
    // capture or a binding error to the device it came from.
    this.log(`[Node] ieee=${this.node?.ieeeAddress ?? '-'}`);

    // -- Gang identity -------------------------------------------------------
    const { subDeviceId } = this.getData();
    const subIndex = SUB_DEVICE_IDS.indexOf(subDeviceId);
    this._endpoint     = subIndex >= 0 ? subIndex + 2 : 1;
    this._isMainDevice = !subDeviceId;
    this._gangLabel    = !this._isMainDevice ? `Gang ${this._endpoint}`
      : this._config.gangs > 1 ? 'Main (Gang 1)' : 'Gang 1';

    const firstInit = this.isFirstInit();
    // Read the stored settings from the switch: at pairing, and once after the key rename.
    const readAll = firstInit || !this.getStoreValue(KEYS_READ_FLAG);
    this.log(`[${this._gangLabel}] init -- ${this.getName()} ep:${this._endpoint} firstInit:${firstInit} readAll:${readAll}`);

    // Time + Basic: answer time requests, silence basic frames (shared by all gangs).
    if (this._isMainDevice) {
      try { if (zclNode.endpoints[1]?.clusters?.basic) zclNode.endpoints[1].bind('basic', new BasicSilentBoundCluster()); } catch { /* best-effort: only silences logs */ }
      this._bindTimeServerCluster(zclNode);
    }

    // -- OnOff capability ----------------------------------------------------
    this._setupOnOffEndpoint(zclNode);

    // -- Own gang: power-on state ----------------------------------------------
    const ep = this._endpoint;
    this._attachGangPowerOnListener(
      zclNode.endpoints[ep].clusters.tuyaPowerOnState, ep, KEYS.gang(ep), KEYS.gangCurrent(ep),
    );

    if (this._isMainDevice) await this._initMain(zclNode, firstInit);

    // -- Stored settings -------------------------------------------------------------
    // Read at once at pairing. The one-time re-read after the key rename hits every switch at the
    // same app start: spread out, as a burst from ~50 switches failed together on a busy mesh.
    if (readAll && !firstInit) this._scheduleStoredSettingsRead(zclNode);
    else await this._readStoredSettings(zclNode, readAll);
  }

  /** Endpoint-1 extras and listeners for the other gangs' power-on state, main device only. */
  async _initMain(zclNode, firstInit) {
    const onOffCluster = zclNode.endpoints[1].clusters.onOff;
    const gangCluster  = zclNode.endpoints[1].clusters.tuyaPowerOnState;
    const otherGangs   = this._gangEndpoints.slice(1);

    // -- Switch mode -----------------------------------------------------------
    this._onSwitchMode ??= value => {
      this.log('[EP1] switchMode:', value);
      this._storeSwitchMode(value);
    };
    gangCluster.removeListener('attr.switchMode', this._onSwitchMode);
    gangCluster.on('attr.switchMode', this._onSwitchMode);

    // -- Extended onOff attributes ---------------------------------------------
    if (this._config.backlight !== false) {
      this._attachBacklightListener(onOffCluster);
    } else {
      // No LED to keep in step, but the switch re-reports backlightControl when power returns.
      this._onBacklightLog ??= value => {
        this.log('[EP1] backlightControl:', value);
        this._trackBootBurst('backlight');
      };
      onOffCluster.removeListener('attr.backlightControl', this._onBacklightLog);
      onOffCluster.on('attr.backlightControl', this._onBacklightLog);
    }
    this._attachPowerOnGlobalListener(onOffCluster, KEYS.global, KEYS.globalCurrent);
    if (this._config.indicatorMode) {
      this._attachIndicatorModeListener(onOffCluster);
    } else {
      this._onIndicatorModeLog ??= value => this.log('[EP1] indicatorMode:', value);
      onOffCluster.removeListener('attr.indicatorMode', this._onIndicatorModeLog);
      onOffCluster.on('attr.indicatorMode', this._onIndicatorModeLog);
    }
    // childLock: reported, but not user-configurable on a wall switch.
    this._onChildLockLog ??= value => this.log('[EP1] childLock:', value);
    onOffCluster.removeListener('attr.childLock', this._onChildLockLog);
    onOffCluster.on('attr.childLock', this._onChildLockLog);

    // -- Other gangs' power-on state, shown on the main device -------------------
    for (const epId of otherGangs) {
      this._attachGangPowerOnListener(
        zclNode.endpoints[epId].clusters.tuyaPowerOnState, epId, KEYS.gang(epId), KEYS.gangCurrent(epId),
      );
    }

    this._attachTuyaBootListener(zclNode);
    await this._installAvailability();
    await this._readBasicAttributes(zclNode);
    if (otherGangs.length) await this._updateSiblingNames();

    // -- Reporting: configured at pairing, re-sent (spread out) at every other start ------
    if (firstInit) {
      this.log('First init -- configuring onOff reporting');
      await this._configureOnOffReporting(zclNode, this._gangEndpoints);
    } else {
      this._scheduleOnOffReporting(zclNode, this._gangEndpoints);
    }
  }

  /**
   * Read the settings the switch keeps in non-volatile memory; later changes arrive as reports.
   * Each gang reads only its own power-on state; another gang's copy goes to the main device,
   * which shows every gang's setting. The main device also reads the endpoint-1 settings.
   * @param {object}  zclNode
   * @param {boolean} readAll - read everything, not only the missing settings
   */
  async _readStoredSettings(zclNode, readAll) {
    const ep      = this._endpoint;
    const results = [];

    if (readAll || !this.getSetting(KEYS.gang(ep))) {
      const ok = await this._readGangPowerOnState(
        zclNode.endpoints[ep].clusters.tuyaPowerOnState, ep, KEYS.gang(ep), KEYS.gangCurrent(ep),
      );
      if (ok && !this._isMainDevice) this._copyGangSettingToMain(ep);
      results.push(ok);
    }

    if (this._isMainDevice) {
      results.push(await this._readExtendedOnOffAttrs(
        zclNode.endpoints[1].clusters.onOff, KEYS.global, KEYS.globalCurrent, readAll,
      ));
      if (readAll || !this.getSetting(KEYS.switchMode)) {
        results.push(await zclNode.endpoints[1].clusters.tuyaPowerOnState
          .readAttributes(['switchMode'])
          .then(attrs => {
            this.log('[EP1] read switchMode:', attrs.switchMode);
            if (attrs.switchMode == null) return false;
            this._storeSwitchMode(attrs.switchMode);
            return true;
          })
          .catch(err => { readAttrCatch(this, '[EP1] readAttributes switchMode')(err); return false; }));
      }
    }

    if (readAll && results.every(Boolean)) this._markKeysRead();
  }

  /** The key-rename re-read, 30 s plus 0-600 s later: ~100 devices stay near one read every 5 s. */
  _scheduleStoredSettingsRead(zclNode) {
    const delayMs = 30_000 + Math.floor(Math.random() * 600_000);
    this.log(`[${this._gangLabel}] settings read scheduled in ${Math.round(delayMs / 1000)} s`);
    this.homey.setTimeout(() => {
      if (!this.zclNode) return; // device removed while waiting
      this._readStoredSettings(zclNode, true).catch(err => this.error('read stored settings:', err));
    }, delayMs);
  }

  /** Copy this gang's power-on setting to the main device, which shows every gang's setting. */
  _copyGangSettingToMain(ep) {
    const main = this._getNodeDevices().find(d => !d.getData().subDeviceId);
    main?.setSettings({
      [KEYS.gang(ep)]:        this.getSetting(KEYS.gang(ep)),
      [KEYS.gangCurrent(ep)]: this.getSetting(KEYS.gangCurrent(ep)),
    }).catch(err => this.error(`copy power-on EP${ep} to the main device:`, err));
  }

  _markKeysRead() {
    this.log(`[${this._gangLabel}] settings read from the switch`);
    this.setStoreValue(KEYS_READ_FLAG, true).catch(err => this.error('setStoreValue:', err));
  }

  _storeSwitchMode(value) {
    const norm = SWITCH_NORMALIZE(value);
    this.setSettings({ [KEYS.switchMode]: norm, [KEYS.switchModeCurrent]: SWITCH_DISPLAY[norm] || norm })
      .catch(err => this.error('setSettings switchMode:', err));
  }

  // ---------------------------------------------------------------------------
  // Settings write
  // ---------------------------------------------------------------------------

  async onSettings({ newSettings, changedKeys }) {
    // Inching: one write per save regardless of how many inching keys changed.
    if (changedKeys.some(k => k === 'inching_enabled' || k === 'inching_time')) {
      await this._applyInching({ enable: newSettings.inching_enabled, time: newSettings.inching_time });
    }
    const writable = changedKeys.filter(k => !k.endsWith('_current') && k !== 'inching_enabled' && k !== 'inching_time');

    for (const key of writable) {
      const value = newSettings[key];
      const gang  = this._gangEndpoints.find(n => KEYS.gang(n) === key);

      if (key === 'backlight_enabled') {
        await this._onSettingBacklight(value);
      } else if (key === KEYS.global) {
        await this._onSettingGlobalPowerOn(value);
      } else if (key === 'indicator_mode') {
        this.log(`[EP1] setIndicatorMode -> ${value}`);
        await this.zclNode.endpoints[1].clusters.onOff
          .setIndicatorMode(value)
          .then(() => this.log('[EP1] setIndicatorMode OK'))
          .catch(err => { this.error('Write indicatorMode:', err); throw err; });
      } else if (key === KEYS.switchMode) {
        await this._onSettingSwitchMode(value, KEYS.switchModeCurrent);
      } else if (gang) {
        await this._writeGangPowerOnState(gang, value, KEYS.gangCurrent(gang));
      } else {
        this.log(`Unknown setting key: ${key}`);
      }
    }
  }

  /** Global power-on: written once on EP1, then mirrored on every gang's settings. */
  async _onSettingGlobalPowerOn(value) {
    const label    = POWER_ON_DISPLAY[value] || value;
    const siblings = this._getNodeDevices().filter(d => !d._isMainDevice);
    await this.zclNode.endpoints[1].clusters.onOff
      .setGlobalPowerOnState(value)
      .catch(err => { this.error('Write powerOnStateGlobal:', err); throw err; });
    setImmediate(() => {
      const own = { [KEYS.globalCurrent]: label };
      for (const n of this._gangEndpoints) {
        own[KEYS.gang(n)] = value;
        own[KEYS.gangCurrent(n)] = label;
      }
      this.setSettings(own).catch(() => {});
      siblings.forEach(sib => sib.setSettings({
        [KEYS.gang(sib._endpoint)]:        value,
        [KEYS.gangCurrent(sib._endpoint)]: label,
      }).catch(() => {}));
    });
  }

  // ---------------------------------------------------------------------------
  // Endpoint-1 extras, power-on, reporting, on/off command
  // ---------------------------------------------------------------------------

  // ZCL on/off setup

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

  // Backlight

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
   * @param {string} behaviorKey  dropdown setting key (e.g. 'power_on_global')
   * @param {string} currentKey   label   setting key (e.g. 'power_on_global_current')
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
   * Read backlightControl + powerOnStateGlobal from EP1 - first pairing only, or always with `force`.
   * On normal boot these reads always fail (mesh timing); all state is covered by:
   *   - attr listeners (live reports on rejoin)
   *   - onEndDeviceAnnounce (backlight re-enforcement after power loss)
   *   - non-volatile memory on device (powerOn/switchMode survive power loss)
   * @returns {Promise<boolean>} true when the device answered (also when the read was skipped)
   */
  async _readExtendedOnOffAttrs(onOffCluster, behaviorKey, currentKey, force = false) {
    if (!force && !this.isFirstInit() && this.getSetting(behaviorKey)) return true;

    return onOffCluster
      .readAttributes(['backlightControl', 'powerOnStateGlobal'])
      .then(async attrs => {
        this.log('[EP1] read onOff extended:', attrs);
        const s = {};
        if (attrs.backlightControl != null && this._config.backlight !== false) {
          const isOn = (attrs.backlightControl === 'on' || attrs.backlightControl === 1 || attrs.backlightControl === true);
          const willForce = !this.getSetting('backlight_enabled') && isOn;
          if (!willForce) this._applyBacklight(isOn);
        }
        if (attrs.powerOnStateGlobal != null)
          Object.assign(s, powerOnSettingsPatch(behaviorKey, currentKey, attrs.powerOnStateGlobal));
        if (Object.keys(s).length) await this.setSettings(s);
        return true;
      })
      .catch(err => { readAttrCatch(this, '[EP1] readAttributes onOff extended')(err); return false; });
  }

  // Indicator mode

  /**
   * Attach attr.indicatorMode listener: re-enforces the indicator_mode setting when the device drifts.
   * @param {object} onOffCluster
   */
  _attachIndicatorModeListener(onOffCluster) {
    // Stable reference so remove-then-add guards against duplicate
    // accumulation if onNodeInit runs again on a reused cluster object.
    this._onIndicatorMode ??= value => {
      const observed = normalizeIndicatorMode(value);
      const desired  = this.getSetting('indicator_mode');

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

      // In sync (or no desired stored yet): the master setting is never overwritten here.
      this.log('[EP1] indicatorMode:', observed);
    };
    onOffCluster.removeListener('attr.indicatorMode', this._onIndicatorMode);
    onOffCluster.on('attr.indicatorMode', this._onIndicatorMode);
  }

  // onSettings helpers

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

  // Gang powerOnState helpers

  /**
   * Attach attr.powerOnStateGang listener on a tuyaPowerOnState cluster.
   * @param {object} gangCluster
   * @param {number} epId
   * @param {string} behaviorKey  - enum setting key  (e.g. 'power_on_gang1')
   * @param {string} currentKey   - label setting key (e.g. 'power_on_gang1_current')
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
      this.setSettings(powerOnSettingsPatch(behaviorKey, currentKey, value))
        .catch(err => this.error(`setSettings powerOnStateGang EP${epId}:`, err));
    };
    gangCluster.removeListener('attr.powerOnStateGang', this._onPowerOnStateGang[epId]);
    gangCluster.on('attr.powerOnStateGang', this._onPowerOnStateGang[epId]);
  }

  /**
   * Read powerOnStateGang once and persist to settings.
   * @param {object} gangCluster
   * @param {number} epId
   * @param {string} behaviorKey
   * @param {string} currentKey
   * @returns {Promise<boolean>} true when the device answered with a value
   */
  async _readGangPowerOnState(gangCluster, epId, behaviorKey, currentKey) {
    return gangCluster
      .readAttributes(['powerOnStateGang'])
      .then(async attrs => {
        this.log(`[EP${epId}] read powerOnStateGang:`, attrs.powerOnStateGang);
        if (attrs.powerOnStateGang == null) return false;
        await this.setSettings(powerOnSettingsPatch(behaviorKey, currentKey, attrs.powerOnStateGang));
        return true;
      })
      .catch(err => { readAttrCatch(this, `[EP${epId}] readAttributes tuyaPowerOnState`)(err); return false; });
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

  // Reporting helper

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

  /**
   * Re-send the onOff reporting config at every app start, not only at pairing, so a lost or
   * outdated config (for example a new ONOFF_REPORT_MAX_INTERVAL_S) reaches the whole fleet.
   * Spread out on purpose: right after boot the mesh routes are stale, and a burst of writes from
   * every switch at once failed together on the Sonoff app (21 writes in 240 ms, all
   * "Could not reach device"). 30 s plus 0-180 s of random delay keeps ~100 writes under one per
   * two seconds. Best-effort: _configureOnOffReporting logs failures and never throws.
   * @param {object}   zclNode
   * @param {number[]} endpointIds
   */
  _scheduleOnOffReporting(zclNode, endpointIds) {
    const delayMs = 30_000 + Math.floor(Math.random() * 180_000);
    this.homey.setTimeout(() => {
      if (!this.zclNode) return; // device removed while waiting
      this._configureOnOffReporting(zclNode, endpointIds).catch(() => {});
    }, delayMs);
  }

  // ZCL on/off command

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
   * Mark all sibling gangs unavailable via the main device's availability manager
   * (so flow cards fire). Sub-devices don't have _availability, so we find the
   * main sibling. Falls back to direct setUnavailable if not found.
   */
  _markAllUnreachable() {
    try {
      const siblings = this._getNodeDevices();
      const main = siblings.find(d => d._availability);
      if (main) {
        main._availability.markUnavailable('Device unreachable').catch(() => {});
      } else {
        // Fallback: mark all directly (no flow trigger, but state is correct)
        siblings.forEach(s => s.setUnavailable('Device unreachable').catch(() => {}));
      }
    } catch {
      this.setUnavailable('Device unreachable').catch(() => {});
    }
  }

  // Sibling name sync

  onRenamed(name) {
    this.log(`Device renamed to: ${name}`);
    this._updateSiblingNames();
  }

  async _updateSiblingNames() {
    await updateSiblingNames(this);
  }

  // Availability callbacks

  async onBecameAvailable() {
    this.log(`[${this._gangLabel}] became available`);
    // Siblings are already updated by lib/availability.js markAvailable.
    // Reporting config survives a power cut (verified on TS0003 _TZ3000_qxcnwv26), and the
    // app start already re-sends it spaced out, so nothing is reconfigured here.
    this._scheduleReEnforceSettings('became-available');
  }

  async onBecameUnavailable(reason) {
    this.log(`[${this._gangLabel}] became unavailable (${reason})`);
    // Siblings are already updated by lib/availability.js markUnavailable.
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  onDeleted() {
    super.onDeleted();
    this.log(`${SWITCH_LOG_NAME} ${this._config.gangs} Gang, ${this._gangLabel} removed`);
  }

}

module.exports = { ZclMultiGangSwitch, KEYS };
