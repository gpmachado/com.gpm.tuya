'use strict';

const { ZclMultiGangSwitch } = require('../../lib/ZclMultiGangSwitch');

// 1-gang Tuya ZCL wall switch with LED. All logic lives in lib/ZclMultiGangSwitch.js, the same
// file and config as the NovaDigital 1-gang switch.
class WallSwitch1Gang extends ZclMultiGangSwitch {

  static config = { gangs: 1, indicatorMode: false };

}

module.exports = WallSwitch1Gang;
