// Phone recording: the pieces that don't need a phone. Parsing adb's answers, the frame list
// ffmpeg turns into a video, JPEG sizes, and the script put into phone pages.
// The full flow (a Chromium standing in for the phone over DevTools) is run by hand: it needs
// Playwright, which is not a dependency of the server.
import assert from 'node:assert/strict';
import { parseDevices, parseMdns, parseDevtoolsSockets, socketApp } from '../src/phone/adb.js';
import { concatList, jpegSize } from '../src/phone/index.js';
import { uiScript, pageHook } from '../src/phone/inject.js';

let n = 0;
const test = (name, fn) => {
  fn();
  n++;
  console.log(`ok - ${name}`);
};

test('adb devices -l', () => {
  const out = `List of devices attached
192.168.1.23:41235     device product:husky model:Pixel_8_Pro device:husky transport_id:3
adb-R5CT12345-AbCdEf._adb-tls-connect._tcp device product:dm3qxxx model:SM_S918B device:dm3q transport_id:4
192.168.1.40:5555      offline
emulator-5554          unauthorized transport_id:1

`;
  const list = parseDevices(out);
  assert.equal(list.length, 4);
  assert.deepEqual(list[0], { serial: '192.168.1.23:41235', state: 'device', model: 'Pixel 8 Pro', product: 'husky', device: 'husky' });
  assert.equal(list[1].serial, 'adb-R5CT12345-AbCdEf._adb-tls-connect._tcp');
  assert.equal(list[1].model, 'SM S918B');
  assert.equal(list[2].state, 'offline');
  assert.equal(list[3].state, 'unauthorized');
});

test('adb mdns services', () => {
  const out = `List of discovered mdns services
adb-R5CT12345-AbCdEf	_adb-tls-connect._tcp	192.168.1.23:41235
bugsnap-pm8l2w	_adb-tls-pairing._tcp.	192.168.1.23:37099
adb-XYZ	_adb._tcp	192.168.1.50:5555
`;
  assert.deepEqual(parseMdns(out), [
    { name: 'adb-R5CT12345-AbCdEf', type: 'connect', address: '192.168.1.23:41235' },
    { name: 'bugsnap-pm8l2w', type: 'pairing', address: '192.168.1.23:37099' },
  ]);
  assert.deepEqual(parseMdns('List of discovered mdns services\n'), []);
});

test('DevTools sockets of browsers, not WebViews', () => {
  const out = `Num       RefCount Protocol Flags    Type St Inode Path
0000000000000000: 00000002 00000000 00010000 0001 01 123 @chrome_devtools_remote
0000000000000000: 00000002 00000000 00010000 0001 01 124 @com.brave.browser_devtools_remote
0000000000000000: 00000002 00000000 00010000 0001 01 125 @webview_devtools_remote_4567
0000000000000000: 00000002 00000000 00010000 0001 01 126 @chrome_devtools_remote
0000000000000000: 00000002 00000000 00010000 0001 01 127 /dev/socket/zygote
`;
  assert.deepEqual(parseDevtoolsSockets(out), ['chrome_devtools_remote', 'com.brave.browser_devtools_remote']);
  assert.equal(socketApp('chrome_devtools_remote'), 'com.android.chrome');
  assert.equal(socketApp('com.brave.browser_devtools_remote'), 'com.brave.browser');
});

test('frame list: first frame from the start, last one until the stop', () => {
  const list = concatList([{ file: 'f0.jpg', at: 1200 }, { file: 'f1.jpg', at: 1500 }, { file: 'f2.jpg', at: 2600 }], 1000, 3000);
  assert.equal(list, "ffconcat version 1.0\nfile 'f0.jpg'\nduration 0.500\nfile 'f1.jpg'\nduration 1.100\nfile 'f2.jpg'\nduration 0.400\nfile 'f2.jpg'\n");
  const total = [...list.matchAll(/duration ([\d.]+)/g)].reduce((s, m) => s + Number(m[1]), 0);
  assert.equal(Math.round(total * 1000), 2000);
});

test('JPEG size from its header', () => {
  // SOI, APP0 (length 16), SOF0 with height 780, width 390
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, ...Buffer.alloc(14)]);
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, 0x03, 0x0c, 0x01, 0x86, 0x03, ...Buffer.alloc(9)]);
  assert.deepEqual(jpegSize(Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof])), { width: 390, height: 780 });
  assert.equal(jpegSize(Buffer.from([0xff, 0xd8, 0x00])), null);
});

test('page scripts are built from the extension', () => {
  const ui = uiScript();
  assert.ok(ui.includes('__bugsnapPhone('), 'talks through the binding');
  assert.ok(ui.includes("const OVERLAY_HOST = 'screenrec-overlay-host'"), 'content.js is inside');
  assert.ok(!ui.includes('/*CONTENT_JS*/'));
  assert.doesNotThrow(() => new Function(ui), 'valid JavaScript');
  assert.ok(pageHook().includes('__screenrec_page__'));
});

console.log(`\n${n} phone tests passed`);
