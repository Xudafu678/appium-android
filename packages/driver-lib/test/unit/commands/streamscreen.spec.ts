import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import http from 'node:http';
import net from 'node:net';
import {PassThrough} from 'node:stream';
import {describe, it, beforeEach, afterEach} from 'node:test';
import type {TestContext} from 'node:test';

import * as support from '@appium/support';
import {ADB} from 'appium-adb';
import sinon from 'sinon';

import type * as StreamScreenModule from '../../../lib/commands/streamscreen.js';
import {AndroidDriver} from '../../../lib/driver.js';
import {importFresh, mockModule} from '../mock-module-helper.js';

const STREAMSCREEN_PATH = '../../../lib/commands/streamscreen.js';
const {default: _supportDefault, ...supportNamedExports} = support;

const SAMPLE_DISPLAY_OUTPUT = 'DisplayDeviceInfo{"Built-in Screen": deviceWidth=1080, deviceHeight=2400, fps=60}';

class FakeChildProcess extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly killCalls: Array<NodeJS.Signals | number | undefined> = [];
  alive = true;

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killCalls.push(signal);
    if (signal === 0) {
      return this.alive;
    }
    this.alive = false;
    return true;
  }
}

class FakeSubProcess extends EventEmitter {
  readonly rep: string;
  isRunning = false;
  readonly stopCalls: Array<string | undefined> = [];
  startImpl: () => Promise<void> = async () => {
    this.isRunning = true;
  };
  stopImpl: (signal?: string) => Promise<void> = async () => {
    this.isRunning = false;
  };

  constructor(
    readonly cmd: string,
    readonly args: string[],
    readonly opts?: Record<string, unknown>,
  ) {
    super();
    this.rep = `${cmd} ${args.join(' ')}`;
  }

  async start(): Promise<void> {
    await this.startImpl();
  }

