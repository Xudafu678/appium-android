import assert from 'node:assert/strict';
import {describe, it, beforeEach, afterEach} from 'node:test';

import {fs} from '@appium/support';
import {ADB} from 'appium-adb';
import sinon from 'sinon';

import {AndroidDriver} from '../../../lib/driver.js';

describe('resources commands', function () {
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

  describe('getStrings', function () {
    it('falls back to device language and stringifies non-string values', async function () {
      sandbox.stub(driver.adb, 'getDeviceLanguage').resolves('fr');
      sandbox.stub(fs, 'exists').withArgs('/path/to/app.apk').resolves(true);
      const extractStub = sandbox
        .stub(driver.adb, 'extractStringsFromApk')
        .withArgs('/path/to/app.apk', 'fr')
        .resolves({
          apkStrings: {title: 'Bonjour', count: 42 as any, nested: {ok: true} as any},
          localPath: '/tmp/strings.json',
        });
      driver.opts = {app: '/path/to/app.apk'} as any;

      const result = await driver.getStrings();

      assert.deepStrictEqual(result, {
        title: 'Bonjour',
        count: '42',
        nested: '{"ok":true}',
      });
      assert.strictEqual(extractStub.calledOnce, true);
    });

    it('uses explicit stringFile override over driver.opts.app', async function () {
      sandbox.stub(fs, 'exists').withArgs('/custom/override.apk').resolves(true);
      const extractStub = sandbox
        .stub(driver.adb, 'extractStringsFromApk')
        .withArgs('/custom/override.apk', 'en')
        .resolves({apkStrings: {ok: 'OK'}, localPath: '/tmp/strings.json'});
      driver.opts = {app: '/path/to/default.apk'} as any;

      const result = await driver.getStrings('en', '/custom/override.apk');

      assert.deepStrictEqual(result, {ok: 'OK'});
      assert.strictEqual(extractStub.calledOnce, true);
    });

    it('pulls the APK from appPackage and cleans up the temp directory', async function () {
      let pulledDir = '';
      sandbox.stub(driver.adb, 'pullApk').callsFake(async (pkg: string, dstDir: string) => {
        assert.strictEqual(pkg, 'com.example.app');
        pulledDir = dstDir;
        const apkPath = `${dstDir}/base.apk`;
        await fs.writeFile(apkPath, 'apk');
        return apkPath;
      });
      sandbox.stub(driver.adb, 'extractStringsFromApk').callsFake(async (apkPath: string, lang?: string | null) => {
        assert.strictEqual(apkPath, `${pulledDir}/base.apk`);
        assert.strictEqual(lang, 'es');
        return {apkStrings: {hello: 'Hola'}, localPath: '/tmp/strings.json'};
      });
      driver.opts = {appPackage: 'com.example.app'} as any;

      const result = await driver.getStrings('es');

      assert.deepStrictEqual(result, {hello: 'Hola'});
      assert.ok(pulledDir);
      assert.strictEqual(await fs.exists(pulledDir), false);
    });

    it('rejects and cleans up temp dir when pulling APK fails', async function () {
      let pulledDir = '';
      sandbox.stub(driver.adb, 'pullApk').callsFake(async (_pkg: string, dstDir: string) => {
        pulledDir = dstDir;
        throw new Error('pull error');
      });
      driver.opts = {appPackage: 'com.example.missing'} as any;

      await assert.rejects(driver.getStrings('en'), /failed to pull an apk from 'com\.example\.missing'.*pull error/);
      assert.ok(pulledDir);
      assert.strictEqual(await fs.exists(pulledDir), false);
    });

    it('rejects when neither app nor appPackage is specified or app does not exist', async function () {
      driver.opts = {} as any;
      await assert.rejects(driver.getStrings('en'), /no app or package specified/);

      driver.opts = {app: '/nonexistent/app.apk'} as any;
      sandbox.stub(fs, 'exists').withArgs('/nonexistent/app.apk').resolves(false);
      await assert.rejects(driver.getStrings('en'), /no app or package specified/);
    });
  });

  describe('ensureDeviceLocale', function () {
    it('sets and verifies the device locale', async function () {
      const setStub = sandbox.stub(driver.settingsApp, 'setDeviceLocale').resolves();
      const ensureStub = sandbox.stub(driver.adb, 'ensureCurrentLocale').resolves(true);

      await driver.ensureDeviceLocale('zh', 'CN', 'Hans');

      assert.strictEqual(setStub.calledOnceWithExactly('zh', 'CN', 'Hans'), true);
      assert.strictEqual(ensureStub.calledOnceWithExactly('zh', 'CN', 'Hans'), true);
    });

    it('includes matching locale suggestions when verification fails', async function () {
      sandbox.stub(driver.settingsApp, 'setDeviceLocale').resolves();
      sandbox.stub(driver.adb, 'ensureCurrentLocale').resolves(false);
      sandbox.stub(driver.settingsApp, 'listSupportedLocales').resolves([
        {language: 'fr', country: 'FR'},
        {language: 'en', country: 'US'},
        {language: 'en', country: 'GB'},
      ]);

      await assert.rejects(
        driver.ensureDeviceLocale('en', 'AU'),
        /Cannot set the device locale to 'en_AU'\. You may want to apply one of the following locales instead: en_US, en_GB/,
      );
    });

    it('falls back to all supported locales when none match and still rejects if suggestion lookup fails', async function () {
      sandbox.stub(driver.settingsApp, 'setDeviceLocale').rejects(new Error('settings error'));
      const listStub = sandbox.stub(driver.settingsApp, 'listSupportedLocales');
      listStub.onFirstCall().resolves([{language: 'de', country: 'DE', script: 'Latn'}]);
      listStub.onSecondCall().rejects(new Error('list failed'));

      await assert.rejects(
        driver.ensureDeviceLocale('ja', 'JP'),
        /Cannot set the device locale to 'ja_JP'\. You may want to apply one of the following locales instead: de_DE-Latn/,
      );
      await assert.rejects(driver.ensureDeviceLocale('ja', 'JP'), /^Error: Cannot set the device locale to 'ja_JP'\.$/);
    });
  });
});
