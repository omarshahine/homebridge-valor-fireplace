const assert = require('node:assert/strict');
const { test } = require('node:test');
const net = require('node:net');
const { EventEmitter } = require('node:events');
const { createWarningLogger } = require('../dist/logging');
const { FireplaceController } = require('../dist/controllers/fireplaceController');
const { FireplacePlatformAccessory } = require('../dist/platformAccessory');
const { OperationMode } = require('../dist/models/operationMode');

test('Off cancels a locked On retry before controls are unlocked', async t => {
  const { RequestController } = require('../dist/controllers/requestController');
  const timers = new Map();
  t.mock.method(global, 'setTimeout', callback => {
    const token = {};
    timers.set(token, callback);
    return token;
  });
  t.mock.method(global, 'clearInterval', token => timers.delete(token));
  const delivered = [];
  const controller = new RequestController(logger(), {
    abortIgnition: () => {},
    request: async request => { delivered.push(request.mode); return true; },
  }, true);
  controller.setMode(OperationMode.Temperature);
  await controller.sendRequest(controller.currentRequest());
  controller.setMode(OperationMode.Off);
  controller.unlock();
  const callbacks = [...timers.values()];
  timers.clear();
  for (const callback of callbacks) await callback();
  assert.deepEqual(delivered, [OperationMode.Off], 'a superseded locked On must never ignite');
});

test('Off during an outstanding ignition status poll takes precedence over flame success', async () => {
  const controller = Object.create(FireplaceController.prototype);
  Object.assign(controller, { log: logger(), delay: async () => {}, sendCommand: () => {},
    waitForNextStatus: async () => {
      controller.ignitionAbortRequested = true;
      return { guardFlameOn: true, igniting: false };
    } });
  assert.equal(await controller.waitForIgnitionOutcome(1, 4), 'aborted');
});

test('Off before an ignition poll preserves uncertainty even after earlier progress', async () => {
  for (const abortBeforeDelay of [true, false]) {
    const controller = Object.create(FireplaceController.prototype);
    Object.assign(controller, { log: logger(), ignitionAbortRequested: abortBeforeDelay,
      lastStatus: { igniting: true },
      delay: async () => { controller.ignitionAbortRequested = true; },
      sendCommand: () => assert.fail('aborted polling must not send a command') });
    assert.equal(await controller.waitForIgnitionOutcome(1, 4), 'unknown');
  }
});

test('Off at ignition completion prevents thermostat activation and confirms shutdown', async () => {
  const { IgnitionTracker } = require('../dist/controllers/ignitionTracker');
  const controller = Object.create(FireplaceController.prototype);
  let shutdowns = 0;
  let temperatures = 0;
  Object.assign(controller, { log: logger(), ignitionTracker: new IgnitionTracker(logger()),
    lastStatus: { mode: OperationMode.Off }, sendCommand: () => {}, emit: () => {},
    setTemperature: async () => { temperatures++; },
    guardFlameOff: async () => { shutdowns++; return true; },
    waitForIgnitionOutcome: async () => {
      controller.abortIgnition();
      return 'success';
    } });
  await controller.setMode({ mode: OperationMode.Temperature });
  assert.equal(temperatures, 0);
  assert.equal(shutdowns, 1);
  assert.equal(controller.ignitionTracker.getHistory()[0].outcome, 'aborted');
});

test('Off between ignition attempts still confirms burner shutdown', async () => {
  const { IgnitionTracker } = require('../dist/controllers/ignitionTracker');
  const controller = Object.create(FireplaceController.prototype);
  let shutdowns = 0;
  Object.assign(controller, { log: logger(), warn: () => {}, ignitionTracker: new IgnitionTracker(logger()),
    sendCommand: () => {}, waitForIgnitionOutcome: async () => 'soft-fail',
    guardFlameOff: async () => { shutdowns++; return true; },
    delayWithAbort: async () => { controller.abortIgnition(); return true; } });
  assert.equal(await controller.igniteFireplace(), false);
  assert.equal(shutdowns, 1);
  assert.equal(controller.igniteSequenceActive, false);
});

test('an ignition send exception records unknown and prevents a duplicate ignition', async () => {
  const { IgnitionTracker } = require('../dist/controllers/ignitionTracker');
  const controller = Object.create(FireplaceController.prototype);
  let sends = 0;
  Object.assign(controller, { log: logger(), ignitionTracker: new IgnitionTracker(logger()),
    sendCommand: () => { sends++; throw new Error('synthetic transport failure'); } });
  assert.equal(await controller.igniteFireplace(), false);
  assert.equal(controller.ignitionTracker.getHistory()[0].outcome, 'unknown');
  assert.equal(controller.isLockoutActive(), false);
  assert.equal(await controller.igniteFireplace(), false);
  assert.equal(sends, 1);
});

test('aborting an unknown ignition preserves uncertainty after unconfirmed shutdown', async () => {
  const { IgnitionTracker } = require('../dist/controllers/ignitionTracker');
  for (const shutdownThrows of [false, true]) {
    const controller = Object.create(FireplaceController.prototype);
    let sends = 0;
    Object.assign(controller, { log: logger(), ignitionTracker: new IgnitionTracker(logger()),
      lastStatus: { mode: OperationMode.Off }, emit: () => {}, enforceNoManualMode: () => {},
      sendCommand: () => { sends++; },
      waitForIgnitionOutcome: async () => { controller.abortIgnition(); return 'unknown'; },
      guardFlameOff: async () => {
        if (shutdownThrows) throw new Error('synthetic shutdown failure');
        return false;
      } });
    assert.equal(await controller.igniteFireplace(), false);
    assert.equal(controller.ignitionTracker.getHistory()[0].outcome, 'unknown');
    assert.equal(await controller.setMode({ mode: OperationMode.Temperature }), false);
    assert.equal(sends, 1, 'stale Off status must not allow another Ignite');
    controller.processStatusResponse('0'.repeat(106));
    controller.waitForIgnitionOutcome = async () => 'success';
    assert.equal(await controller.igniteFireplace(), true);
    assert.equal(sends, 2);
  }
});

test('an Ignite send failure keeps the original On queued until fresh status', async () => {
  const { IgnitionTracker } = require('../dist/controllers/ignitionTracker');
  const { RequestController } = require('../dist/controllers/requestController');
  const controller = Object.create(FireplaceController.prototype);
  let sends = 0;
  Object.assign(controller, { log: logger(), ignitionTracker: new IgnitionTracker(logger()),
    lastStatus: { mode: OperationMode.Off }, emit: () => {}, enforceNoManualMode: () => {},
    stopStatusSubscription: () => {}, startStatusSubscription: () => {}, delay: async () => {},
    setTemperature: async () => {},
    sendCommand: () => { sends++; throw new Error('synthetic transport failure'); } });
  const queue = new RequestController(logger(), controller);
  try {
    queue.setMode(OperationMode.Temperature);
    await queue.sendRequest(queue.currentRequest());
    assert.equal(queue.currentRequest()?.mode, OperationMode.Temperature);
    await queue.sendRequest(queue.currentRequest());
    assert.equal(sends, 1, 'queued On must wait for fresh status before another Ignite');
    controller.processStatusResponse('0'.repeat(106));
    controller.sendCommand = () => { sends++; };
    controller.waitForIgnitionOutcome = async () => 'success';
    await queue.sendRequest(queue.currentRequest());
    assert.equal(sends, 2);
    assert.equal(queue.currentRequest(), undefined);
  } finally {
    queue.clearScheduledTask();
  }
});

test('Off during a real ignition poll timeout blocks On until fresh status', async t => {
  const { IgnitionTracker } = require('../dist/controllers/ignitionTracker');
  const controller = new EventEmitter();
  Object.setPrototypeOf(controller, FireplaceController.prototype);
  let timeout;
  let ignites = 0;
  t.mock.method(global, 'setTimeout', callback => { timeout = callback; return {}; });
  t.mock.method(global, 'clearTimeout', () => {});
  Object.assign(controller, { log: logger(), ignitionTracker: new IgnitionTracker(logger()),
    lastStatus: { mode: OperationMode.Off }, enforceNoManualMode: () => {},
    delay: async () => {}, guardFlameOff: async () => false,
    sendCommand: command => {
      if (command === '314103') ignites++;
      if (command === '303303') {
        controller.abortIgnition();
        timeout();
      }
    } });
  assert.equal(await controller.igniteFireplace(), false);
  assert.equal(controller.ignitionTracker.getHistory()[0].outcome, 'unknown');
  assert.equal(await controller.setMode({ mode: OperationMode.Temperature }), false);
  assert.equal(ignites, 1, 'cached pre-ignition Off must not permit another Ignite');
  controller.processStatusResponse('0'.repeat(106));
  controller.sendCommand = command => {
    if (command === '314103') ignites++;
    if (command === '303303') {
      const packet = '0'.repeat(16) + '0080' + '0'.repeat(86);
      controller.processStatusResponse(packet);
    }
  };
  assert.equal(await controller.igniteFireplace(), true);
  assert.equal(ignites, 2);
});

