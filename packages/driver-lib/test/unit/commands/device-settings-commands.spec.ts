import assert from 'node:assert/strict';
import {describe, it, beforeEach, afterEach} from 'node:test';

import {ADB} from 'appium-adb';
import {errors} from 'appium/driver.js';
import sinon from 'sinon';

import {AndroidDriver} from '../../../lib/driver.js';

describe('device settings and system commands', function () {
  let driver: AndroidDriver;
  let sandbox: sinon.SinonSandbox;

  beforeEach(function () {
    sandbox = sinon.createSandbox();
    driver = new AndroidDriver();
    driver.adb = new ADB();
  });

  afterEach(function () {
    sandbox.restore();
  });

  describe('appearance (UI mode)', function () {
    it('sets UI mode via cmd uimode', async function () {
      const shellStub = sandbox.stub(driver.adb, 'shell').resolves('');

      await driver.mobileSetUiMode('night', 'yes');

      assert.strictEqual(shellStub.calledOnceWithExactly(['cmd', 'uimode', 'night', 'yes']), true);
    });

    it('parses UI mode responses and rejects unparseable output', async function () {
      const shellStub = sandbox.stub(driver.adb, 'shell');
      shellStub.onFirstCall().resolves('Night mode: no');
      shellStub.onSecondCall().resolves('unexpected output');

      assert.strictEqual(await driver.mobileGetUiMode('night'), 'no');
      await assert.rejects(driver.mobileGetUiMode('night'), /Cannot parse the command response: unexpected output/);
    });
  });

  describe('mobileBluetooth', function () {
    it('dispatches enable, disable, and unpairAll actions', async function () {
      const setStateStub = sandbox.stub(driver.settingsApp, 'setBluetoothState').resolves();
      const unpairStub = sandbox.stub(driver.settingsApp, 'unpairAllBluetoothDevices').resolves();

      await driver.mobileBluetooth('enable');
      await driver.mobileBluetooth('disable');
      await driver.mobileBluetooth('unpairAll');

      assert.strictEqual(setStateStub.firstCall.calledWithExactly(true), true);
      assert.strictEqual(setStateStub.secondCall.calledWithExactly(false), true);
      assert.strictEqual(unpairStub.calledOnce, true);
    });

    it('rejects unsupported bluetooth actions', async function () {
      await assert.rejects(driver.mobileBluetooth('toggle' as any), errors.InvalidArgumentError);
    });
  });

  describe('mobileDeviceidle', function () {
    it('adds and removes single or multiple packages via shellChunks', async function () {
      const chunksStub = sandbox.stub(driver.adb, 'shellChunks').resolves();

      await driver.mobileDeviceidle('whitelistAdd', 'com.example.one');
      assert.deepStrictEqual(chunksStub.firstCall.args[1], ['com.example.one']);
      assert.deepStrictEqual(chunksStub.firstCall.args[0]('com.example.one'), [
        'dumpsys',
        'deviceidle',
        'whitelist',
        '+com.example.one',
      ]);

      await driver.mobileDeviceidle('whitelistRemove', ['com.example.one', 'com.example.two']);
      assert.deepStrictEqual(chunksStub.secondCall.args[1], ['com.example.one', 'com.example.two']);
      assert.deepStrictEqual(chunksStub.secondCall.args[0]('com.example.two'), [
        'dumpsys',
        'deviceidle',
        'whitelist',
        '-com.example.two',
      ]);
    });

    it('rejects invalid packages or unsupported actions', async function () {
      await assert.rejects(driver.mobileDeviceidle('whitelistAdd', undefined), errors.InvalidArgumentError);
      await assert.rejects(driver.mobileDeviceidle('whitelistAdd', 123 as any), errors.InvalidArgumentError);
      await assert.rejects(driver.mobileDeviceidle('reset' as any, 'com.example.one'), errors.InvalidArgumentError);
    });
  });

  describe('mobileSendTrimMemory', function () {
    it('sends am send-trim-memory command and validates required arguments', async function () {
      const shellStub = sandbox.stub(driver.adb, 'shell').resolves('');

      await driver.mobileSendTrimMemory('com.example.app', 'COMPLETE');

      assert.strictEqual(
        shellStub.calledOnceWithExactly(['am', 'send-trim-memory', 'com.example.app', 'COMPLETE']),
        true,
      );
      await assert.rejects(driver.mobileSendTrimMemory('', 'COMPLETE'), errors.InvalidArgumentError);
      await assert.rejects(driver.mobileSendTrimMemory('com.example.app', '' as any), errors.InvalidArgumentError);
    });
  });

  describe('mobileNfc', function () {
    it('enables and disables NFC and rejects invalid actions', async function () {
      const setNfcStub = sandbox.stub(driver.adb, 'setNfcOn').resolves();

      await driver.mobileNfc('enable');
      await driver.mobileNfc('disable');

      assert.strictEqual(setNfcStub.firstCall.calledWithExactly(true), true);
      assert.strictEqual(setNfcStub.secondCall.calledWithExactly(false), true);
      await assert.rejects(driver.mobileNfc('invalid' as any), errors.InvalidArgumentError);
    });
  });
});
