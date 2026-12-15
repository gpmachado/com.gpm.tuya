'use strict';

const { ZclMultiGangSwitch } = require('../../lib/ZclMultiGangSwitch');

// 2-gang Tuya ZCL wall switch with LED. All logic lives in lib/ZclMultiGangSwitch.js, the same
// file and config as the NovaDigital 2-gang switch.
class WallSwitch2Gang extends ZclMultiGangSwitch {

  static config = { gangs: 2, indicatorMode: false };

}

module.exports = WallSwitch2Gang;
