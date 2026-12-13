'use strict';

const { readAttrCatch } = require('../../lib/errorUtils');
const { BasicSilentBoundCluster } = require('../../lib/TimeCluster');
const {
  TuyaZclBase,
  POWER_ON_DISPLAY,
  SWITCH_DISPLAY,
  SWITCH_NORMALIZE,
} = require('../../lib/TuyaZclBase');

class switch_1_ch extends TuyaZclBase {

  async onNodeInit({ zclNode }) {


    // The node's address next to the device id of every log line: ties a Zigbee frame, a sniffer
    // capture or a binding error to the device it came from.
    this.log(`[Node] ieee=${this.getData()?.ieeeAddress ?? '-'} nwk=${this.node?.networkAddress ?? '-'}`);
    try { if (zclNode.endpoints[1]?.clusters?.basic) zclNode.endpoints[1].bind('basic', new BasicSilentBoundCluster()); } catch { /* best-effort: only silences binding_unavailable logs */ }
    this._bindTimeServerCluster(zclNode);

    this._endpoint  = 1;
    this._gangLabel = 'Gang 1';

    const firstInit = this.isFirstInit();
    this.log(`[${this._gangLabel}] init -- ${this.getName()} ep:1 firstInit:${firstInit}`);

    // -- OnOff capability ----------------------------------------------------
    const onOffCluster = this._setupOnOffEndpoint(zclNode);
    // -- tuyaPowerOnState listeners (EP1) ------------------------------------
    const gangCluster = zclNode.endpoints[1].clusters.tuyaPowerOnState;

    this._attachGangPowerOnListener(gangCluster, 1, 'power_on_behavior_gang1', 'power_on_current_gang1');

    this._onSwitchMode ??= value => {
      this.log('[EP1] switchMode:', value);
      const norm = SWITCH_NORMALIZE(value);
      this.setSettings({
        switch_mode_global:  norm,
        switch_mode_current: SWITCH_DISPLAY[norm] || norm,
      }).catch(err => this.error('setSettings switchMode:', err));
    };
    gangCluster.removeListener('attr.switchMode', this._onSwitchMode);
    gangCluster.on('attr.switchMode', this._onSwitchMode);

    // -- Extended onOff listeners (powerOnStateGlobal + backlight) -----------
    // No LED-indicator UI on an inline relay. Backlight has no UI either, but we
    // keep listening: the device re-reports backlightControl on power restore, so
    // it doubles as a rejoin/activity signal (also caught by the availability hook).
    this._attachPowerOnGlobalListener(onOffCluster, 'power_on_behavior_global', 'power_on_current_global');
    this._onBacklightLog ??= value => this.log('[EP1] backlightControl (rejoin signal):', value);
    this._onChildLockLog ??= value => this.log('[EP1] childLock:', value);
    onOffCluster.removeListener('attr.backlightControl', this._onBacklightLog);
    onOffCluster.removeListener('attr.childLock', this._onChildLockLog);
    onOffCluster
      .on('attr.backlightControl', this._onBacklightLog)
      .on('attr.childLock',        this._onChildLockLog);

    // -- tuyaE000 boot listener (power-restore rejoin signal) ----------------
    this._attachTuyaBootListener(zclNode);

    // -- Availability --------------------------------------------------------
    await this._installAvailability();

    // -- Read basic cluster attributes ---------------------------------------
    await this._readBasicAttributes(zclNode);

    // -- Read extended onOff attrs ------------------------------------------
    await this._readExtendedOnOffAttrs(onOffCluster, 'power_on_behavior_global', 'power_on_current_global');

    // -- Read tuyaPowerOnState (gang + switchMode) - first pairing only ------
    // Device stores these in non-volatile memory; no need to re-read every boot.
    if (firstInit || !this.getSetting('power_on_behavior_gang1')) {
      await this._readGangPowerOnState(gangCluster, 1, 'power_on_behavior_gang1', 'power_on_current_gang1');
    }
    if (firstInit || !this.getSetting('switch_mode_global')) {
      await gangCluster
        .readAttributes(['switchMode'])
        .then(attrs => {
          this.log('[EP1] read switchMode:', attrs.switchMode);
          if (attrs.switchMode != null) {
            const norm = SWITCH_NORMALIZE(attrs.switchMode);
            return this.setSettings({ switch_mode_global: norm, switch_mode_current: SWITCH_DISPLAY[norm] || norm });
          }
        })
        .catch(readAttrCatch(this, '[EP1] readAttributes switchMode'));
    }

    // -- First pairing: configure reporting ----------------------------------
    if (firstInit) {
      this.log('First init -- configuring onOff reporting');
      await this._configureOnOffReporting(zclNode, [1]);
    }
  }

  // ---------------------------------------------------------------------------
  // Settings write
  // ---------------------------------------------------------------------------

  async onSettings({ newSettings, changedKeys }) {
    for (const key of changedKeys.filter(k => !k.endsWith('_current'))) {
      const value = newSettings[key];

      switch (key) {

        case 'power_on_behavior_global':
          await this.zclNode.endpoints[1].clusters.onOff
            .setGlobalPowerOnState(value)
            .catch(err => { this.error('Write powerOnStateGlobal:', err); throw err; });
          setImmediate(() => this.setSettings({ power_on_current_global: POWER_ON_DISPLAY[value] || value }).catch(() => {}));
          break;

        case 'switch_mode_global':
          await this._onSettingSwitchMode(value, 'switch_mode_current');
          break;

        case 'power_on_behavior_gang1':
          await this._writeGangPowerOnState(1, value, 'power_on_current_gang1');
          break;


        default:
          this.log(`Unknown setting key: ${key}`);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  onDeleted() {
    super.onDeleted();
    this.log('1CH Relay Module removed');
  }

}

module.exports = switch_1_ch;