test('a timed-out aborting poll preserves uncertainty across restart after earlier ignition progress', async t => {
  const fs = require('node:fs');
  const path = require('node:path');
  const storage = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'valor-abort-'));
  t.after(() => fs.rmSync(storage, { recursive: true, force: true }));
  t.mock.method(FireplaceController.prototype, 'startStatusSubscription', () => {});
  let timeout;
  t.mock.method(global, 'setTimeout', callback => { timeout = callback; return {}; });
  t.mock.method(global, 'clearTimeout', () => {});
  const makeController = () => new FireplaceController(logger(), { context: { device: { ip: '192.0.2.10' } } },
    { api: { user: { storagePath: () => storage } } });
  const controller = makeController();
  let polls = 0;
  controller.delay = async () => {};
  controller.guardFlameOff = async () => false;
  controller.sendCommand = command => {
    if (command !== '303303') return;
    polls++;
    if (polls === 1) {
      controller.processStatusResponse('0'.repeat(16) + '0010' + '0'.repeat(86));
    } else {
      controller.abortIgnition();
      timeout();
    }
  };
  assert.equal(await controller.igniteFireplace(), false);
  assert.equal(polls, 2);
  assert.equal(controller.ignitionTracker.getHistory().at(-1).outcome, 'unknown');
  const restarted = makeController();
  let ignites = 0;
  restarted.delay = async () => {};
  restarted.sendCommand = command => {
    if (command === '314103') ignites++;
    if (command === '303303') restarted.processStatusResponse('0'.repeat(16) + '0080' + '0'.repeat(86));
  };
  assert.equal(await restarted.setMode({ mode: OperationMode.Temperature }), false);
  assert.equal(ignites, 0, 'restart must not allow Ignite before fresh receiver status');
  restarted.processStatusResponse('0'.repeat(106));
  assert.equal(await restarted.igniteFireplace(), true);
  assert.equal(ignites, 1);
});

function logger() {
  const messages = { warn: [], error: [], info: [], debug: [] };
  return Object.assign(Object.fromEntries(Object.keys(messages).map(level =>
    [level, message => messages[level].push(message)])), { messages });
}

test('unresolved ignition defers temperature-only and auxiliary requests but permits explicit Off', async () => {
  const controller = Object.create(FireplaceController.prototype);
  let commands = 0;
  let shutdowns = 0;
  Object.assign(controller, { log: logger(), ignitionOutcomeUnknown: true,
    lastStatus: { mode: OperationMode.Off, igniting: true },
    ignitionTracker: { hasRecentHardLockout: () => false, canOperate: () => true },
    stopStatusSubscription: () => {}, startStatusSubscription: () => {}, delay: async () => {},
    sendCommand: () => { commands++; }, guardFlameOff: async () => { shutdowns++; return false; },
    enforceNoManualMode: () => {} });
  assert.equal(await controller.request({ temperature: 20 }), false);
  assert.equal(await controller.request({ auxOn: true }), false);
  assert.equal(commands, 0, 'unresolved ignition must not send a mode handshake or auxiliary command');
  assert.equal(await controller.request({ mode: OperationMode.Off }), false);
  assert.equal(shutdowns, 1, 'explicit Off must remain available');
  controller.processStatusResponse('0'.repeat(106));
  assert.equal(await controller.request({ temperature: 20 }), true);
  assert.ok(commands > 0, 'fresh terminal status permits the deferred setpoint');
});

test('a failed pre-Ignite history write propagates and prevents Ignite', async t => {
  const fs = require('node:fs');
  t.mock.method(FireplaceController.prototype, 'startStatusSubscription', () => {});
  t.mock.method(fs, 'existsSync', () => false);
  t.mock.method(fs, 'writeFileSync', () => { throw new Error('synthetic write failure'); });
  const controller = new FireplaceController(logger(), { context: { device: { ip: '192.0.2.10' } } },
    { api: { user: { storagePath: () => require('node:os').tmpdir() } } });
  let sends = 0;
  controller.sendCommand = () => { sends++; };
  controller.waitForIgnitionOutcome = async () => 'success';
  await assert.rejects(controller.igniteFireplace(), /synthetic write failure/);
  assert.equal(sends, 0, 'no Ignite is allowed without a saved restart guard');
  assert.equal(controller.igniteSequenceActive, false);
  assert.equal(controller.ignitionOutcomeUnknown, true);
});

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
  warn('warning 0');
  now = 1000;
  for (let i = 1; i < 100; i++) {
    warn(`warning ${i}`);
  }
  now = 300000;
  // Only warning 0 has expired; every other entry is still in cooldown.
  warn('warning 0');
  assert.equal(log.messages.warn.length, 101);
  for (let i = 1; i < 100; i++) warn(`warning ${i}`);
  assert.equal(log.messages.warn.length, 101, 'refresh must not evict any live entry');
});

