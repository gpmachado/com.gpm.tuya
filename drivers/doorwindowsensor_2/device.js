'use strict';

/**
 * @file device.js
 * @description Tuya TS0203 Door & Window Sensor, 2x AAA variant
 * (_TZ3000_6zvw8ham, _TZ3000_decxrtwa). All the logic is in lib/DoorWindowSensorBase.js.
 */

const DoorWindowSensorBase = require('../../lib/DoorWindowSensorBase');

module.exports = class DoorWindowSensorDevice2 extends DoorWindowSensorBase {};
