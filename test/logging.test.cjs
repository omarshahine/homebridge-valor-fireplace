const assert = require('node:assert/strict');
const { test } = require('node:test');
const net = require('node:net');
const { EventEmitter } = require('node:events');
const { createWarningLogger } = require('../dist/logging');
const { FireplaceController } = require('../dist/controllers/fireplaceController');
const { FireplacePlatformAccessory } = require('../dist/platformAccessory');
const { OperationMode } = require('../dist/models/operationMode');

function logger() {
  const messages = { warn: [], error: [], info: [], debug: [] };
  return Object.assign(Object.fromEntries(Object.keys(messages).map(level =>
    [level, message => messages[level].push(message)])), { messages });
}

test('warning limiter uses a fixed cooldown and keeps distinct warnings', () => {
  let now = 0;
  const log = logger();
  const warn = createWarningLogger(log, () => now);
  warn('A');
  now = 299999;
  warn('A');
  warn('B');
  assert.deepEqual(log.messages.warn, ['A', 'B']);
  now = 300000;
  warn('A');
  assert.deepEqual(log.messages.warn, ['A', 'B', 'A']);
});

test('refreshing a full limiter does not evict a different warning', () => {
  let now = 0;
  const log = logger();
  const warn = createWarningLogger(log, () => now);
  for (let i = 0; i < 100; i++) {
    now = i;
    warn(`warning ${i}`);
  }
  now = 300099;
  warn('warning 99');
  now = 300100;
  warn('warning 0');
  now = 300101;
  warn('warning 0');
  assert.equal(log.messages.warn.length, 102);
  // A new key evicts the oldest entry, so that entry logs immediately again.
  warn('new warning');
  warn('warning 0');
  assert.equal(log.messages.warn.length, 104);
});

test('each new outage logs an error even within the warning cooldown', t => {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const log = logger();
  const controller = Object.create(FireplaceController.prototype);
  Object.assign(controller, {
    log, warn: createWarningLogger(log), lastStatus: {},
    reachable: () => false, emit: () => {}, sendCommand: () => {},
    enforceNoManualMode: () => {}, guardFlameOff: () => {},
    lostConnection: false, connectionLossReported: false,
  });
  controller.refreshStatus();
  now += 15000;
  controller.refreshStatus();
  controller.processStatusResponse('0'.repeat(106));
  now += 15000;
  controller.refreshStatus();
  controller.refreshStatus();
  assert.deepEqual(log.messages.error, ['Lost contact!', 'Lost contact!']);
  assert.deepEqual(log.messages.info, ['Connection restored']);
  controller.sendCommand = () => { throw new Error('test send failure'); };
  controller.refreshStatus();
  assert.equal(log.messages.error.at(-1), 'Failed to refresh!');
});

test('shutdown ceiling and hard-lockout warnings never use the limiter', async t => {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const log = logger();
  const controller = Object.create(FireplaceController.prototype);
  Object.assign(controller, {
    log, warn: () => assert.fail('safety warning went through limiter'),
    sendCommand: () => {}, emit: () => {},
    ignitionTracker: { hasRecentHardLockout: () => true },
  });
  const ceiling = FireplaceController.SHUTDOWN_CEILING_MS;
  FireplaceController.SHUTDOWN_CEILING_MS = 0;
  t.after(() => { FireplaceController.SHUTDOWN_CEILING_MS = ceiling; });
  for (let i = 0; i < 2; i++) {
    controller.shuttingDown = false;
    assert.equal(await controller.guardFlameOff(), false);
    assert.equal(await controller.request({ mode: OperationMode.Temperature }), false);
    now += 1000;
  }
  assert.equal(log.messages.warn.filter(m => m.includes('guard flame may still be on')).length, 2);
  assert.equal(log.messages.warn.filter(m => m.includes('hard-lockout state')).length, 2);
});

test('socket errors remain debug-only and still destroy the failed socket', t => {
  const socket = new EventEmitter();
  Object.assign(socket, {
    connect: () => {}, setTimeout: () => {}, destroyed: false,
    destroy: () => { socket.destroyed = true; },
  });
  t.mock.method(net, 'Socket', function () { return socket; });
  const log = logger();
  const controller = Object.create(FireplaceController.prototype);
  Object.assign(controller, { log, config: { ip: '127.0.0.1' } });
  controller.ensureClient();
  socket.emit('error', new Error('test socket failure'));
  assert.ok(log.messages.debug.includes('Socket error: test socket failure'));
  assert.equal(log.messages.warn.length, 0);
  assert.equal(log.messages.error.length, 0);
  assert.equal(socket.destroyed, true);
});

test('plugin debug opt-in keeps active polls visible without Homebridge debug', () => {
  for (const debugMode of [false, true]) {
    const log = logger();
    const accessory = Object.create(FireplacePlatformAccessory.prototype);
    accessory.platform = { log, debugMode, temperatureUnit: 'C' };
    const status = { mode: OperationMode.Temperature, targetTemperature: 20,
      currentTemperature: 19, auxOn: false, igniting: false,
      shuttingDown: false, guardFlameOn: true };
    accessory.logStatus(status);
    for (let i = 0; i < 240; i++) {
      accessory.logStatus({ ...status, currentTemperature: 18 + i % 3 });
    }
    assert.equal(log.messages.info.length, debugMode ? 240 : 0);
    accessory.logStatus({ ...status, targetTemperature: 21 });
    accessory.logStatus({ ...status, mode: OperationMode.Off, guardFlameOn: false });
    assert.equal(log.messages.info.length, debugMode ? 242 : 2);
    accessory.logStatus({ ...status, mode: OperationMode.Off, guardFlameOn: false });
    assert.equal(log.messages.info.length, debugMode ? 242 : 2, 'idle repeats stay debug only');
  }
});