test('suppressed warning access updates LRU order without resetting cooldown', () => {
  let now = 0;
  const log = logger();
  const warn = createWarningLogger(log, () => now);
  for (let i = 0; i < 100; i++) warn(`warning ${i}`);
  now = 1000;
  warn('warning 0');
  warn('new warning');
  warn('warning 0');
  assert.equal(log.messages.warn.length, 101, 'recent suppressed warning remains cached');
  warn('warning 1');
  assert.equal(log.messages.warn.length, 102, 'least recently used warning was evicted');
  now = 300000;
  warn('warning 0');
  assert.equal(log.messages.warn.length, 103, 'access must not extend the original cooldown');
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
  const recoveryShutoff = t.mock.method(controller, 'guardFlameOff');
  controller.refreshStatus();
  now += 15000;
  controller.refreshStatus();
  assert.equal(recoveryShutoff.mock.callCount(), 0);
  controller.processStatusResponse('0'.repeat(106));
  assert.equal(recoveryShutoff.mock.callCount(), 1, 'recovery still requests safety shutdown');
  assert.equal(controller.lostConnection, true, 'existing safety flag remains set until polling');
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
    ignitionTracker: { hasRecentHardLockout: () => true, canOperate: () => false },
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

test('post-abort shutoff failures always warn within the cooldown', async t => {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const log = logger();
  const controller = Object.create(FireplaceController.prototype);
  Object.assign(controller, {
    log, warn: createWarningLogger(log),
    guardFlameOff: async () => { throw new Error('test shutoff failure'); },
  });
  await controller.ensureOffAfterAbort();
  now += 1000;
  await controller.ensureOffAfterAbort();
  assert.deepEqual(log.messages.warn, [
    '[ignite] Post-abort shutoff failed: test shutoff failure',
    '[ignite] Post-abort shutoff failed: test shutoff failure',
  ]);
});

test('initial shutdown send and each failed resend always warn', async t => {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const log = logger();
  const controller = Object.create(FireplaceController.prototype);
  Object.assign(controller, {
    log, warn: createWarningLogger(log), emit: () => {},
    sendCommand: command => {
      if (command === '313003') throw new Error('test shutdown send failure');
    },
    delay: async ms => { now += ms; },
    waitForNextStatus: async ms => { now += ms; return undefined; },
  });
  for (let i = 0; i < 2; i++) {
    controller.shuttingDown = false;
    assert.equal(await controller.guardFlameOff(), false);
  }
  assert.equal(log.messages.warn.filter(m => m.includes('Initial GuardFlame Off send failed')).length, 2);
  assert.equal(log.messages.warn.filter(m => m.includes('send still failing')).length, 12);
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
    assert.equal(log.messages.info.length, 1);
    assert.match(log.messages.info[0], /^Initial status - /);
    for (let i = 0; i < 240; i++) {
      accessory.logStatus({ ...status, currentTemperature: 18 + i % 3 });
    }
    assert.equal(log.messages.info.length, debugMode ? 241 : 1);
    assert.equal(log.messages.debug.length, debugMode ? 0 : 240);
    assert.ok(log.messages.debug.every(message => message.startsWith('Status update - mode:Temperature ')));
    accessory.logStatus({ ...status, targetTemperature: 21 });
    accessory.logStatus({ ...status, mode: OperationMode.Off, guardFlameOn: false });
    assert.equal(log.messages.info.length, debugMode ? 243 : 3);
    accessory.logStatus({ ...status, mode: OperationMode.Off, guardFlameOn: false });
    assert.equal(log.messages.info.length, debugMode ? 243 : 3, 'idle repeats stay debug only');
    assert.equal(log.messages.debug.length, debugMode ? 1 : 241);
    assert.match(log.messages.debug.at(-1), /^Status update - mode:Off /);
  }
});


test('controller safety-cap warning is throttled at its real call site', async t => {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const log = logger();
  const controller = Object.create(FireplaceController.prototype);
  Object.assign(controller, { log, warn: createWarningLogger(log, () => now),
    lastStatus: { mode: OperationMode.Temperature }, setTemperatureValue: async () => {} });
  await controller.setTemperature(30);
  now = 299999;
  await controller.setTemperature(30);
  assert.equal(log.messages.warn.length, 1);
  now = 300000;
  await controller.setTemperature(30);
  assert.equal(log.messages.warn.length, 2);
});

test('shutdown callers join confirmation even when hardware reports shutting down', async () => {
  const controller = Object.create(FireplaceController.prototype);
  let release;
  const commands = [];
  Object.assign(controller, { log: logger(), shuttingDown: true, emit: () => {},
    sendCommand: c => commands.push(c), delay: () => new Promise(r => { release = r; }),
    waitForNextStatus: async () => ({ guardFlameOn: false }) });
  let settled = 0;
  const first = controller.guardFlameOff().then(v => { settled++; return v; });
  const second = controller.guardFlameOff().then(v => { settled++; return v; });
  await Promise.resolve();
  assert.equal(settled, 0, 'shutdown must not report success before confirmation');
  release();
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.equal(commands.filter(c => c === '303303').length, 1, 'one shared confirmation loop');
});

test('fractional temperatures encode identically to rounded integer tenths', () => {
  const { TemperatureRangeUtils } = require('../dist/models/temperatureRange');
  for (const value of [20.04, 20.06, 20.15, 25.599, 26.49]) {
    const encoded = TemperatureRangeUtils.toBits(value);
    assert.equal(encoded, TemperatureRangeUtils.toBits(Math.round(value * 10) / 10));
    assert.match(encoded, /^[0-9a-f]{5}$/i);
  }
});

test('rejected requests release the queue and retry through the failure path', async () => {
  const { RequestController } = require('../dist/controllers/requestController');
  const controller = new RequestController(logger(), {
    request: async () => { throw new Error('synthetic transport failure'); },
  });
  const scheduled = [];
  controller.scheduleRequest = (request, delay) => scheduled.push({ request, delay });
  const request = { temperature: 20 };
  await controller.sendRequest(request);
  assert.equal(controller.busy, false);
  assert.deepEqual(scheduled, [{ request, delay: 90000 }]);
  controller.fireplace.request = async () => true;
  await controller.sendRequest(request);
  assert.equal(controller.retryCount, 0);
});

test('status timeout never substitutes a stale receiver packet', async () => {
  const controller = new EventEmitter();
  controller.lastStatus = { guardFlameOn: true, igniting: false };
  assert.equal(await FireplaceController.prototype.waitForNextStatus.call(controller, 1), undefined);
  assert.equal(controller.listenerCount('status'), 0);
});

test('unconfirmed ignition is distinct from hard lockout and blocks retries until fresh status', async () => {
  const { IgnitionTracker } = require('../dist/controllers/ignitionTracker');
  const controller = Object.create(FireplaceController.prototype);
  let attempts = 0;
  Object.assign(controller, { log: logger(), ignitionTracker: new IgnitionTracker(logger()),
    sendCommand: () => { attempts++; }, waitForIgnitionOutcome: async () => 'unknown',
    emit: () => {}, ignitionAbortRequested: false });
  assert.equal(await controller.igniteFireplace(), false);
  assert.equal(controller.ignitionTracker.getHistory()[0].outcome, 'unknown');
  assert.equal(controller.isLockoutActive(), false);
  assert.equal(attempts, 1);
  assert.equal(await controller.igniteFireplace(), false);
  assert.equal(attempts, 1, 'unknown state must not start another attempt');
  controller.enforceNoManualMode = () => {};
  controller.processStatusResponse('0'.repeat(106));
  controller.waitForIgnitionOutcome = async () => 'success';
  assert.equal(await controller.igniteFireplace(), true);
  assert.equal(attempts, 2);
});

test('ignition timeout without a final fresh response is unknown', async t => {
  const { IgnitionTracker } = require('../dist/controllers/ignitionTracker');
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const controller = Object.create(FireplaceController.prototype);
  Object.assign(controller, { log: logger(), sendCommand: () => {},
    delay: async ms => { now += ms; },
    waitForNextStatus: async ms => { now += ms; return undefined; } });
  assert.equal(await controller.waitForIgnitionOutcome(1, IgnitionTracker.MAX_ATTEMPTS), 'unknown');
});


test('temperature HomeKit state follows confirmed burner output', () => {
  const accessory = Object.create(FireplacePlatformAccessory.prototype);
  accessory.platform = { Characteristic: { CurrentHeaterCoolerState: { IDLE: 1, HEATING: 2, INACTIVE: 0 } } };
  accessory.request = { currentRequest: () => undefined };
  const status = { mode: OperationMode.Temperature, guardFlameOn: true, burnerOutput: 128 };
  assert.equal(accessory.heaterCoolerStateValue(status), 2);
  assert.equal(accessory.heaterCoolerStateValue({ ...status, burnerOutput: 0 }), 1);
  assert.equal(accessory.heaterCoolerStateValue({ ...status, guardFlameOn: false }), 1);
  accessory.request.currentRequest = () => ({ mode: OperationMode.Temperature });
  assert.equal(accessory.heaterCoolerStateValue(status), 2);
});


test('package packing rebuilds a stale entry point without platform-specific shims or cleanup', t => {
  const fs = require('node:fs');
  const path = require('node:path');
  const os = require('node:os');
  const spawn = t.mock.method(require('node:child_process'), 'execFileSync');
  const symlink = t.mock.method(fs, 'symlinkSync');
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'valor-pack-'));
  const root = path.resolve(__dirname, '..');
  for (const file of ['package.json', 'tsconfig.json', 'src', '.npmignore', 'scripts', '.nvmrc']) {
    fs.cpSync(path.join(root, file), path.join(fixture, file), { recursive: true });
  }
  for (const privateFile of ['.claude/sentinel.json', '.cursor/sentinel.md', 'AGENTS.md', 'test/sentinel.cjs']) {
    const sentinel = path.join(fixture, privateFile);
    fs.mkdirSync(path.dirname(sentinel), { recursive: true });
    fs.writeFileSync(sentinel, 'synthetic private packaging sentinel');
  }
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(fixture, 'node_modules'), 'junction');
  fs.mkdirSync(path.join(fixture, 'dist'));
  fs.writeFileSync(path.join(fixture, 'dist/index.js'), '// stale sentinel');
  try {
    const packed = require('node:child_process').execFileSync(process.execPath, [process.env.npm_execpath, 'pack', '--json'],
      { cwd: fixture, stdio: 'pipe' });
    const files = new Set(JSON.parse(packed.toString())[0].files.map(file => file.path));
    for (const module of ['index', 'logging', 'platform', 'platformAccessory', 'controllers/fireplaceController',
      'controllers/requestController', 'controllers/serviceController', 'controllers/ignitionTracker',
      'models/fireplaceStatus', 'models/operationMode', 'models/temperatureRange']) {
      assert.ok(files.has(`dist/${module}.js`), `tarball must contain compiled ${module}`);
    }
    assert.ok(!files.has('.nvmrc'), 'tarball must omit the development Node configuration');
    assert.ok(!files.has('AGENTS.md'), 'tarball must omit private repository instructions');
    assert.ok([...files].every(file => !/^(\.claude|\.cursor)\//.test(file)),
      'tarball must omit private agent and editor files');
    assert.ok([...files].every(file => !/^(scripts|src|test|node_modules)\//.test(file)),
      'tarball must omit source and development tooling');
    assert.doesNotMatch(fs.readFileSync(path.join(fixture, 'dist/index.js'), 'utf8'), /stale sentinel/);
    assert.ok(fs.existsSync(path.join(fixture, 'dist/controllers/fireplaceController.js')));
    assert.equal(symlink.mock.calls[0].arguments[2], 'junction');
    assert.equal(spawn.mock.calls[0].arguments[0], process.execPath);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
  assert.equal(spawn.mock.callCount(), 1, 'cleanup must not spawn a platform utility');
  assert.equal(fs.existsSync(fixture), false);
});

test('publish verification retries missing and wrong versions and rejects exhaustion', async () => {
  const { verifyPublished } = require('../scripts/verify-published.cjs');
  const calls = [];
  const results = [new Error('not propagated'), '2.0.0', '2.1.8'];
  const query = (name, version) => {
    calls.push([name, version]);
    const result = results.shift();
    if (result instanceof Error) throw result;
    return result;
  };
  let waits = 0;
  await verifyPublished('v2.1.8', query, async () => { waits++; });
  assert.deepEqual(calls, Array(3).fill(['homebridge-valor-fireplace', '2.1.8']));
  assert.equal(waits, 2);
  await assert.rejects(verifyPublished('v2.1.8', () => '2.0.0', async () => {}), /not available/);
});

test('CI exercises ESLint-compatible development minimums without narrowing runtime support', () => {
  const fs = require('node:fs');
  const pkg = require('../package.json');
  const workflow = fs.readFileSync(require('node:path').join(__dirname, '../.github/workflows/build.yml'), 'utf8');
  assert.match(workflow, /20\.19\.0/);
  assert.match(workflow, /22\.13\.0/);
  assert.match(pkg.engines.node, /20\.18\.0/);
});


test('Off request propagates an unconfirmed shutdown even when mode already reads Off', async () => {
  const controller = Object.create(FireplaceController.prototype);
  Object.assign(controller, { guardFlameOff: async () => false, delay: async () => {},
    lastStatus: { mode: OperationMode.Off }, log: logger() });
  assert.equal(await controller.applyRequest({ mode: OperationMode.Off }, OperationMode.Off), false);
  assert.equal(await controller.setMode({ mode: OperationMode.Off }), false);
});

test('fresh ongoing ignition at the deadline remains unknown', async t => {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const controller = Object.create(FireplaceController.prototype);
  Object.assign(controller, { log: logger(), sendCommand: () => {},
    delay: async ms => { now += ms; },
    waitForNextStatus: async () => ({ igniting: true, guardFlameOn: false }) });
  assert.equal(await controller.waitForIgnitionOutcome(1, 4), 'unknown');
});

test('only terminal poll outcomes resolve persisted ignition uncertainty across restart', async t => {
  const fs = require('node:fs');
  const path = require('node:path');
  const storage = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'valor-outcomes-'));
  t.after(() => fs.rmSync(storage, { recursive: true, force: true }));
  t.mock.method(FireplaceController.prototype, 'startStatusSubscription', () => {});
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const scenarios = [
    { name: 'timeout', bits: undefined, abort: false, outcome: 'unknown' },
    { name: 'still igniting', bits: '0010', abort: false, outcome: 'unknown' },
    { name: 'Off mid-poll without packet', bits: undefined, abort: true, outcome: 'unknown' },
    { name: 'Off mid-poll with ignition progress', bits: '0010', abort: true, outcome: 'unknown' },
    { name: 'shutdown transition', bits: '0100', abort: false, outcome: 'unknown' },
    { name: 'flame with ignition transition', bits: '0090', abort: false, outcome: 'unknown' },
    { name: 'flame with shutdown transition', bits: '0180', abort: true, outcome: 'unknown' },
    { name: 'terminal on', bits: '0080', abort: false, outcome: 'success' },
    { name: 'terminal off', bits: '0000', abort: true, outcome: 'aborted' },
    { name: 'terminal off without abort', bits: '0000', abort: false, outcome: 'soft-fail' },
  ];
  for (const [index, scenario] of scenarios.entries()) {
    const makeController = () => new FireplaceController(logger(),
      { context: { device: { ip: `192.0.2.${index + 1}` } } }, { api: { user: { storagePath: () => storage } } });
    const controller = makeController();
    controller.delay = async ms => { now += ms; };
    controller.guardFlameOff = async () => false;
    controller.delayWithAbort = async () => { controller.abortIgnition(); return true; };
    controller.sendCommand = command => {
      if (command === '314103') {
        assert.equal(makeController().ignitionOutcomeUnknown, true, 'uncertainty must persist before Ignite');
      }
    };
    controller.waitForNextStatus = async () => {
      now += 90000;
      if (scenario.abort) controller.abortIgnition();
      if (scenario.bits === undefined) return undefined;
      controller.processStatusResponse('0'.repeat(16) + scenario.bits + '0'.repeat(86));
      return controller.status();
    };
    await controller.igniteFireplace();
    assert.equal(controller.ignitionTracker.getHistory().at(-1).outcome, scenario.outcome, scenario.name);
    const restarted = makeController();
    const unknown = scenario.outcome === 'unknown';
    assert.equal(restarted.ignitionOutcomeUnknown, unknown, scenario.name);
    let ignites = 0;
    restarted.delay = async () => {};
    restarted.setTemperature = async () => {};
    restarted.sendCommand = command => {
      if (command === '314103') ignites++;
      if (command === '303303') restarted.processStatusResponse('0'.repeat(16) + '0080' + '0'.repeat(86));
    };
    await restarted.setMode({ mode: OperationMode.Temperature });
    assert.equal(ignites, unknown ? 0 : 1, scenario.name);
    if (unknown) {
      restarted.processStatusResponse('0'.repeat(16) + '0010' + '0'.repeat(86));
      assert.equal(restarted.ignitionOutcomeUnknown, true, 'progress cannot clear uncertainty');
      restarted.processStatusResponse('0'.repeat(106));
      assert.equal(await restarted.igniteFireplace(), true, scenario.name);
      assert.equal(ignites, 1, scenario.name);
    }
  }
});


