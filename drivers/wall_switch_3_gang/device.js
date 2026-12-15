'use strict';

const { ZclMultiGangSwitch } = require('../../lib/ZclMultiGangSwitch');

// 3-gang Tuya ZCL wall switch with LED. All logic lives in lib/ZclMultiGangSwitch.js, the same
// file and config as the NovaDigital 3-gang switch.
class WallSwitch3Gang extends ZclMultiGangSwitch {

  static config = { gangs: 3, indicatorMode: true };

}

module.exports = WallSwitch3Gang;
