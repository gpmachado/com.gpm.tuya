'use strict';

const { ZclMultiGangSwitch } = require('../../lib/ZclMultiGangSwitch');

// 2-channel relay module (TS0002). All logic lives in lib/ZclMultiGangSwitch.js, the same file as
// in NovaDigital; channels 2 are sub-devices. No LED: backlight and indicator mode are only logged.
class switch_2_gang extends ZclMultiGangSwitch {

  static config = { gangs: 2, indicatorMode: false, backlight: false };

}

module.exports = switch_2_gang;