test('a rejected On cannot replace a newer Off or postpone its debounce timer', async () => {
  const { RequestController } = require('../dist/controllers/requestController');
  let rejectOn;
  const requests = [];
  const controller = new RequestController(logger(), {
    abortIgnition: () => {},
    request: request => {
      requests.push(request);
      if (requests.length === 1) return new Promise((_, reject) => { rejectOn = reject; });
      return Promise.resolve(true);
    },
  });
  try {
    controller.setMode(OperationMode.Temperature);
    const inFlight = controller.sendRequest(controller.currentRequest());
    controller.setMode(OperationMode.Off);
    const offTimer = controller.sendTask;
    rejectOn(new Error('synthetic transport failure'));
    await inFlight;
    assert.equal(controller.busy, false);
    assert.equal(controller.currentRequest().mode, OperationMode.Off);
    assert.equal(controller.sendTask, offTimer, 'preserve the newer debounce deadline');
    await controller.sendRequest(controller.currentRequest());
    assert.deepEqual(requests.map(request => request.mode), [OperationMode.Temperature, OperationMode.Off]);
  } finally {
    controller.clearScheduledTask();
  }
});

test('controllers sharing storage restore unknown ignition independently', async t => {
  const fs = require('node:fs');
  const path = require('node:path');
  const storage = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'valor-history-'));
  t.mock.method(FireplaceController.prototype, 'startStatusSubscription', () => {});
  t.after(() => fs.rmSync(storage, { recursive: true, force: true }));
  const makeController = ip => new FireplaceController(logger(), { context: { device: { ip } } },
    { api: { user: { storagePath: () => storage } } });
  const first = makeController('192.0.2.10');
  const second = makeController('192.0.2.20');
  first.ignitionTracker.recordAttemptStart(1, 4, 'synthetic');
  first.ignitionTracker.recordUnknown(90000, '0000');
  second.ignitionTracker.recordAttemptStart(1, 4, 'synthetic');
  second.ignitionTracker.recordSuccess(10000, '0080');
  const restartedFirst = makeController('192.0.2.10');
  const restartedSecond = makeController('192.0.2.20');
  let ignites = 0;
  restartedFirst.sendCommand = () => { ignites++; };
  restartedFirst.waitForIgnitionOutcome = async () => 'success';
  assert.equal(await restartedFirst.igniteFireplace(), false);
  assert.equal(ignites, 0);
  assert.equal(restartedSecond.ignitionOutcomeUnknown, false);
  restartedFirst.processStatusResponse('0'.repeat(106));
  assert.equal(await restartedFirst.igniteFireplace(), true);
  assert.equal(ignites, 1);
});


test('the Active characteristic forwards explicit Off while cached mode is Off during ignition', () => {
  const { RequestController } = require('../dist/controllers/requestController');
  const accessory = Object.create(FireplacePlatformAccessory.prototype);
  const characteristics = new Map();
  const characteristic = name => {
    if (!characteristics.has(name)) characteristics.set(name, {
      value: 1, onGet() { return this; }, onSet(setter) { this.setter = setter; return this; },
    });
    return characteristics.get(name);
  };
  let aborted = 0;
  accessory.platform = { log: logger(), Characteristic: {
    Active: { ACTIVE: 1, INACTIVE: 0 }, TargetHeaterCoolerState: { AUTO: 0, HEAT: 1 },
  } };
  accessory.service = new Proxy({}, { get: (_, name) => () => characteristic(name) });
  accessory.getStatus = () => ({ mode: OperationMode.Off, igniting: true, guardFlameOn: false });
  accessory.auxFanEnabled = true;
  accessory.request = new RequestController(logger(), { abortIgnition: () => { aborted++; } });
  try {
    accessory.subscribeService();
    characteristic('activeCharacteristic').setter(0);
    assert.equal(aborted, 1);
    assert.equal(accessory.request.currentRequest().mode, OperationMode.Off);
  } finally {
    accessory.request.clearScheduledTask();
  }
});

test('shutdown waits through a fresh still-igniting packet until ignition and pilot clear', async t => {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const controller = Object.create(FireplaceController.prototype);
  let polls = 0;
  Object.assign(controller, { log: logger(), sendCommand: () => {}, emit: () => {},
    delay: async ms => { now += ms; },
    waitForNextStatus: async () => ({ guardFlameOn: false, igniting: ++polls === 1 }) });
  assert.equal(await controller.guardFlameOff(), true);
  assert.equal(polls, 2, 'an unlit pilot during ignition is not shutdown confirmation');
});

test('an On during shutdown retries after settling and can be superseded by Off', async () => {
  const { RequestController } = require('../dist/controllers/requestController');
  const fireplace = Object.create(FireplaceController.prototype);
  let ignites = 0;
  Object.assign(fireplace, { log: logger(), lastStatus: { mode: OperationMode.Off,
    guardFlameOn: false, shuttingDown: true }, ignitionTracker: { hasRecentHardLockout: () => false, canOperate: () => true },
    abortIgnition: () => {}, stopStatusSubscription: () => {}, startStatusSubscription: () => {},
    delay: async () => {}, setTemperature: async () => {},
    igniteFireplace: async function () {
      if (this.lastStatus.shuttingDown) return false;
      ignites++;
      return true;
    }, guardFlameOff: async () => true });
  const queue = new RequestController(logger(), fireplace);
  const delays = [];
  const schedule = queue.scheduleRequest.bind(queue);
  queue.scheduleRequest = (request, delay = 10000) => {
    delays.push(delay);
    schedule(request, delay);
  };
  try {
    queue.setMode(OperationMode.Temperature);
    await queue.sendRequest(queue.currentRequest());
    assert.equal(ignites, 0);
    assert.equal(queue.currentRequest().mode, OperationMode.Temperature);
    assert.equal(delays.at(-1), 90000);
    fireplace.lastStatus.shuttingDown = false;
    await queue.sendRequest(queue.currentRequest());
    assert.equal(ignites, 1, 'the deferred On runs after the receiver settles');
    fireplace.lastStatus.shuttingDown = true;
    queue.setMode(OperationMode.Temperature);
    await queue.sendRequest(queue.currentRequest());
    queue.setMode(OperationMode.Off);
    fireplace.lastStatus.shuttingDown = false;
    await queue.sendRequest(queue.currentRequest());
    assert.equal(ignites, 1, 'Off replaces a pending deferred On');
  } finally {
    queue.clearScheduledTask();
  }
});

