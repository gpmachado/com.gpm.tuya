'use strict';

const { ZclMultiGangSwitch } = require('../../lib/ZclMultiGangSwitch');

// 3-channel relay module (TS0003). All logic lives in lib/ZclMultiGangSwitch.js, the same file as
// in NovaDigital; channels 2-3 are sub-devices. No LED: backlight and indicator mode are only logged.
class switch_3_gang extends ZclMultiGangSwitch {

  static config = { gangs: 3, indicatorMode: false, backlight: false };

}

module.exports = switch_3_gang;