  async stop(signal?: string): Promise<void> {
    this.stopCalls.push(signal);
    await this.stopImpl(signal);
  }
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function httpGet(urlStr: string): Promise<{statusCode: number; headers: http.IncomingHttpHeaders; firstChunk: string}> {
  return new Promise((resolve, reject) => {
    const req = http.get(urlStr, (res) => {
      res.once('data', (chunk: Buffer) => {
        const firstChunk = chunk.toString('utf8');
        res.destroy();
        resolve({statusCode: res.statusCode ?? 0, headers: res.headers, firstChunk});
      });
      res.once('end', () => {
        resolve({statusCode: res.statusCode ?? 0, headers: res.headers, firstChunk: ''});
      });
    });
    req.once('error', reject);
  });
}

interface MockStreamOpts {
  whichStub?: sinon.SinonStub;
  checkPortStatusStub?: sinon.SinonStub;
  execStub?: sinon.SinonStub;
  spawnStub?: sinon.SinonStub;
  subProcessFactory?: (cmd: string, args: string[], opts?: Record<string, unknown>) => FakeSubProcess;
}

async function mockStreamScreen(t: TestContext, opts: MockStreamOpts = {}) {
  const whichStub = opts.whichStub ?? sinon.stub().resolves('/usr/bin/gst');
  const checkPortStatusStub = opts.checkPortStatusStub ?? sinon.stub().resolves('closed');
  const execStub =
    opts.execStub ??
    sinon.stub().callsFake(async (_bin: string, args: string[]) => {
      const map: Record<string, string> = {
        avdec_h264: 'Plugin Details: gst-libav',
        h264parse: 'Plugin Details: gst-plugins-bad',
        jpegenc: 'Plugin Details: gst-plugins-good',
        tcpserversink: 'Plugin Details: gst-plugins-base',
        multipartmux: 'Plugin Details: gst-plugins-good',
      };
      return {stdout: map[args[0]] ?? '', stderr: ''};
    });
  const spawnStub = opts.spawnStub ?? sinon.stub();
  const createdSubProcesses: FakeSubProcess[] = [];

  function SubProcessCtor(cmd: string, args: string[], spOpts?: Record<string, unknown>) {
    const proc = opts.subProcessFactory
      ? opts.subProcessFactory(cmd, args, spOpts)
      : new FakeSubProcess(cmd, args, spOpts);
    createdSubProcesses.push(proc);
    return proc;
  }

  mockModule(t, '@appium/support', {
    ...supportNamedExports,
    fs: {...support.fs, which: whichStub},
    net: {...support.net, checkPortStatus: checkPortStatusStub},
  });
  mockModule(t, 'teen_process', {
    exec: execStub,
    SubProcess: SubProcessCtor,
  });
  mockModule(t, 'node:child_process', {
    spawn: spawnStub,
  });

  const mod = await importFresh<typeof StreamScreenModule>(STREAMSCREEN_PATH, import.meta.url);
  return {mod, whichStub, checkPortStatusStub, execStub, spawnStub, createdSubProcesses};
}

describe('screen streaming commands', function () {
  let driver: AndroidDriver;
  let sandbox: sinon.SinonSandbox;

  beforeEach(function () {
    sandbox = sinon.createSandbox();
    driver = new AndroidDriver();
    driver.adb = new ADB();
    driver.adb.curDeviceId = 'emulator-5554';
    driver.adb.executable = {path: 'adb', defaultArgs: ['-s', 'emulator-5554']};
    sandbox.stub(driver, 'assertFeatureEnabled');
  });

  afterEach(async function () {
    if (driver._screenStreamingProps) {
      await driver.mobileStopScreenStreaming();
    }
    sandbox.restore();
  });

  describe('mobileStartScreenStreaming validation and guards', function () {
    it('enforces the adb_screen_streaming feature flag', async function () {
      (driver.assertFeatureEnabled as sinon.SinonStub).throws(new Error('Feature not enabled'));

      await assert.rejects(driver.mobileStartScreenStreaming(), /Feature not enabled/);
    });

    it('returns early when a screen streaming session is already active', async function (t) {
      const {mod, whichStub} = await mockStreamScreen(t);
      const existingProps = {
        deviceStreamingProc: new FakeChildProcess() as any,
        gstreamerPipeline: new FakeSubProcess('gst', []) as any,
        mjpegSocket: {end: sandbox.stub()} as any,
        mjpegServer: {listening: false, close: sandbox.stub()} as any,
      };
      driver._screenStreamingProps = existingProps;

      await mod.mobileStartScreenStreaming.call(driver);

      assert.strictEqual(whichStub.notCalled, true);
      assert.strictEqual(driver._screenStreamingProps, existingProps);
    });

    it('rejects when screenrecord is unavailable on the device', async function (t) {
      const {mod} = await mockStreamScreen(t);
      sandbox.stub(driver.adb, 'shell').withArgs(['which', 'screenrecord']).resolves('   ');

      await assert.rejects(
        mod.mobileStartScreenStreaming.call(driver),
        /'screenrecord' binary is not available on the device/,
      );
    });

    it('rejects when GStreamer binaries are missing from PATH', async function (t) {
      const whichStub = sandbox.stub().rejects(new Error('not found'));
      const {mod} = await mockStreamScreen(t, {whichStub});
      sandbox.stub(driver.adb, 'shell').withArgs(['which', 'screenrecord']).resolves('/system/bin/screenrecord');

      await assert.rejects(mod.mobileStartScreenStreaming.call(driver), /not available in the PATH/);
    });

    it('rejects when a required GStreamer plugin module is missing', async function (t) {
      const execStub = sandbox.stub().resolves({stdout: 'No such element', stderr: ''});
      const {mod} = await mockStreamScreen(t, {execStub});
      sandbox.stub(driver.adb, 'shell').withArgs(['which', 'screenrecord']).resolves('/system/bin/screenrecord');

      await assert.rejects(mod.mobileStartScreenStreaming.call(driver), /required GStreamer plugin .* not installed/);
    });

    it('returns early when HTTP port is already open and rejects when internal TCP port is busy', async function (t) {
      const checkPortStatusStub = sandbox.stub();
      checkPortStatusStub.onCall(0).resolves('open');
      checkPortStatusStub.onCall(1).resolves('closed');
      checkPortStatusStub.onCall(2).resolves('open');
      const {mod, spawnStub} = await mockStreamScreen(t, {checkPortStatusStub});
      sandbox.stub(driver.adb, 'shell').withArgs(['which', 'screenrecord']).resolves('/system/bin/screenrecord');

      await mod.mobileStartScreenStreaming.call(
        driver,
        undefined,
        undefined,
        undefined,
        '127.0.0.1',
        8093,
        undefined,
        8094,
      );
      assert.strictEqual(spawnStub.notCalled, true);

      await assert.rejects(
        mod.mobileStartScreenStreaming.call(
          driver,
          undefined,
          undefined,
          undefined,
          '127.0.0.1',
          8093,
          undefined,
          8094,
        ),
        /The port #8094 at 127\.0\.0\.1 is busy/,
      );
    });

    it('rejects when dumpsys display output is missing device dimensions or fps', async function (t) {
      const {mod} = await mockStreamScreen(t);
      const shellStub = sandbox.stub(driver.adb, 'shell');
      shellStub.withArgs(['which', 'screenrecord']).resolves('/system/bin/screenrecord');
      shellStub.withArgs(['dumpsys', 'display']).resolves('deviceWidth=1080, deviceHeight=2400');

      await assert.rejects(mod.mobileStartScreenStreaming.call(driver), /Cannot parse the device fps/);
    });
  });

  describe('mobileStartScreenStreaming lifecycle and HTTP serving', function () {
    it('starts the pipeline, serves MJPEG on matching pathname, rejects non-matching paths, and stops cleanly', async function (t) {
      const httpPort = await getFreePort();
      const tcpServer = net.createServer((socket) => {
        socket.write('--2ae9746887f170b8cf7c271047ce314c\r\nContent-Type: image/jpeg\r\n\r\nFAKEJPEG');
      });
      await new Promise<void>((resolve) => tcpServer.listen(0, '127.0.0.1', resolve));
      const tcpAddr = tcpServer.address();
      const tcpPort = typeof tcpAddr === 'object' && tcpAddr ? tcpAddr.port : 0;

      try {
        const fakeChild = new FakeChildProcess();
        const spawnStub = sandbox.stub().callsFake(() => {
          setImmediate(() => fakeChild.stdout.write(Buffer.from('h264-frame')));
          return fakeChild;
        });
        const checkPortStatusStub = sandbox.stub();
        // Initial port checks: HTTP port closed, TCP port closed; then GStreamer readiness check: open
        checkPortStatusStub.onCall(0).resolves('closed');
        checkPortStatusStub.onCall(1).resolves('closed');
        checkPortStatusStub.resolves('open');

        const {mod, createdSubProcesses} = await mockStreamScreen(t, {checkPortStatusStub, spawnStub});
        const shellStub = sandbox.stub(driver.adb, 'shell');
        shellStub.withArgs(['which', 'screenrecord']).resolves('/system/bin/screenrecord');
        shellStub.withArgs(['dumpsys', 'display']).resolves(SAMPLE_DISPLAY_OUTPUT);

        await mod.mobileStartScreenStreaming.call(
          driver,
          720,
          1280,
          2000000,
          '127.0.0.1',
          httpPort,
          '/stream.mjpeg',
          tcpPort,
          80,
          true,
          false,
        );

        assert.strictEqual(spawnStub.calledOnce, true);
        const [adbBin, adbArgs] = spawnStub.firstCall.args;
        assert.strictEqual(adbBin, 'adb');
        assert.ok(adbArgs.includes('exec-out'));
        assert.match(adbArgs[adbArgs.length - 1], /--size=720x1280/);
        assert.match(adbArgs[adbArgs.length - 1], /--bit-rate=2000000/);

        assert.strictEqual(createdSubProcesses.length, 1);
        const gstArgs = createdSubProcesses[0].args;
        // considerRotation=true squares dimensions to max(720, 1280) = 1280
        assert.ok(gstArgs.some((a) => a.includes('width=1280,height=1280,framerate=60/1')));
        assert.ok(gstArgs.includes('quality=80'));
        assert.ok(gstArgs.includes(`port=${tcpPort}`));

        const notFound = await httpGet(`http://127.0.0.1:${httpPort}/other`);
        assert.strictEqual(notFound.statusCode, 404);
        assert.match(notFound.firstChunk, /did not match any known endpoints/);

        const ok = await httpGet(`http://127.0.0.1:${httpPort}/stream.mjpeg`);
        assert.strictEqual(ok.statusCode, 200);
        assert.match(String(ok.headers['content-type']), /multipart\/x-mixed-replace/);
        assert.match(ok.firstChunk, /FAKEJPEG/);

        await mod.mobileStopScreenStreaming.call(driver);
        assert.strictEqual(driver._screenStreamingProps, undefined);
        assert.ok(fakeChild.killCalls.includes('SIGINT'));
        assert.deepStrictEqual(createdSubProcesses[0].stopCalls, ['SIGINT']);
      } finally {
        await new Promise<void>((resolve) => tcpServer.close(() => resolve()));
      }
    });

    it('kills the device streaming process when GStreamer pipeline startup fails', async function (t) {
      const fakeChild = new FakeChildProcess();
      const spawnStub = sandbox.stub().callsFake(() => {
        setImmediate(() => fakeChild.stdout.write(Buffer.from('h264-frame')));
        return fakeChild;
      });
      const {mod} = await mockStreamScreen(t, {
        spawnStub,
        subProcessFactory: (cmd, args, opts) => {
          const proc = new FakeSubProcess(cmd, args, opts);
          proc.startImpl = async () => {
            throw new Error('gst failed to start');
          };
          return proc;
        },
      });
      const shellStub = sandbox.stub(driver.adb, 'shell');
      shellStub.withArgs(['which', 'screenrecord']).resolves('/system/bin/screenrecord');
      shellStub.withArgs(['dumpsys', 'display']).resolves(SAMPLE_DISPLAY_OUTPUT);

      await assert.rejects(
        mod.mobileStartScreenStreaming.call(driver),
        /Cannot start the screen streaming pipeline.*gst failed to start/,
      );
      assert.strictEqual(fakeChild.alive, false);
      assert.strictEqual(driver._screenStreamingProps, undefined);
    });
  });

  describe('mobileStopScreenStreaming', function () {
    it('is a no-op when streaming is not running', async function () {
      driver._screenStreamingProps = undefined;
      await driver.mobileStopScreenStreaming();
      assert.strictEqual(driver._screenStreamingProps, undefined);
    });

    it('falls back to SIGKILL when SIGINT stop fails and always clears streaming state', async function () {
      const fakeChild = new FakeChildProcess();
      const fakeGst = new FakeSubProcess('gst', []);
      fakeGst.isRunning = true;
      fakeGst.stopImpl = async (sig?: string) => {
        if (sig === 'SIGINT') {
          throw new Error('SIGINT ignored');
        }
        throw new Error('SIGKILL also failed');
      };
      const endStub = sandbox.stub();
      const closeStub = sandbox.stub();
      driver._screenStreamingProps = {
        deviceStreamingProc: fakeChild as any,
        gstreamerPipeline: fakeGst as any,
        mjpegSocket: {end: endStub} as any,
        mjpegServer: {listening: true, close: closeStub} as any,
      };

      await driver.mobileStopScreenStreaming();

      assert.strictEqual(endStub.calledOnce, true);
      assert.strictEqual(closeStub.calledOnce, true);
      assert.ok(fakeChild.killCalls.includes('SIGINT'));
      assert.deepStrictEqual(fakeGst.stopCalls, ['SIGINT', 'SIGKILL']);
      assert.strictEqual(driver._screenStreamingProps, undefined);
    });
  });
});