test('legacy hard lockout is restored on upgrade and scoped history takes precedence', t => {
  const { IgnitionTracker } = require('../dist/controllers/ignitionTracker');
  const fs = require('node:fs');
  const path = require('node:path');
  const storage = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'valor-legacy-'));
  t.after(() => fs.rmSync(storage, { recursive: true, force: true }));
  const legacy = new IgnitionTracker(logger(), storage);
  legacy.recordAttemptStart(1, 4, 'synthetic');
  legacy.recordHardLockout(90000, '0010');
  const receiver = new IgnitionTracker(logger(), storage, '192.0.2.30');
  assert.equal(receiver.hasRecentHardLockout(), true, 'legacy safety state survives upgrade');
  assert.throws(() => receiver.recordAttemptStart(1, 4, 'synthetic'), /lockout/);
  // Model an explicit operator repair after recovery, not an automatic retry.
  fs.writeFileSync(receiver.filePath, JSON.stringify({ history: [{ ...receiver.getHistory().at(-1),
    outcome: 'success', finishedAtIso: '2026-01-01T00:01:00.000Z', durationMs: 10000, finalStatusBits: '0080' }] }));
  assert.equal(new IgnitionTracker(logger(), storage).hasRecentHardLockout(), true);
  assert.equal(new IgnitionTracker(logger(), storage, '192.0.2.30').hasRecentHardLockout(), false,
    'scoped recovery takes precedence over obsolete shared lockout');
});


test('malformed receiver fields cannot clear unknown ignition or confirm a transition', async () => {
  const { IgnitionTracker } = require('../dist/controllers/ignitionTracker');
  const valid = '0'.repeat(106);
  const malformed = [];
  for (const [offset, replacement] of [[16, 'gggg'], [14, 'zz'], [24, 'z'], [28, 'zzzz'], [32, 'zzzz'], [104, 'zz']]) {
    malformed.push(valid.slice(0, offset) + replacement + valid.slice(offset + replacement.length));
  }
  malformed.push(valid.slice(1), valid + '0');
  for (const packet of malformed) {
    const controller = new EventEmitter();
    Object.setPrototypeOf(controller, FireplaceController.prototype);
    const cached = { mode: OperationMode.Off, guardFlameOn: false, igniting: false };
    const contact = new Date(0);
    let events = 0;
    Object.assign(controller, { log: logger(), ignitionTracker: new IgnitionTracker(logger()),
      ignitionOutcomeUnknown: true, lastStatus: cached, lastContact: contact,
      enforceNoManualMode: () => {}, sendCommand: () => assert.fail('unexpected ignition'),
    });
    controller.on('status', () => { events++; });
    const confirmation = controller.waitForNextStatus(1);
    controller.processStatusResponse(packet);
    assert.equal(await confirmation, undefined);
    assert.equal(controller.lastStatus, cached);
    assert.equal(controller.lastContact, contact);
    assert.equal(controller.ignitionOutcomeUnknown, true);
    assert.equal(events, 0);
    assert.equal(await controller.igniteFireplace(), false);
    const fresh = controller.waitForNextStatus(1);
    controller.processStatusResponse(valid);
    assert.equal(await fresh, controller.lastStatus);
    assert.equal(controller.ignitionOutcomeUnknown, false);
    assert.equal(events, 1);
  }
});

test('a new On with an unknown ignition outcome retries after fresh settled status', async () => {
  const { RequestController } = require('../dist/controllers/requestController');
  const fireplace = Object.create(FireplaceController.prototype);
  let ignites = 0;
  Object.assign(fireplace, { log: logger(), ignitionOutcomeUnknown: true,
    lastStatus: { mode: OperationMode.Off, guardFlameOn: false, igniting: false, shuttingDown: false },
    ignitionTracker: { hasRecentHardLockout: () => false, canOperate: () => true }, emit: () => {}, enforceNoManualMode: () => {},
    stopStatusSubscription: () => {}, startStatusSubscription: () => {}, delay: async () => {},
    setTemperature: async () => {}, igniteFireplace: async function () {
      if (this.ignitionOutcomeUnknown) return false;
      ignites++;
      return true;
    } });
  const queue = new RequestController(logger(), fireplace);
  const delays = [];
  const schedule = queue.scheduleRequest.bind(queue);
  queue.scheduleRequest = (request, delay = 10000) => { delays.push(delay); schedule(request, delay); };
  try {
    queue.setMode(OperationMode.Temperature);
    await queue.sendRequest(queue.currentRequest());
    assert.equal(ignites, 0);
    assert.equal(queue.currentRequest().mode, OperationMode.Temperature);
    assert.equal(delays.at(-1), 90000);
    fireplace.processStatusResponse('0'.repeat(106));
    await queue.sendRequest(queue.currentRequest());
    assert.equal(ignites, 1);
    assert.equal(queue.currentRequest(), undefined);
  } finally {
    queue.clearScheduledTask();
  }
});


test('an Active write replaces a retained Off even when cached receiver mode is Temperature', async () => {
  const { RequestController } = require('../dist/controllers/requestController');
  const accessory = Object.create(FireplacePlatformAccessory.prototype);
  const characteristics = new Map();
  const characteristic = name => {
    if (!characteristics.has(name)) characteristics.set(name, {
      value: 1, onGet() { return this; }, onSet(setter) { this.setter = setter; return this; },
    });
    return characteristics.get(name);
  };
  const sent = [];
  accessory.platform = { log: logger(), Characteristic: {
    Active: { ACTIVE: 1, INACTIVE: 0 }, TargetHeaterCoolerState: { AUTO: 0, HEAT: 1 },
  } };
  accessory.service = new Proxy({}, { get: (_, name) => () => characteristic(name) });
  accessory.getStatus = () => ({ mode: OperationMode.Temperature, guardFlameOn: true });
  accessory.auxFanEnabled = true;
  accessory.request = new RequestController(logger(), { abortIgnition: () => {},
    request: async request => { sent.push(request.mode); return request.mode !== OperationMode.Off; } });
  try {
    accessory.subscribeService();
    characteristic('activeCharacteristic').setter(0);
    await accessory.request.sendRequest(accessory.request.currentRequest());
    assert.equal(accessory.request.currentRequest().mode, OperationMode.Off);
    characteristic('activeCharacteristic').setter(1);
    assert.equal(accessory.request.currentRequest().mode, OperationMode.Temperature);
    await accessory.request.sendRequest(accessory.request.currentRequest());
    assert.deepEqual(sent, [OperationMode.Off, OperationMode.Temperature]);
  } finally {
    accessory.request.clearScheduledTask();
  }
});

test('a same-mode On stays queued while a controller-initiated shutdown is pending', async () => {
  const { RequestController } = require('../dist/controllers/requestController');
  const fireplace = Object.create(FireplaceController.prototype);
  let finishShutdown;
  let ignites = 0;
  Object.assign(fireplace, { log: logger(), lastStatus: { mode: OperationMode.Temperature, guardFlameOn: true },
    pendingShutdown: new Promise(resolve => { finishShutdown = resolve; }),
    ignitionTracker: { hasRecentHardLockout: () => false, canOperate: () => true },
    startStatusSubscription: () => {}, stopStatusSubscription: () => {}, delay: async () => {},
    setTemperature: async () => {}, igniteFireplace: async () => { ignites++; return true; } });
  const queue = new RequestController(logger(), fireplace);
  const delays = [];
  const schedule = queue.scheduleRequest.bind(queue);
  queue.scheduleRequest = (request, delay = 10000) => { delays.push(delay); schedule(request, delay); };
  try {
    queue.setMode(OperationMode.Temperature);
    await queue.sendRequest(queue.currentRequest());
    assert.equal(queue.currentRequest().mode, OperationMode.Temperature);
    assert.equal(delays.at(-1), 90000);
    assert.equal(ignites, 0);
    fireplace.lastStatus = { mode: OperationMode.Off, guardFlameOn: false };
    finishShutdown(true);
    fireplace.pendingShutdown = undefined;
    await queue.sendRequest(queue.currentRequest());
    assert.equal(ignites, 1);
    assert.equal(queue.currentRequest(), undefined);
  } finally {
    queue.clearScheduledTask();
    finishShutdown(true);
  }
});


