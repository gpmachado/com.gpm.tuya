'use strict';

/**
 * @file device.js
 * @description Tuya TS0203 Door & Window Sensor, CR2032 variant
 * (_TZ3000_7tbsruql, _TZ3000_osu834un). All the logic is in lib/DoorWindowSensorBase.js.
 */

const DoorWindowSensorBase = require('../../lib/DoorWindowSensorBase');

module.exports = class DoorWindowSensorDevice extends DoorWindowSensorBase {};
