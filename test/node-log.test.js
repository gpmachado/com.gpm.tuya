'use strict';

// Run: npm test   (plain node, no Homey needed)
//
// Every driver logs "[Node] ieee=..." in onNodeInit. device.log prefixes each line with the
// device id, so this line is what ties a frame, a sniffer capture or a binding error to a device
// (PORTAR_MELHORIAS_SONOFF.md, item 5). Each driver carries the line in its device.js or in the
// lib/ base class it requires (e.g. lib/DoorWindowSensorBase.js), and this test fails if a new
// driver forgets it.

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const driversDir = path.join(__dirname, '..', 'drivers');
const libDir = path.join(__dirname, '..', 'lib');

/** The device.js source plus the source of every lib/ module it requires. */
function sourceWithLibs(file) {
  const src = fs.readFileSync(file, 'utf8');
  const libs = [...src.matchAll(/require\('\.\.\/\.\.\/lib\/([A-Za-z0-9_]+)'\)/g)]
    .map(m => path.join(libDir, `${m[1]}.js`))
    .filter(f => fs.existsSync(f))
    .map(f => fs.readFileSync(f, 'utf8'));
  return [src, ...libs].join('\n');
}
const LINE = /^[ ]*(this\.log\(`\[Node\] ieee=.*`\);)$/m;

const missing = [];
let checked = 0;
let sample = null;
for (const name of fs.readdirSync(driversDir)) {
  const file = path.join(driversDir, name, 'device.js');
  if (!fs.existsSync(file)) continue;
  checked += 1;
  const m = sourceWithLibs(file).match(LINE);
  if (!m) missing.push(name);
  else sample = sample || m[1];
}
assert.ok(checked >= 11, `expected at least 11 drivers, found ${checked}`);
assert.deepStrictEqual(missing, [], `drivers without the [Node] line: ${missing.join(', ')}`);

// Run the real statement against a fake device.
const run = ctx => {
  const out = [];
  new Function(sample).call({ log: (...a) => out.push(a.join(' ')), ...ctx });
  return out[0];
};
assert.strictEqual(
  // Homey gives the address only on the node object (getData() holds a token).
  run({ getData: () => ({ token: 'x' }), node: { ieeeAddress: 'a4:c1:38:ae:07:6a:93:20' } }),
  '[Node] ieee=a4:c1:38:ae:07:6a:93:20',
);
assert.strictEqual(run({ node: undefined }), '[Node] ieee=-', 'missing node must not throw');

console.log(`node log OK: ${checked} drivers log [Node] ieee, a missing node shows '-'`);