function activeSetterHarness(fireplace) {
  const { RequestController } = require('../dist/controllers/requestController');
  const accessory = Object.create(FireplacePlatformAccessory.prototype);
  const characteristics = new Map();
  const characteristic = name => {
    if (!characteristics.has(name)) characteristics.set(name, {
      value: 1, onGet(getter) { this.getter = getter; return this; },
      onSet(setter) { this.setter = setter; return this; },
    });
    return characteristics.get(name);
  };
  accessory.platform = { log: logger(), Characteristic: {
    Active: { ACTIVE: 1, INACTIVE: 0 }, TargetHeaterCoolerState: { AUTO: 0, HEAT: 1 },
  }, api: { hap: { HapStatusError: class extends Error {}, HAPStatus: {
    SERVICE_COMMUNICATION_FAILURE: -70402, RESOURCE_BUSY: -70403,
  } } } };
  accessory.service = new Proxy({}, { get: (_, name) => () => characteristic(name) });
  accessory.fireplace = fireplace;
  accessory.auxFanEnabled = true;
  accessory.request = new RequestController(logger(), fireplace);
  accessory.subscribeService();
  return { accessory, active: characteristic('activeCharacteristic') };
}

test('real Active Off replaces a retained On while receiver status is unreachable', async () => {
  let reachable = false;
  let aborts = 0;
  const delivered = [];
  const { accessory, active } = activeSetterHarness({
    reachable: () => reachable, status: () => ({ mode: OperationMode.Off }),
    abortIgnition: () => { aborts++; }, request: async request => {
      if (!reachable) return false;
      delivered.push(request.mode);
      return true;
    },
  });
  try {
    accessory.request.setMode(OperationMode.Temperature);
    await accessory.request.sendRequest(accessory.request.currentRequest());
    assert.equal(accessory.request.currentRequest().mode, OperationMode.Temperature);
    assert.throws(() => active.getter(), 'the real status getter must fail while unreachable');
    assert.doesNotThrow(() => active.setter(0));
    assert.equal(aborts, 1);
    assert.equal(accessory.request.currentRequest().mode, OperationMode.Off);
    reachable = true;
    await accessory.request.sendRequest(accessory.request.currentRequest());
    assert.deepEqual(delivered, [OperationMode.Off], 'recovery must never deliver the canceled On');
  } finally {
    accessory.request.clearScheduledTask();
  }
});

test('real Active On is retained during a controller-initiated shutdown with cached Temperature', async () => {
  const fireplace = Object.create(FireplaceController.prototype);
  let finishShutdown;
  let ignites = 0;
  Object.assign(fireplace, { log: logger(), lastStatus: { mode: OperationMode.Temperature, guardFlameOn: true },
    reachable: () => true, pendingShutdown: new Promise(resolve => { finishShutdown = resolve; }),
    ignitionTracker: { hasRecentHardLockout: () => false, canOperate: () => true },
    startStatusSubscription: () => {}, stopStatusSubscription: () => {}, delay: async () => {},
    setTemperature: async () => {}, igniteFireplace: async () => { ignites++; return true; } });
  const { accessory, active } = activeSetterHarness(fireplace);
  try {
    assert.equal(accessory.request.currentRequest(), undefined, 'shutdown has no queued Off');
    active.setter(1);
    assert.equal(accessory.request.currentRequest().mode, OperationMode.Temperature);
    await accessory.request.sendRequest(accessory.request.currentRequest());
    assert.equal(accessory.request.currentRequest().mode, OperationMode.Temperature);
    assert.equal(ignites, 0);
    fireplace.lastStatus = { mode: OperationMode.Off, guardFlameOn: false };
    finishShutdown(true);
    fireplace.pendingShutdown = undefined;
    await accessory.request.sendRequest(accessory.request.currentRequest());
    assert.equal(ignites, 1);
    assert.equal(accessory.request.currentRequest(), undefined);
  } finally {
    accessory.request.clearScheduledTask();
    finishShutdown(true);
  }
});

test('actual checkout npm pack contains only runtime output and public package metadata', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { execFileSync } = require('node:child_process');
  const destination = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'valor-actual-pack-'));
  try {
    const packed = execFileSync(process.execPath, [process.env.npm_execpath, 'pack', '--json',
      '--pack-destination', destination], { cwd: path.resolve(__dirname, '..'), stdio: 'pipe' });
    const files = JSON.parse(packed.toString())[0].files.map(file => file.path);
    const metadata = new Set(['package.json', 'config.schema.json', 'README.md', 'LICENSE', 'CHANGELOG.md']);
    for (const file of files) {
      assert.ok(metadata.has(file) || /^dist\/.+\.(?:js(?:\.map)?|d\.ts(?:\.map)?)$/.test(file),
        `unexpected published file: ${file}`);
    }
    for (const file of [...metadata, 'dist/index.js', 'dist/controllers/fireplaceController.js',
      'dist/controllers/requestController.js', 'dist/controllers/serviceController.js']) {
      assert.ok(files.includes(file), `missing published file: ${file}`);
    }
  } finally {
    fs.rmSync(destination, { recursive: true, force: true });
  }
});


test('merged mode and aux requests recheck uncertainty immediately before aux', async () => {
  for (const mode of [OperationMode.Temperature, OperationMode.Off]) {
    for (const transitionDuringDelay of [false, true]) {
      const controller = Object.create(FireplaceController.prototype);
      let auxCommands = 0;
      let delays = 0;
      const transition = () => {
        if (mode === OperationMode.Off) controller.pendingShutdown = true;
        else controller.ignitionOutcomeUnknown = true;
      };
      Object.assign(controller, {
        log: logger(), ignitionTracker: { canOperate: () => true },
        setMode: async () => { if (!transitionDuringDelay) transition(); return transitionDuringDelay; },
        guardFlameOff: async () => { if (!transitionDuringDelay) transition(); return transitionDuringDelay; },
        delay: async () => { if (++delays === 2 && transitionDuringDelay) transition(); },
        sendCommand: () => { auxCommands++; },
      });
      assert.equal(await controller.applyRequest({ mode, auxOn: true }, OperationMode.Manual), false);
      assert.equal(auxCommands, 0, 'unresolved mode transition must defer merged aux');
    }
  }
});

test('history updates replace atomically and failed writes preserve the restart guard', t => {
  const fs = require('node:fs');
  const { IgnitionTracker } = require('../dist/controllers/ignitionTracker');
  const files = new Map();
  t.mock.method(fs, 'existsSync', name => files.has(name));
  t.mock.method(fs, 'readFileSync', name => {
    if (!files.has(name)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    return files.get(name);
  });
  let failWrite = false;
  t.mock.method(fs, 'writeFileSync', (name, payload) => {
    files.set(name, failWrite ? '{' : payload);
    if (failWrite) throw new Error('synthetic disk full');
  });
  t.mock.method(fs, 'renameSync', (from, to) => { files.set(to, files.get(from)); files.delete(from); });
  t.mock.method(fs, 'unlinkSync', name => files.delete(name));
  const tracker = new IgnitionTracker(logger(), '/synthetic-storage');
  tracker.recordAttemptStart(1, 4, 'synthetic');
  const saved = files.get('/synthetic-storage/valor-ignition-history.json');
  failWrite = true;
  tracker.recordUnknown(90000, '0000');
  assert.equal(files.get('/synthetic-storage/valor-ignition-history.json'), saved);
  assert.equal(files.size, 2, 'only the original history and its required marker remain');
  assert.equal(new IgnitionTracker(logger(), '/synthetic-storage').getHistory().at(-1).outcome, 'unknown');
});

test('unreadable or malformed history restores an unknown restart guard', t => {
  const fs = require('node:fs');
  const { IgnitionTracker } = require('../dist/controllers/ignitionTracker');
  t.mock.method(fs, 'existsSync', () => true);
  let contents;
  t.mock.method(fs, 'readFileSync', () => {
    if (contents instanceof Error) throw contents;
    return contents;
  });
  for (contents of ['{', '{}', '{"history":[null]}', '{"history":[{"outcome":"invalid"}]}',
    Object.assign(new Error('synthetic denied'), { code: 'EACCES' })]) {
    const tracker = new IgnitionTracker(logger(), '/synthetic-storage');
    assert.equal(tracker.getHistory().at(-1)?.outcome, 'unknown');
  }
});


test('merged Off and aux waits for confirmed shutdown even after the pending flag clears', async t => {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const controller = Object.create(FireplaceController.prototype);
  const commands = [];
  Object.assign(controller, {
    log: logger(), lastStatus: { mode: OperationMode.Manual, guardFlameOn: true, igniting: false },
    delay: async ms => { now += ms; }, waitForNextStatus: async () => undefined,
    sendCommand: command => commands.push(command), emit: () => {},
    setAux: () => commands.push('aux'),
  });
  assert.equal(await controller.applyRequest({ mode: OperationMode.Off, auxOn: true }, OperationMode.Manual), false);
  assert.equal(controller.pendingShutdown, undefined, 'production shutdown cleanup must have run');
  assert.ok(commands.includes('313003'), 'explicit Off must still be sent');
  assert.equal(commands.includes('aux'), false, 'a shutdown timeout cannot authorize merged aux');
});

test('malformed history entries cannot erase a known hard lockout after terminal status', async t => {
  const fs = require('node:fs');
  t.mock.method(FireplaceController.prototype, 'startStatusSubscription', () => {});
  t.mock.method(fs, 'existsSync', () => true);
  let history;
  t.mock.method(fs, 'readFileSync', () => JSON.stringify({ history }));
  const lockout = { id: 2, attemptInSequence: 1, maxInSequence: 4,
    startedAtIso: '2026-01-01T00:00:00.000Z', finishedAtIso: '2026-01-01T00:01:30.000Z',
    durationMs: 90000, finalStatusBits: '0010', outcome: 'hard-fail', reason: 'synthetic' };
  for (history of [
    [{ outcome: 'soft-fail' }, lockout],
    [lockout, null],
    [lockout, { id: 3, outcome: 'success' }],
    ...['', '0000', '0010', '0090', '0180', 'zzzz', '80', '000080']
      .map(finalStatusBits => [lockout, { ...lockout, id: 3, outcome: 'success', finalStatusBits }]),
    ...['attemptInSequence', 'maxInSequence', 'startedAtIso', 'reason', 'finishedAtIso', 'durationMs', 'finalStatusBits']
      .map(field => [lockout, { ...lockout, id: 3, outcome: 'success', [field]: undefined }]),
    [{ ...lockout, id: undefined }],
  ]) {
    const controller = new FireplaceController(logger(), { context: { device: { ip: '192.0.2.40' } } },
      { api: { user: { storagePath: () => '/synthetic-storage' } } });
    let sends = 0;
    controller.sendCommand = () => { sends++; };
    controller.enforceNoManualMode = () => {};
    controller.waitForIgnitionOutcome = async () => 'success';
    controller.processStatusResponse('0'.repeat(106));
    assert.equal(controller.ignitionTracker.hasRecentHardLockout(), true);
    assert.equal(await controller.igniteFireplace(), false, 'terminal status cannot clear a restored hard lockout');
    assert.equal(sends, 0);
  }
});


test('atomic history replacement keeps history private under a permissive umask', t => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { IgnitionTracker } = require('../dist/controllers/ignitionTracker');
  const storage = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'valor-private-history-'));
  t.after(() => {
    for (const file of fs.readdirSync(storage)) fs.unlinkSync(path.join(storage, file));
    fs.rmdirSync(storage);
  });
  const historyFile = path.join(storage, 'valor-ignition-history.json');
  fs.writeFileSync(historyFile, JSON.stringify({ history: [] }), { mode: 0o600 });
  const previousUmask = process.umask(0o022);
  try {
    const tracker = new IgnitionTracker(logger(), storage);
    tracker.recordAttemptStart(1, 4, 'synthetic');
    assert.equal(fs.statSync(historyFile).mode & 0o777, 0o600);
    tracker.recordUnknown(90000, '0000');
    assert.equal(fs.statSync(historyFile).mode & 0o777, 0o600);
  } finally {
    process.umask(previousUmask);
  }
});


