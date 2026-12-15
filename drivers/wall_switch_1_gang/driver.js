'use strict';

const { ZigBeeDriver } = require('homey-zigbeedriver');

class WallSwitch1GangDriver extends ZigBeeDriver {

  async onInit() {
    await super.onInit();
    this.log('initialized');

    this.homey.flow.getActionCard('wall_switch_1_gang_set_backlight')
      .registerRunListener(async args => args.device._onSettingBacklight(args.state === 'on'));

    this.homey.flow.getConditionCard('wall_switch_1_gang_backlight_is_on')
      .registerRunListener(async args => args.device.isBacklightOn());
  }

}

module.exports = WallSwitch1GangDriver;
