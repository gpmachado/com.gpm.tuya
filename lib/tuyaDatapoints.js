'use strict';

/**
 * @file tuyaDatapoints.js
 * @description Splits a Tuya 0xEF00 command that carries several datapoints into one frame each.
 *
 * Shared file: the same copy lives in com.gpm.tuya, com.gpm.moes and com.gpm.novadigital. Keep the
 * copies byte-identical.
 *
 * The cluster definition decodes only the first record header (dp, datatype, length) and its
 * `data` is ZCLDataTypes.buffer, which takes every remaining byte of the command. With two or more
 * records in one command the first value was read from too many bytes and the others were lost.
 * None of the author's devices does this (3381 recorded frames, 2026-12-10: one record each), but
 * other models do. Needs the big-endian `length` (ZCLDataTypes.data16) in TuyaSpecificCluster.
 *
 * Same idea as lib/tuyaReportedDatapoints.js in JohanBendz/com.tuya.zigbee (MIT License,
 * Copyright (c) 2020-2026 Johan Bendz); that version drops a malformed command, this one keeps it.
 */

const RECORD_HEADER_LENGTH = 4; // dp (1), datatype (1), length (2, big-endian)

/**
 * @param {{status: number, transid: number, dp: number, datatype: number, length: number,
 *   data: Buffer}} frame - Decoded 0xEF00 command.
 * @returns {object[]} One frame per datapoint, in wire order. A command whose lengths do not add
 *   up is returned untouched as the only element, so the driver still gets its first datapoint.
 */
function splitDatapoints(frame) {
  const payload = frame?.data;
  if (!Buffer.isBuffer(payload)) return [frame];

  const { status, transid } = frame;
  const frames = [];
  let { dp, datatype, length } = frame;
  let offset = 0;

  while (offset + length <= payload.length) {
    frames.push({ status, transid, dp, datatype, length, data: payload.subarray(offset, offset + length) });
    offset += length;
    if (offset === payload.length) return frames;
    if (payload.length - offset < RECORD_HEADER_LENGTH) break;
    dp = payload[offset];
    datatype = payload[offset + 1];
    length = payload.readUInt16BE(offset + 2);
    offset += RECORD_HEADER_LENGTH;
  }
  return [frame];
}

module.exports = { splitDatapoints };
