'use strict';

const { ZclMultiGangSwitch } = require('../../lib/ZclMultiGangSwitch');

// 1-channel relay module (TS0001). All logic lives in lib/ZclMultiGangSwitch.js, the same file as
// in NovaDigital. An inline relay has no LED: backlight and indicator mode are only logged.
class switch_1_ch extends ZclMultiGangSwitch {

  static config = { gangs: 1, indicatorMode: false, backlight: false };

}

module.exports = switch_1_ch;
