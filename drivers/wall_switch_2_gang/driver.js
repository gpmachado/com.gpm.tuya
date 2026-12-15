'use strict';

const { ZigBeeDriver } = require('homey-zigbeedriver');

class WallSwitch2GangDriver extends ZigBeeDriver {

  async onInit() {
    await super.onInit();
    this.log('initialized');

    this.homey.flow.getActionCard('wall_switch_2_gang_set_backlight')
      .registerRunListener(async args => args.device._onSettingBacklight(args.state === 'on'));

    this.homey.flow.getConditionCard('wall_switch_2_gang_backlight_is_on')
      .registerRunListener(async args => args.device.isBacklightOn());
  }

}

module.exports = WallSwitch2GangDriver;
