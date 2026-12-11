'use strict';

// lib/tuyaDatapoints.js sits in the path of every Tuya report. Shared file and shared test: the
// same copies live in com.gpm.tuya, com.gpm.moes and com.gpm.novadigital. Run: npm test
const test = require('node:test');
const assert = require('node:assert');
const { ZCLStruct } = require('zigbee-clusters');
const TuyaSpecificCluster = require('../lib/TuyaSpecificCluster');
const { splitDatapoints } = require('../lib/tuyaDatapoints');

// Decoded as the cluster does it, so the big-endian length field is covered too.
const Frame = ZCLStruct('datapoint', TuyaSpecificCluster.COMMANDS.datapoint.args);
const decode = hex => Frame.fromBuffer(Buffer.from(hex, 'hex'));
const split = hex => splitDatapoints(decode(hex))
  .map(({ status, transid, dp, datatype, length, data }) => [status, transid, dp, datatype, length, data.toString('hex')]);

test('one datapoint comes out as it was', () => {
  assert.deepStrictEqual(split('000a0401000101'), [[0, 10, 4, 1, 1, '01']]);
});

test('two datapoints: the first value keeps only its own bytes', () => {
  assert.deepStrictEqual(split('0001' + '0101000101' + '1502000400000064'),
    [[0, 1, 1, 1, 1, '01'], [0, 1, 0x15, 2, 4, '00000064']]);
});

test('three datapoints, one of them empty', () => {
  assert.deepStrictEqual(split('0002' + '0104000103' + '02000000' + '0301000100'),
    [[0, 2, 1, 4, 1, '03'], [0, 2, 2, 0, 0, ''], [0, 2, 3, 1, 1, '00']]);
});

test('lengths that do not add up: the command comes back untouched', () => {
  for (const hex of [
    '0003' + '0101000501', // longer than the data
    '0003' + '0101000101' + '0202', // cut in the second header
    '0003' + '0101000101' + '0202000400', // cut in the second value
  ]) {
    const frame = decode(hex);
    const out = splitDatapoints(frame);
    assert.strictEqual(out.length, 1, hex);
    assert.strictEqual(out[0], frame, hex);
  }
});

test('a frame without data is passed on', () => {
  assert.deepStrictEqual(splitDatapoints(undefined), [undefined]);
  const frame = { dp: 1 };
  assert.deepStrictEqual(splitDatapoints(frame), [frame]);
});