test('unreadable history cannot be replaced after terminal status and recovered lockouts still block ignition', async t => {
  const fs = require('node:fs');
  t.mock.method(FireplaceController.prototype, 'startStatusSubscription', () => {});
  let readError;
  let recoveredHistory = [];
  let scoped = true;
  t.mock.method(fs, 'existsSync', () => scoped);
  t.mock.method(fs, 'readFileSync', () => {
    if (readError) throw readError;
    return JSON.stringify({ history: recoveredHistory });
  });
  let writes = 0;
  let renames = 0;
  t.mock.method(fs, 'writeFileSync', name => { if (!name.endsWith('.required')) writes++; });
  t.mock.method(fs, 'renameSync', () => { renames++; });
  t.mock.method(fs, 'unlinkSync', () => {});
  for (scoped of [true, false]) {
    for (const code of ['EACCES', 'EIO']) {
      readError = Object.assign(new Error('synthetic history read failure'), { code });
      const controller = new FireplaceController(logger(), { context: { device: { ip: '192.0.2.50' } } },
        { api: { user: { storagePath: () => '/synthetic-storage' } } });
      let sends = 0;
      controller.sendCommand = () => { sends++; };
      controller.enforceNoManualMode = () => {};
      controller.waitForIgnitionOutcome = async () => 'success';
      controller.guardFlameOff = async () => true;
      controller.delay = async () => {};
      for (let attempt = 0; attempt < 2; attempt++) {
        controller.processStatusResponse('0'.repeat(106));
        assert.equal(await controller.igniteFireplace(), false);
        assert.equal(controller.setAux(true), false);
        assert.equal(await controller.applyRequest({ mode: OperationMode.Off, auxOn: false }, OperationMode.Off), false);
      }
      assert.equal(writes, 0, 'unreadable history must never be overwritten');
      assert.equal(renames, 0);
      assert.equal(sends, 0);
      readError = undefined;
      recoveredHistory = [{ id: 1, attemptInSequence: 1, maxInSequence: 4,
        startedAtIso: '2026-01-01T00:00:00.000Z', outcome: 'hard-fail', reason: 'synthetic' }];
      controller.processStatusResponse('0'.repeat(106));
      assert.equal(await controller.igniteFireplace(), false);
      assert.equal(controller.ignitionTracker.hasRecentHardLockout(), true);
      assert.equal(writes, 0);
      assert.equal(sends, 0);
    }
  }
  const { IgnitionTracker } = require('../dist/controllers/ignitionTracker');
  for (const explicitlyReset of [false, true]) {
    readError = Object.assign(new Error('synthetic history read failure'), { code: 'EACCES' });
    const tracker = new IgnitionTracker(logger(), '/synthetic-storage');
    recoveredHistory = [];
    readError = explicitlyReset ? Object.assign(new Error('synthetic reset'), { code: 'ENOENT' }) : undefined;
    const previousWrites = writes;
    if (explicitlyReset) {
      assert.throws(() => tracker.recordAttemptStart(1, 4, 'synthetic'));
      assert.equal(writes, previousWrites, 'missing-but-expected history remains blocked until operator recovery');
    } else {
      assert.doesNotThrow(() => tracker.recordAttemptStart(1, 4, 'synthetic'));
      assert.equal(writes, previousWrites + 1, 'readable safe history restores persistence');
    }
  }
});


test('hard lockout blocks direct and merged Off auxiliary commands after confirmed shutdown', async () => {
  const { IgnitionTracker } = require('../dist/controllers/ignitionTracker');
  const tracker = new IgnitionTracker(logger());
  tracker.recordAttemptStart(1, 4, 'synthetic');
  tracker.recordHardLockout(90000, '0010');
  const controller = Object.create(FireplaceController.prototype);
  const commands = [];
  Object.assign(controller, { log: logger(), ignitionTracker: tracker, delay: async () => {},
    guardFlameOff: async () => true, lastStatus: { mode: OperationMode.Off },
    sendCommand: command => commands.push(command) });
  assert.equal(await controller.applyRequest({ mode: OperationMode.Off, auxOn: true }, OperationMode.Manual), false);
  controller.setAux(false);
  assert.deepEqual(commands, []);
});

test('receiver history is retried after inaccessible startup without consulting legacy history', () => {
  const fs = require('node:fs');
  const { IgnitionTracker } = require('../dist/controllers/ignitionTracker');
  const originalRead = fs.readFileSync;
  const originalExists = fs.existsSync;
  const originalWrite = fs.writeFileSync;
  let inaccessible = true;
  const reads = [];
  let writes = 0;
  fs.existsSync = () => false;
  fs.readFileSync = name => {
    reads.push(name);
    if (inaccessible) throw Object.assign(new Error('synthetic inaccessible directory'), { code: 'EACCES' });
    if (name.endsWith('/valor-ignition-history.json')) throw Object.assign(new Error('missing legacy'), { code: 'ENOENT' });
    return JSON.stringify({ history: [{ id: 1, attemptInSequence: 1, maxInSequence: 4,
      startedAtIso: '2026-01-01T00:00:00.000Z', outcome: 'hard-fail', reason: 'synthetic' }] });
  };
  fs.writeFileSync = name => { if (!name.endsWith('.required')) writes++; };
  try {
    const tracker = new IgnitionTracker(logger(), '/synthetic-storage', '192.0.2.60');
    inaccessible = false;
    assert.throws(() => tracker.recordAttemptStart(1, 4, 'synthetic'));
    assert.equal(reads.some(name => name.endsWith('/valor-ignition-history.json')), false);
    assert.equal(writes, 0);
  } finally {
    fs.readFileSync = originalRead;
    fs.existsSync = originalExists;
    fs.writeFileSync = originalWrite;
  }
});

test('truncated and invalid history remains blocked after settled receiver status without replacement', async t => {
  const fs = require('node:fs');
  t.mock.method(FireplaceController.prototype, 'startStatusSubscription', () => {});
  t.mock.method(fs, 'existsSync', () => true);
  let contents;
  t.mock.method(fs, 'readFileSync', () => contents);
  let writes = 0;
  t.mock.method(fs, 'writeFileSync', name => { if (!name.endsWith('.required')) writes++; });
  t.mock.method(fs, 'renameSync', () => {});
  t.mock.method(fs, 'unlinkSync', () => {});
  for (contents of ['{"history":[{"outcome":"hard-fail"}', '{}', '{"history":[{"id":1,"outcome":"success"}]}']) {
    const controller = new FireplaceController(logger(), { context: { device: { ip: '192.0.2.70' } } },
      { api: { user: { storagePath: () => '/synthetic-storage' } } });
    let commands = 0;
    controller.sendCommand = () => { commands++; };
    controller.enforceNoManualMode = () => {};
    controller.waitForIgnitionOutcome = async () => 'success';
    controller.guardFlameOff = async () => true;
    controller.delay = async () => {};
    controller.processStatusResponse('0'.repeat(106));
    try { await controller.igniteFireplace(); } catch { /* Fail closed may report a persistence error. */ }
    try { controller.setAux(true); } catch { /* Both protected sends must remain blocked. */ }
    assert.equal(await controller.applyRequest({ mode: OperationMode.Off, auxOn: false }, OperationMode.Off), false);
    assert.equal(commands, 0);
    assert.equal(writes, 0);
  }
});


