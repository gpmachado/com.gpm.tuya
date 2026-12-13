'use strict';

/**
 * @file TuyaSpecificCluster.js
 * @description Tuya manufacturer cluster 0xEF00 (datapoint devices).
 *
 * Command ids and names follow zigbee-herdsman (manuSpecificTuya) and zhaquirks
 * (TuyaNewManufCluster). Every command a device may send has a handler, so none is answered with
 * an UNSUP_CLUSTER_COMMAND default response. Events:
 *   - `datapoint`, `reporting`, `response`, `activeStatusReport`: one per datapoint record
 *     (a command can carry several, see lib/tuyaDatapoints.js);
 *   - `mcuVersionResponse`: `{ payload }`, the device's answer to mcuVersionRequest;
 *   - `timeRequest`: the device asks for the time (mcuSyncTime), see sendTimeResponse.
 */

const { Cluster, ZCLDataTypes } = require('zigbee-clusters');
const { splitDatapoints } = require('./tuyaDatapoints');

/** One datapoint record. */
const DATAPOINT_ARGS = {
  status: ZCLDataTypes.uint8,
  transid: ZCLDataTypes.uint8,
  dp: ZCLDataTypes.uint8,
  datatype: ZCLDataTypes.uint8,   // 0=raw, 1=bool, 2=value, 3=string, 4=enum, 5=bitmap
  length: ZCLDataTypes.data16,    // big-endian, like the rest of the Tuya DP frame
  data: ZCLDataTypes.buffer,
};

const PAYLOAD_ARGS = { payload: ZCLDataTypes.buffer };

const COMMANDS = {
  // Coordinator -> device: write a datapoint.
  datapoint: { id: 0x00, args: DATAPOINT_ARGS },
  // Device -> coordinator: a datapoint changed on its own.
  reporting: { id: 0x01, args: DATAPOINT_ARGS },
  // Device -> coordinator: answer to `datapoint`.
  response: { id: 0x02, args: DATAPOINT_ARGS },
  // Coordinator -> device: ask for every datapoint (no payload).
  dataQuery: { id: 0x03, args: {} },
  // Device -> coordinator: periodic status report, same layout as `reporting`.
  activeStatusReport: { id: 0x06, args: DATAPOINT_ARGS },
  // Coordinator -> device: ask for the MCU firmware version (payload: 2-byte sequence number).
  mcuVersionRequest: { id: 0x10, args: PAYLOAD_ARGS },
  // Device -> coordinator: MCU firmware version.
  mcuVersionResponse: { id: 0x11, args: PAYLOAD_ARGS },
  // Both ways: the device asks for the time, the coordinator answers with it (8 or 10 bytes).
  mcuSyncTime: { id: 0x24, args: PAYLOAD_ARGS },
};

class TuyaSpecificCluster extends Cluster {

  static get ID() {
    return 0xEF00;
  }

  static get NAME() {
    return 'tuya';
  }

  static get ATTRIBUTES() {
    return {};
  }

  static get COMMANDS() {
    return COMMANDS;
  }

  _emitRecords(event, frame) {
    for (const record of splitDatapoints(frame)) this.emit(event, record);
  }

  onDatapoint(frame) {
    this._emitRecords('datapoint', frame);
  }

  onReporting(frame) {
    this._emitRecords('reporting', frame);
  }

  onResponse(frame) {
    this._emitRecords('response', frame);
  }

  onActiveStatusReport(frame) {
    this._emitRecords('activeStatusReport', frame);
  }

  onMcuVersionResponse(frame) {
    this.emit('mcuVersionResponse', frame);
  }

  onMcuSyncTime(request) {
    this.emit('timeRequest', request);
  }

}

module.exports = TuyaSpecificCluster;
