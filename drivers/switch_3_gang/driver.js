'use strict';

const { ZigBeeDriver } = require('homey-zigbeedriver');

class Switch3chDriver extends ZigBeeDriver {

  async onInit() {
    await super.onInit();
    this.log('initialized');
  }

}

module.exports = Switch3chDriver;