test('missing expected history stays blocked for ignition and aux across restart', async t => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { IgnitionTracker } = require('../dist/controllers/ignitionTracker');
  const storage = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'valor-required-history-'));
  t.after(() => {
    for (const file of fs.readdirSync(storage)) fs.unlinkSync(path.join(storage, file));
    fs.rmdirSync(storage);
  });
  const tracker = new IgnitionTracker(logger(), storage);
  tracker.recordAttemptStart(1, 4, 'synthetic');
  const historyFile = path.join(storage, 'valor-ignition-history.json');
  fs.unlinkSync(historyFile);
  for (const blockedTracker of [tracker, new IgnitionTracker(logger(), storage)]) {
    const controller = Object.create(FireplaceController.prototype);
    let sends = 0;
    Object.assign(controller, { log: logger(), ignitionTracker: blockedTracker, lastStatus: { mode: OperationMode.Off },
      sendCommand: () => { sends++; }, delay: async () => {}, guardFlameOff: async () => true });
    assert.equal(await controller.igniteFireplace(), false);
    assert.equal(controller.setAux(true), false);
    assert.equal(await controller.applyRequest({ mode: OperationMode.Off, auxOn: false }, OperationMode.Off), false);
    assert.equal(sends, 0);
    assert.equal(fs.existsSync(historyFile), false);
  }
});


test('healthy settled history permits direct and merged auxiliary controls', async () => {
  const { IgnitionTracker } = require('../dist/controllers/ignitionTracker');
  const controller = Object.create(FireplaceController.prototype);
  const commands = [];
  Object.assign(controller, { log: logger(), ignitionTracker: new IgnitionTracker(logger()),
    lastStatus: { mode: OperationMode.Off }, delay: async () => {}, guardFlameOff: async () => true,
    sendCommand: command => commands.push(command) });
  assert.equal(controller.setAux(true), true);
  assert.equal(await controller.applyRequest({ mode: OperationMode.Off, auxOn: false }, OperationMode.Off), true);
  assert.deepEqual(commands, ['32303031030a', '32303030030a']);
});


test('legacy migration cannot overwrite a receiver history created during migration', t => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { IgnitionTracker } = require('../dist/controllers/ignitionTracker');
  const storage = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'valor-migration-race-'));
  t.after(() => {
    for (const file of fs.readdirSync(storage)) fs.unlinkSync(path.join(storage, file));
    fs.rmdirSync(storage);
  });
  const attempt = { id: 1, attemptInSequence: 1, maxInSequence: 4, reason: 'synthetic',
    startedAtIso: '2026-01-01T00:00:00.000Z', finishedAtIso: '2026-01-01T00:01:30.000Z', durationMs: 90000 };
  fs.writeFileSync(path.join(storage, 'valor-ignition-history.json'), JSON.stringify({ history: [
    { ...attempt, outcome: 'success', finalStatusBits: '0080' },
  ] }));
  const lockout = JSON.stringify({ history: [{ ...attempt, outcome: 'hard-fail', finalStatusBits: '0010' }] });
  const originalLink = fs.linkSync;
  let receiverFile;
  t.mock.method(fs, 'linkSync', (source, target) => {
    receiverFile = target;
    fs.writeFileSync(target, lockout, { flag: 'wx', mode: 0o600 });
    return originalLink(source, target);
  });
  const tracker = new IgnitionTracker(logger(), storage, '192.0.2.80');
  assert.equal(tracker.canOperate(), false);
  assert.equal(tracker.hasRecentHardLockout(), true);
  assert.equal(fs.readFileSync(receiverFile, 'utf-8'), lockout);
});


test('only a strictly newer success can clear hard-lockout evidence', t => {
  const fs = require('node:fs');
  const { IgnitionTracker } = require('../dist/controllers/ignitionTracker');
  const attempt = { attemptInSequence: 1, maxInSequence: 4, reason: 'synthetic',
    startedAtIso: '2026-01-01T00:00:00.000Z', finishedAtIso: '2026-01-01T00:01:30.000Z', durationMs: 90000 };
  let successId;
  t.mock.method(fs, 'readFileSync', () => JSON.stringify({ history: [
    { ...attempt, id: 2, outcome: 'hard-fail', finalStatusBits: '0010' },
    { ...attempt, id: successId, outcome: 'success', finalStatusBits: '0080' },
  ] }));
  t.mock.method(fs, 'writeFileSync', () => {});
  for (successId of [1, 2, 3]) {
    const tracker = new IgnitionTracker(logger(), '/synthetic-storage');
    assert.equal(tracker.hasRecentHardLockout(), successId <= 2);
    assert.equal(tracker.canOperate(), successId > 2);
  }
});

test('history-blocked On reports failure through the normal HomeKit request path', async t => {
  const fs = require('node:fs');
  t.mock.method(FireplaceController.prototype, 'startStatusSubscription', () => {});
  t.mock.method(fs, 'readFileSync', () => '{');
  t.mock.method(fs, 'writeFileSync', () => {});
  const controller = new FireplaceController(logger(), { context: { device: { ip: '192.0.2.90' } } },
    { api: { user: { storagePath: () => '/synthetic-storage' } } });
  let sends = 0;
  controller.sendCommand = () => { sends++; };
  controller.enforceNoManualMode = () => {};
  controller.delay = async () => {};
  controller.processStatusResponse('0'.repeat(106));
  assert.equal(await controller.request({ mode: OperationMode.Temperature }), false);
  assert.equal(sends, 0);
});

test('normal On and aux requests recover after verified history replaces a cached lockout', async t => {
  const fs = require('node:fs');
  const path = require('node:path');
  t.mock.method(FireplaceController.prototype, 'startStatusSubscription', () => {});
  const storage = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'valor-repaired-history-'));
  t.after(() => {
    for (const file of fs.readdirSync(storage)) fs.unlinkSync(path.join(storage, file));
    fs.rmdirSync(storage);
  });
  const { IgnitionTracker } = require('../dist/controllers/ignitionTracker');
  const history = new IgnitionTracker(logger(), storage, '192.0.2.100');
  history.recordAttemptStart(1, 4, 'synthetic');
  history.recordHardLockout(90000, '0010');
  const controller = new FireplaceController(logger(), { context: { device: { ip: '192.0.2.100' } } },
    { api: { user: { storagePath: () => storage } } });
  const commands = [];
  controller.sendCommand = command => { commands.push(command); };
  controller.enforceNoManualMode = () => {};
  controller.delay = async () => {};
  controller.processStatusResponse('0'.repeat(106));
  controller.waitForIgnitionOutcome = async () => {
    controller.processStatusResponse('0'.repeat(16) + '0080' + '0'.repeat(86));
    return 'success';
  };
  assert.equal(await controller.request({ mode: OperationMode.Temperature }), false);
  fs.writeFileSync(history.filePath, JSON.stringify({ history: [] }));
  assert.equal(await controller.request({ mode: OperationMode.Temperature }), true);
  assert.equal(await controller.request({ auxOn: true }), true);
  assert.equal(commands.filter(command => command === '314103').length, 1);
  assert.ok(commands.includes('32303031030a'));
});

test('failed legacy migration stays blocked but can retry after its original fault is repaired', t => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { IgnitionTracker } = require('../dist/controllers/ignitionTracker');
  let failLink = false;
  const originalLink = fs.linkSync;
  t.mock.method(fs, 'linkSync', (source, target) => {
    if (failLink) throw Object.assign(new Error('synthetic migration write failure'), { code: 'EIO' });
    return originalLink(source, target);
  });
  for (const fault of ['malformed', 'write']) {
    const storage = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'valor-migration-retry-'));
    t.after(() => {
      for (const file of fs.readdirSync(storage)) fs.unlinkSync(path.join(storage, file));
      fs.rmdirSync(storage);
    });
    const legacyFile = path.join(storage, 'valor-ignition-history.json');
    fs.writeFileSync(legacyFile, fault === 'malformed' ? '{' : JSON.stringify({ history: [] }));
    failLink = fault === 'write';
    const tracker = new IgnitionTracker(logger(), storage, '192.0.2.110');
    assert.equal(tracker.canOperate(), false);
    assert.equal(fs.existsSync(tracker.filePath), false);
    assert.equal(fs.existsSync(tracker.filePath + '.required'), false);
    failLink = false;
    fs.writeFileSync(legacyFile, JSON.stringify({ history: [] }));
    assert.equal(tracker.canOperate(), true);
    assert.equal(fs.existsSync(tracker.filePath), true);
    assert.equal(fs.existsSync(tracker.filePath + '.required'), true);
  }
});
