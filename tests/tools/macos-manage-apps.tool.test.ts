/**
 * @fileoverview Tests for macos_manage_apps at the `execFile` seam: the real
 * OsascriptService runs every script the tool builds, and a fake answers each
 * child process — osascript, `open`, and `kill` alike — so nothing is launched,
 * quit, or killed.
 * @module tests/tools/macos-manage-apps.tool.test
 */

import { runInNewContext } from 'node:vm';
import { McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

/**
 * Shape of the mocked `execFile`. Callers wrap it in `promisify`, and the module
 * mock carries no `util.promisify.custom` hook, so promisify takes the generic
 * path and resolves with the callback's second argument. That is the contract
 * this mock implements — not Node's own `execFile` overloads.
 */
type ExecFileMock = (
  cmd: string,
  args: string[],
  opts: unknown,
  cb: (err: NodeJS.ErrnoException | null, result?: { stdout: string; stderr: string }) => void,
) => unknown;

const { execFileMock, realpathMock } = vi.hoisted(() => ({
  execFileMock: vi.fn<ExecFileMock>(),
  realpathMock: vi.fn<(path: string) => Promise<string>>(),
}));

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
  realpath: realpathMock,
}));

vi.mock('node:child_process', () => ({
  execFile: execFileMock,
}));

import { macosManageApps } from '@/mcp-server/tools/definitions/macos-manage-apps.tool.js';
import { SYSTEM_BINARIES } from '@/services/binaries/binary-paths.js';
import { runExclusive } from '@/services/osascript/osascript-exclusion.js';
import {
  getOsascriptService,
  initOsascriptService,
} from '@/services/osascript/osascript-service.js';
import { commonMarkBlocks } from '../helpers/commonmark.js';

beforeAll(() => {
  initOsascriptService({} as never, {} as never);
});

/**
 * What a faked child does: print `stdout` and exit 0, exit 1 having printed
 * `stderr`, or — `killed` — die to the caller's signal, which Node reports as
 * an AbortError for a run handed that signal (a run given none completes).
 */
type ChildOutcome = { stdout: string } | { stderr: string } | 'killed';

/** How Node settles a child's run: a rejection, or the output it resolves with. */
function settleChild(
  cmd: string,
  args: string[],
  signal: AbortSignal | undefined,
  outcome: ChildOutcome,
): { rejection: NodeJS.ErrnoException } | { stdout: string } {
  if (outcome === 'killed') {
    if (!signal?.aborted) return { stdout: '' };
    const abort = Object.assign(new Error('The operation was aborted'), {
      name: 'AbortError',
      code: 'ABORT_ERR',
    });
    return { rejection: abort };
  }
  if ('stderr' in outcome) {
    // Node's rejection for a non-zero exit: the command line leads the message.
    const exit = Object.assign(
      new Error(`Command failed: ${cmd} ${args.join(' ')}\n${outcome.stderr}`),
      { code: 1 as unknown as string, stdout: '', stderr: outcome.stderr },
    );
    return { rejection: exit };
  }
  return outcome;
}

/**
 * Answers every `execFile` call with `outcome(cmd, args)`, which runs while the
 * child does — a cancel it lands is seen as the child settles. Returns the
 * rejections it delivered, in order.
 */
function fakeExec(outcome: (cmd: string, args: string[]) => ChildOutcome): unknown[] {
  const rejections: unknown[] = [];
  execFileMock.mockImplementation((cmd, args, opts, cb) => {
    const { signal } = opts as { signal?: AbortSignal };
    const settled = settleChild(cmd, args, signal, outcome(cmd, args));
    if ('rejection' in settled) {
      rejections.push(settled.rejection);
      cb(settled.rejection);
    } else {
      cb(null, { stdout: settled.stdout, stderr: '' });
    }
    return { pid: 1 };
  });
  return rejections;
}

/**
 * macOS as osascript sees it with the apps in `running` (name → PID):
 * `application "X" is running` prints true or false, the PID lookup prints the
 * PID or nothing, and every JXA script prints `jxaOut`. Every other script and
 * every other binary succeeds with no output. `Visual Studio Code` runs as the
 * process `Code`, so a check keyed on the System Events process name would
 * never find it.
 */
function macOS(running: Record<string, number>, jxaOut = '') {
  return (cmd: string, args: string[]): ChildOutcome => {
    if (cmd !== SYSTEM_BINARIES.osascript) return { stdout: '' };
    const script = args.at(-1) ?? '';
    const name = Object.keys(running).find((n) => script.includes(`"${n}"`));
    if (script.includes('unix id')) return { stdout: name ? String(running[name]) : '' };
    if (script.includes('is running')) return { stdout: String(Boolean(name)) };
    return { stdout: args[0] === '-l' ? jxaOut : '' };
  };
}

/** Each `execFile` call as `[binary, argv]`. */
const spawns = () => execFileMock.mock.calls.map(([cmd, args]) => [cmd, args]);

/** What the handler settles to: its rejection, or `{ value }` when it resolves. */
function settle(args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
  const ctx = createMockContext({ errors: macosManageApps.errors, ...(signal && { signal }) });
  return Promise.resolve(macosManageApps.handler(macosManageApps.input.parse(args), ctx)).then(
    (value) => ({ value }),
    (e: unknown) => e,
  );
}

/** The McpError the handler rejects with, as `{ code, message, data }`. */
async function failureOf(args: Record<string, unknown>) {
  const err = await settle(args);
  if (!(err instanceof McpError)) throw new Error(`Expected an McpError, got ${String(err)}`);
  return { code: err.code, message: err.message, data: err.data };
}

/** The `recovery` a reason declares in the tool's `errors[]`. */
function declaredRecovery(reason: string): string {
  const entry = macosManageApps.errors?.find((e) => e.reason === reason);
  if (!entry) throw new Error(`No errors[] entry declares reason "${reason}"`);
  return entry.recovery;
}

type ContractResult = Awaited<ReturnType<typeof runToolContract>>;

/** The error envelope of a failed `runToolContract` call. */
function contractError(result: ContractResult) {
  expect(result.isError).toBe(true);
  return (
    result.structuredContent as {
      error: { code: number; message: string; data: Record<string, unknown> };
    }
  ).error;
}

/** The text of a `runToolContract` result's `content[]`. */
const contentText = (result: ContractResult) =>
  (result.content as Array<{ type: string; text?: string }>).map((b) => b.text ?? '').join('\n');

/** The PID lookup hide and show run, for an app named by the AppleScript literal `lit`. */
const pidScript = (lit: string) =>
  [
    `if not (application ${lit} is running) then return ""`,
    `set bid to id of application ${lit}`,
    'tell application "System Events"',
    '  set pids to unix id of every process whose bundle identifier is bid',
    `  if pids is {} then set pids to unix id of every process whose name is ${lit}`,
    'end tell',
    'if pids is {} then return ""',
    'return item 1 of pids',
  ].join('\n');

/** An app name carrying U+0001, which no installed app has. */
const CTL_NAME = `Zz${String.fromCharCode(0x01)}ctl`;

/** A System Events error as JXA raises it: an Error carrying the Apple event error number. */
const seError = (errorNumber: number, message: string) =>
  Object.assign(new Error(message), { errorNumber });

/** A fake System Events process. */
interface FakeProcess {
  bundleId: string | null;
  /** False when omitted. */
  frontmost?: boolean;
  name: string;
  pid: number;
  /** True when omitted. */
  visible?: boolean;
  /** Window titles, front to back. None when omitted. */
  windows?: string[];
}

interface FakeOptions {
  /** The PID the running check and PID lookup report for each app name; an app it leaves out is not running. */
  running?: Record<string, number>;
}

/** The filters a script may pass to `processes.whose()`, each with the process field it tests. */
const WHOSE_FIELDS = {
  frontmost: (p: FakeProcess) => p.frontmost ?? false,
  unixId: (p: FakeProcess) => p.pid,
} as const;

/**
 * Runs every JXA script the tool builds in a VM context whose
 * `Application("System Events")` answers from `procs`, and whose uncaught
 * errors reach the service as the stderr osascript prints for them
 * (`execution error: Error: Error: <message> (<number>)`). The AppleScript
 * running check and PID lookup answer from `running`, as `macOS()` does.
 *
 * Specifiers resolve as System Events' do. A process a query returns —
 * `processes.whose(...)()` — is a by-name specifier: it reaches the first
 * process with that name at each use. `processes.whose({unixId})[0]` resolves
 * by unix id instead. A by-name miss fails -1728, an index miss -1719.
 * `events` records each visibility write, naming the process it landed on, and
 * each `Application(name).activate()`, in order.
 */
function fakeSystemEvents(procs: FakeProcess[], { running = {} }: FakeOptions = {}) {
  const events: string[] = [];

  /** A process found at each use, or the error System Events raises for a miss. */
  type ProcessRef = () => FakeProcess;
  const named =
    (name: string): ProcessRef =>
    () => {
      const proc = procs.find((p) => p.name === name);
      if (!proc) throw seError(-1728, "Can't get object.");
      return proc;
    };
  const processOf = (ref: ProcessRef) => ({
    name: () => ref().name,
    unixId: () => ref().pid,
    bundleIdentifier: () => ref().bundleId,
    frontmost: () => ref().frontmost ?? false,
    get visible() {
      return () => ref().visible ?? true;
    },
    set visible(value: unknown) {
      const proc = ref();
      events.push(`visible=${String(value)} ${proc.name}/${proc.pid}`);
      proc.visible = value === true;
    },
    /** A function's own `name` cannot be assigned, so it is defined: JXA's `windows.name()` reads every title. */
    windows: Object.defineProperty(
      () => (ref().windows ?? []).map((title) => ({ name: () => title })),
      'name',
      { value: () => ref().windows ?? [] },
    ),
  });

  const systemEvents = {
    processes: {
      whose: (filter: Record<string, unknown>) => {
        const matching = () =>
          procs.filter((p) =>
            Object.entries(filter).every(([key, value]) => {
              if (!Object.hasOwn(WHOSE_FIELDS, key)) {
                throw new Error(`The fake has no whose() filter for ${key}.`);
              }
              return WHOSE_FIELDS[key as keyof typeof WHOSE_FIELDS](p) === value;
            }),
          );
        return Object.assign(() => matching().map((p) => processOf(named(p.name))), {
          0: processOf(() => {
            const [proc] = matching();
            if (!proc) throw seError(-1719, 'Invalid index.');
            return proc;
          }),
          unixId: () => matching().map((p) => p.pid),
        });
      },
    },
  };

  /** A fresh global scope per script: top-level `const`s would collide in a shared one. */
  const globals = () => ({
    Application: (name: string) =>
      name === 'System Events' ? systemEvents : { activate: () => events.push(`activate ${name}`) },
  });

  fakeExec((cmd, args) => {
    if (cmd !== SYSTEM_BINARIES.osascript || args[0] !== '-l') return macOS(running)(cmd, args);
    try {
      return { stdout: String(runInNewContext(args.at(-1) ?? '', globals())) };
    } catch (e) {
      const { message, errorNumber } = e as { message: string; errorNumber?: number };
      return { stderr: `execution error: Error: Error: ${message} (${errorNumber})` };
    }
  });
  return { events };
}

/**
 * NSWorkspace running-application entries as the list's script prints them,
 * shaped after real regular apps on macOS 27: Firefox runs as the executable
 * `firefox`, Visual Studio Code as `Code`.
 */
const FINDER = {
  pid: 748,
  bundlePath: '/System/Library/CoreServices/Finder.app',
  localizedName: 'Finder',
  bundleName: 'Finder.app',
  executableName: 'Finder',
  bundleId: 'com.apple.finder',
  activationPolicy: 0,
  hidden: false,
  active: false,
};
const FIREFOX = {
  pid: 2227,
  localizedName: 'Firefox',
  bundleName: 'Firefox.app',
  executableName: 'firefox',
  bundleId: 'org.mozilla.firefox',
  activationPolicy: 0,
  hidden: false,
  active: true,
};
const VSCODE = {
  pid: 43063,
  bundlePath: '/Applications/Visual Studio Code.app',
  localizedName: 'Code',
  bundleName: 'Visual Studio Code.app',
  executableName: 'Code',
  bundleId: 'com.microsoft.VSCode',
  activationPolicy: 0,
  hidden: true,
  active: false,
};
/** A regular app run from a bare executable: no .app bundle, no bundle identifier. */
const BARE = {
  pid: 5150,
  localizedName: 'qemu-system-aarch64',
  bundleName: null,
  executableName: 'qemu-system-aarch64',
  bundleId: null,
  activationPolicy: 0,
  hidden: false,
  active: false,
};
/** An accessory app (menu bar, no Dock icon), which list leaves out. */
const CONTROL_CENTER = {
  pid: 753,
  bundlePath: '/System/Library/CoreServices/ControlCenter.app',
  localizedName: 'Control Center',
  bundleName: 'ControlCenter.app',
  executableName: 'ControlCenter',
  bundleId: 'com.apple.controlcenter',
  activationPolicy: 1,
  hidden: false,
  active: false,
};
/** An app extension (prohibited policy) sharing Messages' name, which list leaves out. */
const MESSAGES_EXTENSION = {
  pid: 1886,
  bundlePath:
    '/System/Applications/Messages.app/Contents/PlugIns/Messages Assistant Extension.appex',
  localizedName: 'Messages',
  bundleName: 'Messages Assistant Extension.appex',
  executableName: 'Messages Assistant Extension',
  bundleId: 'com.apple.MobileSMS.MessagesAssistantExtension',
  activationPolicy: 2,
  hidden: false,
  active: false,
};
/** An app that has exited keeps an entry with no process, which list leaves out. */
const EXITED = { ...FINDER, pid: -1, localizedName: 'Gone', executableName: 'Gone' };

/** The NSWorkspace script prints `entries`; every other script and binary answers as `macOS({})`. */
const workspace = (...entries: object[]) => macOS({}, JSON.stringify(entries));

const workspaceArgs = ['-l', 'JavaScript', '-e', expect.stringContaining('$.NSWorkspace')];
const SAFARI = {
  ...FINDER,
  pid: 200,
  bundleName: 'Safari.app',
  bundlePath: '/Applications/Safari.app',
  executableName: 'Safari',
  localizedName: 'Safari',
  bundleId: 'com.apple.Safari',
};

describe('macosManageApps', () => {
  beforeEach(() => {
    execFileMock.mockReset();
    realpathMock.mockReset();
    fakeExec(macOS({}));
  });

  describe('list', () => {
    it('lists each regular app from NSWorkspace on both surfaces, named by its executable, with the application name lifecycle actions take', async () => {
      fakeExec(workspace(FINDER, FIREFOX, VSCODE, BARE));
      const result = await runToolContract(macosManageApps, { action: 'list' });
      expect(result.structuredContent).toEqual({
        action: 'list',
        apps: [
          {
            name: 'Finder',
            app_name: 'Finder',
            bundle_id: 'com.apple.finder',
            pid: 748,
            visible: true,
            frontmost: false,
          },
          // The executable name, as System Events names the process, not the localized "Firefox".
          {
            name: 'firefox',
            app_name: 'Firefox',
            bundle_id: 'org.mozilla.firefox',
            pid: 2227,
            visible: true,
            frontmost: true,
          },
          {
            name: 'Code',
            app_name: 'Visual Studio Code',
            bundle_id: 'com.microsoft.VSCode',
            pid: 43063,
            visible: false,
            frontmost: false,
          },
          {
            name: 'qemu-system-aarch64',
            app_name: null,
            bundle_id: null,
            pid: 5150,
            visible: true,
            frontmost: false,
          },
        ],
      });
      expect(contentText(result).split('\n')).toEqual([
        '**action:** list',
        '## Running Applications (4)',
        '- name: `Finder` app_name: `Finder` pid: 748 visible: true frontmost: false bundle_id: `com.apple.finder`',
        '- name: `firefox` app_name: `Firefox` pid: 2227 visible: true frontmost: true — frontmost bundle_id: `org.mozilla.firefox`',
        '- name: `Code` app_name: `Visual Studio Code` pid: 43063 visible: false frontmost: false — hidden bundle_id: `com.microsoft.VSCode`',
        // A null is named, never dropped: plain text, where a real value is a code span.
        '- name: `qemu-system-aarch64` app_name: (none) pid: 5150 visible: true frontmost: false bundle_id: (none)',
      ]);
    });

    it('leaves out accessory apps, app extensions, and exited apps, keeping NSWorkspace order', async () => {
      fakeExec(workspace(CONTROL_CENTER, MESSAGES_EXTENSION, VSCODE, EXITED, FINDER));
      const result = await runToolContract(macosManageApps, { action: 'list' });
      const { apps } = result.structuredContent as { apps: Array<{ pid: number }> };
      expect(apps.map((a) => a.pid)).toEqual([43063, 748]);
      expect(contentText(result).split('\n')[1]).toBe('## Running Applications (2)');
    });

    it('lists two regular apps that share an executable name as two rows, each with its own details', async () => {
      const vscodium = {
        ...VSCODE,
        pid: 51000,
        bundleName: 'VSCodium.app',
        bundleId: 'com.vscodium',
        hidden: false,
      };
      fakeExec(workspace(VSCODE, vscodium));
      const result = await runToolContract(macosManageApps, { action: 'list' });
      expect(result.structuredContent).toEqual({
        action: 'list',
        apps: [
          {
            name: 'Code',
            app_name: 'Visual Studio Code',
            bundle_id: 'com.microsoft.VSCode',
            pid: 43063,
            visible: false,
            frontmost: false,
          },
          {
            name: 'Code',
            app_name: 'VSCodium',
            bundle_id: 'com.vscodium',
            pid: 51000,
            visible: true,
            frontmost: false,
          },
        ],
      });
    });

    it.each([
      ['no apps running', []],
      ['only accessory apps and extensions running', [CONTROL_CENTER, MESSAGES_EXTENSION]],
    ])('with %s lists none, on both surfaces', async (_label, entries) => {
      fakeExec(workspace(...entries));
      const result = await runToolContract(macosManageApps, { action: 'list' });
      expect(result.structuredContent).toEqual({ action: 'list', apps: [] });
      expect(contentText(result)).toBe(
        ['**action:** list', '## Running Applications (0)'].join('\n'),
      );
    });

    it('renders a bundle identifier spelled "(none)" apart from a null one', async () => {
      fakeExec(workspace({ ...FINDER, bundleId: '(none)' }, { ...BARE, pid: 500 }));
      const result = await runToolContract(macosManageApps, { action: 'list' });
      expect(contentText(result).split('\n').slice(2)).toEqual([
        '- name: `Finder` app_name: `Finder` pid: 748 visible: true frontmost: false bundle_id: `(none)`',
        '- name: `qemu-system-aarch64` app_name: (none) pid: 500 visible: true frontmost: false bundle_id: (none)',
      ]);
    });

    it('fails as an internal error naming the PID when a regular app has no executable name', async () => {
      fakeExec(workspace(FINDER, { ...VSCODE, executableName: null }));
      expect(await failureOf({ action: 'list' })).toEqual({
        code: -32603,
        message: 'NSWorkspace reported no executable for the running app with PID 43063.',
        data: undefined,
      });
    });

    it.each(['hidden', 'active'])(
      'fails as an internal error naming the PID when a regular app’s %s flag could not be read',
      async (flag) => {
        fakeExec(workspace(FINDER, { ...VSCODE, [flag]: null }));
        expect(await failureOf({ action: 'list' })).toEqual({
          code: -32603,
          message:
            'NSWorkspace reported no hidden or active state for the running app with PID 43063.',
          data: undefined,
        });
      },
    );

    it('lists the regular apps past an accessory app whose flags could not be read', async () => {
      fakeExec(workspace({ ...CONTROL_CENTER, hidden: null, active: null }, FINDER));
      const result = await runToolContract(macosManageApps, { action: 'list' });
      expect(result.structuredContent).toMatchObject({ action: 'list', apps: [{ pid: 748 }] });
      expect(contentText(result).split('\n')[1]).toBe('## Running Applications (1)');
    });

    it('leaves out an app whose activation policy could not be read, on both surfaces', async () => {
      fakeExec(workspace(FINDER, { ...VSCODE, activationPolicy: null }));
      const result = await runToolContract(macosManageApps, { action: 'list' });
      const { apps } = result.structuredContent as { apps: Array<{ pid: number }> };
      expect(apps.map((a) => a.pid)).toEqual([748]);
      expect(contentText(result).split('\n').slice(1)).toEqual([
        '## Running Applications (1)',
        '- name: `Finder` app_name: `Finder` pid: 748 visible: true frontmost: false bundle_id: `com.apple.finder`',
      ]);
    });

    it.each([
      'Finder',
      '{}',
      '',
      // The shape the System Events list printed, which the NSWorkspace read does not accept.
      '[{"name":"Finder","bundleId":"com.apple.finder","pid":748,"visible":true,"frontmost":false}]',
    ])('whose NSWorkspace read prints %j fails as an internal error', async (stdout) => {
      fakeExec(macOS({}, stdout));
      expect(await failureOf({ action: 'list' })).toEqual({
        code: -32603,
        message: 'The running-application list read from NSWorkspace was not a JSON list.',
        data: undefined,
      });
    });

    it('reads NSWorkspace in one osascript run and scripts no app, so a System Events denial never reaches it', async () => {
      fakeExec((cmd, args) =>
        (args.at(-1) ?? '').includes('System Events')
          ? {
              stderr:
                'execution error: Not authorized to send Apple events to System Events. (-1743)',
            }
          : workspace(FINDER)(cmd, args),
      );
      const result = await runToolContract(macosManageApps, { action: 'list' });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ apps: [{ pid: 748 }] });
      const calls = execFileMock.mock.calls;
      expect(calls).toHaveLength(1);
      const [cmd, args] = calls[0] ?? [];
      expect(cmd).toBe(SYSTEM_BINARIES.osascript);
      expect(args?.slice(0, 3)).toEqual(['-l', 'JavaScript', '-e']);
      const script = args?.at(-1) ?? '';
      expect(script).toContain('$.NSWorkspace.sharedWorkspace.runningApplications');
      expect(script).not.toMatch(/System Events|Application\(|tell application/);
    });

    it.each(['nsscreen-read', 'process-enumeration'] as const)(
      'runs while a %s run holds the exclusion, taking no side of it',
      async (side) => {
        fakeExec(workspace(FINDER));
        let release: () => void = () => {};
        const held = runExclusive(
          side,
          new AbortController().signal,
          10_000,
          () => new Promise<void>((resolve) => (release = resolve)),
        );
        let listed: unknown;
        const listing = settle({ action: 'list' }).then((outcome) => {
          listed = outcome;
        });
        try {
          // One macrotask turn: every step of a list that is not waiting on the exclusion has run.
          await new Promise((resolve) => setImmediate(resolve));
          expect(listed).toMatchObject({ value: { action: 'list', apps: [{ pid: 748 }] } });
        } finally {
          release();
          await Promise.all([held, listing]);
        }
      },
    );

    it('each row’s app_name is the name quit, force_quit, hide, and show address the app by', async () => {
      fakeExec(workspace(VSCODE));
      const listed = await runToolContract(macosManageApps, { action: 'list' });
      const [row] = (listed.structuredContent as { apps: Array<{ app_name: string | null }> }).apps;
      const appName = row?.app_name ?? '';
      expect(appName).toBe('Visual Studio Code');
      const lit = '"Visual Studio Code"';
      for (const [action, first] of [
        ['quit', `application ${lit} is running`],
        ['force_quit', workspaceArgs],
        ['hide', pidScript(lit)],
        ['show', pidScript(lit)],
      ] as const) {
        execFileMock.mockReset();
        // Only the application name reads as running: the process name "Code" would not.
        fakeExec(action === 'force_quit' ? workspace(VSCODE) : macOS({ [appName]: VSCODE.pid }));
        expect(await settle({ action, app_name: appName })).toEqual({
          value: { action, success: true, app_name: appName },
        });
        expect(spawns()[0]).toEqual([
          SYSTEM_BINARIES.osascript,
          typeof first === 'string' ? ['-e', first] : first,
        ]);
      }
    });
  });

  it.each([
    {
      label: 'frontmost with a window open',
      action: 'frontmost',
      stdout: '{"name":"Safari","bundleId":"com.apple.Safari","pid":200,"windowTitle":"My Page"}',
      output: {
        action: 'frontmost',
        app: { name: 'Safari', bundle_id: 'com.apple.Safari', pid: 200, window_title: 'My Page' },
      },
      text: [
        '**action:** frontmost',
        'name: `Safari` pid: 200',
        'bundle_id: `com.apple.Safari`',
        'window_title: `My Page`',
      ],
    },
    {
      label: 'frontmost with no bundle identifier or window',
      action: 'frontmost',
      stdout: '{"name":"Helper","bundleId":null,"pid":300,"windowTitle":null}',
      output: {
        action: 'frontmost',
        app: { name: 'Helper', bundle_id: null, pid: 300, window_title: null },
      },
      text: [
        '**action:** frontmost',
        'name: `Helper` pid: 300',
        'bundle_id: (none)',
        'window_title: (no window)',
      ],
    },
  ] as const)(
    '$label returns the same result on both surfaces',
    async ({ action, stdout, output, text }) => {
      fakeExec(macOS({}, stdout));
      const result = await runToolContract(macosManageApps, { action });
      expect(result.structuredContent).toEqual(output);
      expect(contentText(result)).toBe(text.join('\n'));
    },
  );

  it.each(['Safari', '[]', '{"name":"Safari","pid":200}', ''])(
    'frontmost whose script prints %j fails as an internal error',
    async (stdout) => {
      fakeExec(macOS({}, stdout));
      expect(await failureOf({ action: 'frontmost' })).toEqual({
        code: -32603,
        message: 'The frontmost-application script printed output in an unexpected shape.',
        data: undefined,
      });
    },
  );

  describe('frontmost', () => {
    it('with no process in front runs its script to null and fails as no_frontmost_app', async () => {
      fakeSystemEvents([
        { name: 'Finder', pid: 748, bundleId: 'com.apple.finder' },
        { name: 'Safari', pid: 3380, bundleId: 'com.apple.Safari', windows: ['Home'] },
      ]);
      const result = await runToolContract(macosManageApps, { action: 'frontmost' });
      expect(contractError(result)).toEqual({
        code: -32001,
        message: 'No frontmost application found',
        data: {
          reason: 'no_frontmost_app',
          recovery: { hint: declaredRecovery('no_frontmost_app') },
        },
      });
    });

    // A process quitting mid-read raises -1719; it is no evidence that nothing is in front.
    it('whose script fails with Invalid index (-1719) settles as the service’s own failure, never no_frontmost_app', async () => {
      fakeExec(() => ({ stderr: 'execution error: Error: Error: Invalid index. (-1719)' }));
      expect(await failureOf({ action: 'frontmost' })).toEqual({
        code: -32603,
        message: 'osascript failed: execution error: Error: Error: Invalid index. (-1719)',
        data: undefined,
      });
    });
  });

  describe('launch', () => {
    it.each([
      {
        label: 'by app_name',
        args: { action: 'launch', app_name: 'Safari' },
        argv: ['-a', 'Safari'],
        appName: 'Safari',
      },
      {
        label: 'by bundle_id, hidden',
        args: { action: 'launch', bundle_id: 'com.apple.Safari', hidden: true },
        argv: ['-j', '-b', 'com.apple.Safari'],
        appName: 'com.apple.Safari',
      },
    ] as const)(
      '$label runs open by absolute path with discrete argv',
      async ({ args, argv, appName }) => {
        const result = await runToolContract(macosManageApps, args);
        expect(result.structuredContent).toEqual({
          action: 'launch',
          success: true,
          app_name: appName,
        });
        expect(contentText(result)).toBe(
          ['**action:** launch', `app_name: \`${appName}\``, 'success: true'].join('\n'),
        );
        expect(spawns()).toEqual([[SYSTEM_BINARIES.open, argv]]);
      },
    );
  });

  it.each([
    {
      label: 'launch of an app_name no app has',
      args: { action: 'launch', app_name: 'DoesNotExist' },
      outcome: () => ({ stderr: "Unable to find application named 'DoesNotExist'" }),
      failure: {
        code: -32001,
        message: 'Application "DoesNotExist" was not found.',
        data: { reason: 'app_not_found' },
      },
    },
    {
      label: 'launch of an unknown bundle_id',
      args: { action: 'launch', bundle_id: 'com.zz.nonexistent.qx' },
      outcome: () => ({
        stderr:
          'LSCopyApplicationURLsForBundleIdentifier() failed while trying to determine the application with bundle identifier com.zz.nonexistent.qx.',
      }),
      failure: {
        code: -32001,
        message: 'Application "com.zz.nonexistent.qx" was not found.',
        data: { reason: 'app_not_found' },
      },
    },
    {
      label: 'launch failing in a way no reason covers',
      args: { action: 'launch', app_name: 'Broken' },
      outcome: () => ({
        stderr:
          'LSOpenURLsWithRole() failed with error -10810 for the file /Applications/Broken.app.',
      }),
      failure: {
        code: -32603,
        message:
          'open failed: LSOpenURLsWithRole() failed with error -10810 for the file /Applications/Broken.app.',
        data: undefined,
      },
    },
    {
      label: 'force_quit whose kill fails',
      args: { action: 'force_quit', app_name: 'Safari' },
      outcome: (cmd: string, args: string[]) =>
        cmd === SYSTEM_BINARIES.kill
          ? { stderr: 'kill: 200: No such process' }
          : workspace(SAFARI)(cmd, args),
      failure: {
        code: -32603,
        message: 'kill failed: kill: 200: No such process',
        data: undefined,
      },
    },
  ])(
    '$label reports what the program printed, never the command line',
    async ({ args, outcome, failure }) => {
      fakeExec(outcome);
      expect(await failureOf(args)).toEqual(failure);
    },
  );

  describe('quit, force_quit, hide, and show', () => {
    it('force_quit returns the requested name on both surfaces and signals only the resolved PID', async () => {
      fakeExec(macOS({ 'Visual Studio Code': 43063 }, JSON.stringify([VSCODE])));
      const result = await runToolContract(macosManageApps, {
        action: 'force_quit',
        app_name: 'Visual Studio Code',
      });
      expect(result.structuredContent).toEqual({
        action: 'force_quit',
        app_name: 'Visual Studio Code',
        success: true,
      });
      expect(contentText(result).split('\n')).toEqual([
        '**action:** force_quit',
        'app_name: `Visual Studio Code`',
        'success: true',
      ]);
      expect(spawns().slice(1)).toEqual([[SYSTEM_BINARIES.kill, ['-9', '43063']]]);
    });

    it.each([
      { name: 'Safari', lit: '"Safari"' },
      // Checked by application name: the process runs as "Code", and no System Events lookup runs.
      { name: 'Visual Studio Code', lit: '"Visual Studio Code"' },
      // U+0001 sits raw between the quotes: JSON's backslash-u form does not compile.
      { name: CTL_NAME, lit: '"Zz\u0001ctl"' },
    ])('quit on a running $lit checks it by that name, then quits it', async ({ name, lit }) => {
      fakeExec(macOS({ [name]: 4242 }));
      expect(await settle({ action: 'quit', app_name: name })).toEqual({
        value: { action: 'quit', success: true, app_name: name },
      });
      expect(spawns()).toEqual([
        [SYSTEM_BINARIES.osascript, ['-e', `application ${lit} is running`]],
        [SYSTEM_BINARIES.osascript, ['-e', `tell application ${lit} to quit`]],
      ]);
    });

    it.each([
      ['Visual Studio Code', 43063],
      ['VISUAL STUDIO CODE.APP', 43063],
      ['code', 43063],
      [CTL_NAME, 4242],
      ['Finder.app', 748],
      ['/System/Library/CoreServices/Finder.app', 748],
      ['/System/Library/./CoreServices//Finder.app/', 748],
      ['Control Center', 753],
      ['Docker Sailor', 1045],
      ['BTTRelaunch', 570],
    ] as const)('force_quit resolves %s without scripting an app', async (name, pid) => {
      fakeExec(
        workspace(
          VSCODE,
          FINDER,
          CONTROL_CENTER,
          { ...SAFARI, pid: 4242, localizedName: CTL_NAME },
          {
            ...CONTROL_CENTER,
            pid: 1045,
            bundleName: 'Docker Sailor.app',
            bundlePath: '/Applications/Docker.app/Contents/MacOS/Docker Sailor.app',
            localizedName: 'Docker Sailor',
            executableName: 'com.docker.sailor',
          },
          {
            ...CONTROL_CENTER,
            pid: 570,
            bundleName: 'BTTRelaunch.app',
            bundlePath: '/Applications/BetterTouchTool.app/Contents/Resources/BTTRelaunch.app',
            localizedName: 'BTTRelaunch',
            executableName: 'BTTRelaunch',
            activationPolicy: 2,
          },
        ),
      );
      expect(await settle({ action: 'force_quit', app_name: name })).toEqual({
        value: { action: 'force_quit', success: true, app_name: name },
      });
      expect(spawns()).toEqual([
        [SYSTEM_BINARIES.osascript, workspaceArgs],
        [SYSTEM_BINARIES.kill, ['-9', String(pid)]],
      ]);
      expect(execFileMock.mock.calls[0]?.[1].at(-1)).not.toMatch(/System Events|Application\(/);
    });

    it('accepts different path casing only when the volume resolves it to that app', async () => {
      fakeExec(workspace(FINDER));
      const app_name = '/system/library/coreservices/FINDER.app';
      const args = { action: 'force_quit', app_name };
      realpathMock.mockResolvedValueOnce(FINDER.bundlePath);
      await settle(args);
      expect(realpathMock).toHaveBeenCalledWith(app_name);
      expect(spawns().at(-1)).toEqual([SYSTEM_BINARIES.kill, ['-9', '748']]);
      realpathMock.mockRejectedValueOnce(Object.assign(new Error(), { code: 'ENOENT' }));
      expect(await failureOf(args)).toMatchObject({ data: { reason: 'not_running' } });
      realpathMock.mockResolvedValueOnce('/Other/Unexpected.app');
      expect(await failureOf(args)).toMatchObject({ data: { reason: 'not_running' } });
      realpathMock.mockRejectedValueOnce(
        Object.assign(new Error('/private/secret'), { code: 'EACCES' }),
      );
      expect(await failureOf(args)).toMatchObject({ code: -32603 });
      expect(await failureOf({ ...args, app_name: '/Other/Unlisted.app' })).toMatchObject({
        data: { reason: 'not_running' },
      });
      expect(realpathMock).toHaveBeenCalledTimes(4);
      expect(spawns().filter(([cmd]) => cmd === SYSTEM_BINARIES.kill)).toHaveLength(1);
    });

    it('does not signal a process when path verification is cancelled', async () => {
      fakeExec(workspace(FINDER));
      const controller = new AbortController();
      realpathMock.mockImplementationOnce(async () => {
        controller.abort();
        return FINDER.bundlePath;
      });
      const result = await settle(
        { action: 'force_quit', app_name: '/system/library/coreservices/finder.app' },
        controller.signal,
      );
      expect(result).toBe(controller.signal.reason);
      expect(spawns()).toHaveLength(1);
    });

    it.each([
      ['/System/Library/CoreServices/Missing/../Finder.app', 'ENOENT'],
      ['/System/Library/CoreServices/Finder.app/Missing/..', 'ENOENT'],
      ['/System/Library/CoreServices/Finder.app/Contents/Info.plist/./../..', 'ENOTDIR'],
      ['/System/Library/CoreServices/Finder.app/.', 'ENOTDIR'],
    ])('never signals when the filesystem rejects %s', async (app_name, code) => {
      fakeExec(workspace(FINDER));
      realpathMock.mockRejectedValueOnce(Object.assign(new Error(), { code }));
      expect(await failureOf({ action: 'force_quit', app_name })).toMatchObject({
        data: { reason: 'not_running' },
      });
      expect(realpathMock).toHaveBeenCalledWith(app_name);
      expect(spawns()).toEqual([[SYSTEM_BINARIES.osascript, workspaceArgs]]);
    });

    it.each([
      '/System/Library/CoreServices/Applications/../Finder.app',
      '/System/Library/CoreServices/Finder.app/Contents/..',
      '/System/Library/CoreServices/Finder.app/.',
    ])('accepts %s when it resolves to the running app', async (app_name) => {
      fakeExec(workspace(FINDER));
      realpathMock.mockResolvedValueOnce(FINDER.bundlePath);
      await settle({ action: 'force_quit', app_name });
      expect(realpathMock).toHaveBeenCalledWith(app_name);
      expect(spawns().at(-1)).toEqual([SYSTEM_BINARIES.kill, ['-9', '748']]);
    });

    it('force_quit prefers a listed app_name to another app’s aliases and an extension', async () => {
      fakeExec(
        workspace(
          MESSAGES_EXTENSION,
          { ...VSCODE, localizedName: 'Messages', executableName: 'Messages' },
          {
            ...FINDER,
            bundleName: 'Messages.app',
            bundlePath: '/System/Applications/Messages.app',
          },
        ),
      );
      await settle({ action: 'force_quit', app_name: 'messages' });
      expect(spawns().slice(1)).toEqual([[SYSTEM_BINARIES.kill, ['-9', '748']]]);
    });

    it.each([
      ['Messages', MESSAGES_EXTENSION],
      ['Messages', { ...MESSAGES_EXTENSION, activationPolicy: 0 }],
      [
        'Finder',
        {
          ...FINDER,
          bundleName: 'Helper.app',
          bundlePath: '/Applications/Helper.app',
          activationPolicy: 2,
        },
      ],
      [
        'Finder',
        {
          ...FINDER,
          bundleName: 'Helper.app',
          bundlePath: '/Applications/Finder.app/Contents/Library/Helper.app',
          activationPolicy: 1,
        },
      ],
      ['Finder', { ...FINDER, bundleName: null, bundlePath: null, activationPolicy: 1 }],
      ['Finder', { ...FINDER, pid: 0 }],
      ['Finder', EXITED],
      ['/Other/Finder.app', FINDER],
    ] as const)('force_quit never signals a non-target for %s', async (app_name, entry) => {
      fakeExec(workspace(entry));
      const result = await runToolContract(macosManageApps, { action: 'force_quit', app_name });
      const hint = declaredRecovery('not_running');
      expect(contractError(result)).toMatchObject({
        code: -32001,
        data: { reason: 'not_running', recovery: { hint } },
      });
      expect(contentText(result)).toContain(hint);
      expect(spawns()).toEqual([[SYSTEM_BINARIES.osascript, workspaceArgs]]);
    });

    it('force_quit rejects a shared alias but resolves one app by absolute path', async () => {
      fakeExec(workspace(VSCODE, { ...SAFARI, localizedName: 'Code' }));
      const result = await runToolContract(macosManageApps, {
        action: 'force_quit',
        app_name: 'code',
      });
      const hint =
        'Pass a unique name or absolute .app path as app_name. If several processes share both, use Activity Monitor.';
      expect(contractError(result)).toMatchObject({
        code: -32602,
        data: { reason: 'invalid_arguments', recovery: { hint } },
      });
      expect(contentText(result)).toContain(hint);
      expect(spawns()).toHaveLength(1);
      await settle({ action: 'force_quit', app_name: SAFARI.bundlePath });
      expect(spawns().slice(2)).toEqual([[SYSTEM_BINARIES.kill, ['-9', '200']]]);
    });

    it('force_quit distinguishes listed bundle names and absolute paths differing only in case', async () => {
      fakeExec(
        workspace(
          {
            ...FINDER,
            pid: 992,
            bundleName: 'finder.app',
            bundlePath: '/System/Library/CoreServices/finder.app',
          },
          FINDER,
        ),
      );
      await settle({ action: 'force_quit', app_name: 'Finder' });
      await settle({ action: 'force_quit', app_name: '/System/Library/CoreServices/finder.app' });
      expect(spawns().filter(([cmd]) => cmd === SYSTEM_BINARIES.kill)).toEqual([
        [SYSTEM_BINARIES.kill, ['-9', '748']],
        [SYSTEM_BINARIES.kill, ['-9', '992']],
      ]);
    });

    it('force_quit leaves same-path instances alone and suggests Activity Monitor', async () => {
      fakeExec(workspace(FINDER, { ...FINDER, pid: 888 }));
      const result = await runToolContract(macosManageApps, {
        action: 'force_quit',
        app_name: FINDER.bundlePath,
      });
      expect(contractError(result)).toMatchObject({
        code: -32602,
        data: {
          reason: 'invalid_arguments',
          recovery: { hint: expect.stringContaining('Activity Monitor') },
        },
      });
      expect(contentText(result)).toContain('Activity Monitor');
      expect(spawns()).toHaveLength(1);
    });

    it('does not mistake an ordinary directory named like the executable for a parent app', async () => {
      fakeExec(
        workspace({
          ...CONTROL_CENTER,
          bundlePath: '/Applications/Utilities/Menu.app',
          bundleName: 'Menu.app',
          executableName: 'Utilities',
        }),
      );
      await settle({ action: 'force_quit', app_name: 'Utilities' });
      expect(spawns().slice(1)).toEqual([[SYSTEM_BINARIES.kill, ['-9', '753']]]);
    });

    it('force_quit never substitutes a helper whose executable matches a parent bundle filename', async () => {
      fakeExec(
        workspace({
          ...CONTROL_CENTER,
          bundleName: 'Helper.app',
          bundlePath: '/Applications/Parent.app/Contents/Library/LoginItems/Helper.app',
          executableName: 'Parent.app',
        }),
      );
      expect(await failureOf({ action: 'force_quit', app_name: 'Parent.app' })).toMatchObject({
        data: { reason: 'not_running' },
      });
      expect(spawns()).toHaveLength(1);
    });

    it.each([
      ['Code', 'Helper.app'],
      ['Visual Studio Code', 'Helper.app'],
      ['Visual Studio Code', 'Visual Studio Code.app'],
    ])(
      'does not substitute a nested %s helper (%s) for its parent',
      async (app_name, bundleName) => {
        fakeExec(
          workspace({
            ...VSCODE,
            activationPolicy: 1,
            localizedName: 'Visual Studio Code',
            bundleName,
            bundlePath: `/Applications/Visual Studio Code.app/Contents/Helpers/${bundleName}`,
          }),
        );
        expect(await failureOf({ action: 'force_quit', app_name })).toMatchObject({
          data: { reason: 'not_running' },
        });
        expect(spawns()).toHaveLength(1);
      },
    );

    it('does not infer an accessory alias when its parent path is unknown', async () => {
      fakeExec(workspace({ ...CONTROL_CENTER, bundlePath: null }));
      expect(await failureOf({ action: 'force_quit', app_name: 'Control Center' })).toMatchObject({
        code: -32603,
      });
      expect(spawns()).toHaveLength(1);
    });

    it.each([
      { ...CONTROL_CENTER, localizedName: 'Finder', activationPolicy: null },
      { ...CONTROL_CENTER, localizedName: 'Finder', bundleReadFailed: true },
      {
        ...CONTROL_CENTER,
        bundleName: 'Finder.app.app',
        bundlePath: '/Other/Finder.app.app',
        activationPolicy: 2,
      },
    ])('a listed bundle wins over a less specific match for $bundleName', async (other) => {
      fakeExec(workspace(other, FINDER));
      const app_name = other.activationPolicy === 2 ? 'Finder.app' : 'Finder';
      await settle({ action: 'force_quit', app_name });
      expect(spawns().slice(1)).toEqual([[SYSTEM_BINARIES.kill, ['-9', '748']]]);
    });

    it.each([
      ['Siri', '810'],
      ['Siri AI', '811'],
    ])(
      'prefers the accessory bundle %s when both accessories share a localized name',
      async (app_name, pid) => {
        fakeExec(
          workspace(
            {
              ...CONTROL_CENTER,
              pid: 811,
              bundleName: 'Siri AI.app',
              bundlePath: '/System/Applications/Siri AI.app',
              localizedName: 'Siri',
              executableName: 'Siri AI',
            },
            {
              ...CONTROL_CENTER,
              pid: 810,
              bundleName: 'Siri.app',
              bundlePath: '/System/Library/CoreServices/Siri.app',
              localizedName: 'Siri',
              executableName: 'Siri',
            },
          ),
        );
        await settle({ action: 'force_quit', app_name });
        expect(spawns().slice(1)).toEqual([[SYSTEM_BINARIES.kill, ['-9', pid]]]);
      },
    );

    it('rejects an alias that is also a background bundle name', async () => {
      fakeExec(
        workspace(VSCODE, {
          ...FINDER,
          bundleName: 'Code.app',
          bundlePath: '/Other/Code.app',
          activationPolicy: 2,
        }),
      );
      expect(await failureOf({ action: 'force_quit', app_name: 'Code' })).toMatchObject({
        data: { reason: 'invalid_arguments' },
      });
      expect(spawns()).toHaveLength(1);
    });

    it('force_quit fails closed on inconsistent bundle metadata', async () => {
      fakeExec(workspace({ ...FINDER, bundlePath: '/Applications/Other.app' }));
      expect(await failureOf({ action: 'force_quit', app_name: 'Finder' })).toMatchObject({
        code: -32603,
      });
      expect(spawns()).toHaveLength(1);
    });

    it.each([
      '748',
      '748garbage',
      '[{}]',
      JSON.stringify([{ ...FINDER, pid: 7.5 }]),
      JSON.stringify([{ ...FINDER, pid: 4294968044 }]),
      JSON.stringify([{ ...FINDER, bundlePath: 'relative/Finder.app' }]),
      JSON.stringify([FINDER, { ...SAFARI, pid: 748 }]),
    ])('force_quit never signals after malformed output %s', async (stdout) => {
      fakeExec(() => ({ stdout }));
      const result = await runToolContract(macosManageApps, {
        action: 'force_quit',
        app_name: 'Finder',
      });
      expect(contractError(result)).toMatchObject({ code: -32603 });
      expect(spawns()).toHaveLength(1);
    });

    it.each([
      {
        action: 'hide',
        name: 'Visual Studio Code',
        lit: '"Visual Studio Code"',
        pid: 4397,
        jxa: [
          'const se = Application("System Events");',
          'se.processes.whose({unixId: 4397})[0].visible = false;',
          '',
        ],
      },
      {
        action: 'show',
        name: 'Visual Studio Code',
        lit: '"Visual Studio Code"',
        pid: 4397,
        jxa: [
          'const se = Application("System Events");',
          'se.processes.whose({unixId: 4397})[0].visible = true;',
          'Application("Visual Studio Code").activate();',
        ],
      },
      // The JXA activate call keeps JSON encoding for the name.
      {
        action: 'show',
        name: CTL_NAME,
        lit: '"Zz\u0001ctl"',
        pid: 4242,
        jxa: [
          'const se = Application("System Events");',
          'se.processes.whose({unixId: 4242})[0].visible = true;',
          'Application("Zz\\u0001ctl").activate();',
        ],
      },
    ])(
      '$action $lit acts on the PID its lookup resolved',
      async ({ action, name, lit, pid, jxa }) => {
        fakeExec(macOS({ [name]: pid }));
        expect(await settle({ action, app_name: name })).toEqual({
          value: { action, success: true, app_name: name },
        });
        expect(spawns()).toEqual([
          [SYSTEM_BINARIES.osascript, ['-e', pidScript(lit)]],
          [SYSTEM_BINARIES.osascript, ['-l', 'JavaScript', '-e', jxa.join('\n')]],
        ]);
      },
    );

    /** The message names the app as a JSON string, so a control character in it is an escape, never raw. */
    const CTL_NOT_RUNNING = '"Zz\\u0001ctl" is not running';

    it.each([
      { action: 'quit', name: CTL_NAME, lit: '"Zz\u0001ctl"', message: CTL_NOT_RUNNING },
      { action: 'force_quit', name: CTL_NAME, lit: '"Zz\u0001ctl"', message: CTL_NOT_RUNNING },
      { action: 'hide', name: CTL_NAME, lit: '"Zz\u0001ctl"', message: CTL_NOT_RUNNING },
      { action: 'show', name: CTL_NAME, lit: '"Zz\u0001ctl"', message: CTL_NOT_RUNNING },
      // A quote and a backslash are escaped in the literal, and in the message.
      {
        action: 'quit',
        name: 'My "App" \\ 2',
        lit: '"My \\"App\\" \\\\ 2"',
        message: '"My \\"App\\" \\\\ 2" is not running',
      },
    ] as const)(
      '$action on a $lit that is not running fails as not_running after the running check alone',
      async ({ action, name, lit, message }) => {
        if (action === 'force_quit') fakeExec(workspace());
        const result = await runToolContract(macosManageApps, { action, app_name: name });
        expect(contractError(result)).toEqual({
          code: -32001,
          message,
          data: { reason: 'not_running', recovery: { hint: declaredRecovery('not_running') } },
        });
        expect(spawns()).toEqual([
          [
            SYSTEM_BINARIES.osascript,
            action === 'force_quit'
              ? workspaceArgs
              : ['-e', action === 'quit' ? `application ${lit} is running` : pidScript(lit)],
          ],
        ]);
      },
    );

    it.each(
      [
        {
          label: 'U+0000',
          name: `Zz${String.fromCharCode(0x00)}x`,
          message:
            'app_name contains U+0000 at UTF-16 offset 2, which osascript cannot pass to AppleScript.',
          hint: 'Remove U+0000 from app_name and call again.',
        },
        {
          label: 'an unpaired high surrogate',
          name: `Zz${String.fromCharCode(0xd83d)}x`,
          message:
            'app_name contains an unpaired surrogate U+D83D at UTF-16 offset 2, which AppleScript text cannot represent.',
          hint: 'Remove the unpaired surrogate from app_name, or send the whole character it belongs to.',
        },
        {
          label: 'an unpaired low surrogate',
          name: `${String.fromCharCode(0xdc00)}Zz`,
          message:
            'app_name contains an unpaired surrogate U+DC00 at UTF-16 offset 0, which AppleScript text cannot represent.',
          hint: 'Remove the unpaired surrogate from app_name, or send the whole character it belongs to.',
        },
      ].flatMap((row) =>
        (['quit', 'force_quit', 'hide', 'show'] as const).map((action) => ({ action, ...row })),
      ),
    )(
      '$action with an app_name containing $label fails as invalid input naming app_name, running nothing',
      async ({ action, name, message, hint }) => {
        // Were the script to run, this fake would report the app running.
        fakeExec(macOS({ [name]: 4242 }));
        const result = await runToolContract(macosManageApps, { action, app_name: name });
        expect(contractError(result)).toEqual({
          code: -32602,
          message,
          data: { reason: 'invalid_arguments', recovery: { hint } },
        });
        const lines = contentText(result).split('\n');
        expect(lines).toContain(`Error: ${message}`);
        expect(lines).toContain(`Recovery: ${hint}`);
        expect(lines).toContain('(reason invalid_arguments)');
        expect(execFileMock).not.toHaveBeenCalled();
      },
    );
  });
});

describe('macosManageApps cancellation', () => {
  beforeEach(() => {
    execFileMock.mockReset();
    fakeExec(macOS({ Safari: 200 }));
  });

  it('launch on a request already cancelled settles as RequestCancelled and runs no open', async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await runToolContract(
      macosManageApps,
      { action: 'launch', app_name: 'Safari' },
      { context: { signal: controller.signal } },
    );
    expect(contractError(result)).toMatchObject({ code: -32011 });
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it.each([
    ['launch', SYSTEM_BINARIES.open],
    ['force_quit', SYSTEM_BINARIES.kill],
  ])(
    '%s cancelled while %s runs rethrows the AbortError, not a mapped failure',
    async (action, binary) => {
      const controller = new AbortController();
      const rejections = fakeExec((cmd, args) => {
        if (cmd !== binary) return workspace(SAFARI)(cmd, args);
        controller.abort();
        return 'killed';
      });
      const err = await settle({ action, app_name: 'Safari' }, controller.signal);
      expect(rejections).toHaveLength(1);
      expect(err).toBe(rejections[0]);
    },
  );

  it('force_quit cancelled during the PID lookup kills nothing', async () => {
    const controller = new AbortController();
    // The lookup prints its PID just as the cancel lands.
    fakeExec((cmd, args) => {
      controller.abort();
      return workspace(SAFARI)(cmd, args);
    });
    const err = await settle({ action: 'force_quit', app_name: 'Safari' }, controller.signal);
    expect(err).toBe(controller.signal.reason);
    expect(spawns()).toEqual([[SYSTEM_BINARIES.osascript, workspaceArgs]]);
  });

  it('frontmost cancelled after the service classified its script’s failure rethrows that failure unchanged', async () => {
    fakeExec(() => ({ stderr: 'execution error: Error: Error: Invalid index. (-1719)' }));
    const controller = new AbortController();
    const service = getOsascriptService();
    const run = service.runJxa.bind(service);
    const failures: unknown[] = [];
    // The cancel lands after the service classified the failure, before the tool reads it.
    const spy = vi.spyOn(service, 'runJxa').mockImplementation((...args) =>
      run(...args).catch((e: unknown) => {
        failures.push(e);
        controller.abort();
        throw e;
      }),
    );
    onTestFinished(() => spy.mockRestore());
    const err = await settle({ action: 'frontmost' }, controller.signal);
    expect(failures).toEqual([expect.objectContaining({ code: -32603 })]);
    expect(err).toBe(failures[0]);
  });

  it('launch passes the caller’s signal to open beside its own timeout', async () => {
    const ctx = createMockContext({ errors: macosManageApps.errors });
    await macosManageApps.handler(
      macosManageApps.input.parse({ action: 'launch', app_name: 'Safari' }),
      ctx,
    );
    const opts = execFileMock.mock.calls.map((c) => c[2] as { signal?: AbortSignal });
    expect(opts).toEqual([{ timeout: 15_000, signal: expect.any(AbortSignal) }]);
    expect(opts[0]?.signal).toBe(ctx.signal);
  });
});

/**
 * System Events answers a query with by-name specifiers, which reach the first
 * process of that name, so each of these runs the tool's scripts against two
 * processes that share a name and checks that each is read or written as
 * itself.
 */
describe('macosManageApps with processes that share a name', () => {
  beforeEach(() => {
    execFileMock.mockReset();
  });

  it('frontmost reports the process in front, and its window, when an earlier process shares its name', async () => {
    fakeSystemEvents([
      { name: 'Code', pid: 100, bundleId: 'com.microsoft.VSCode', windows: ['main.ts — app'] },
      {
        name: 'Code',
        pid: 200,
        bundleId: 'com.vscodium',
        frontmost: true,
        windows: ['notes.md — docs', 'README.md — docs'],
      },
    ]);
    const result = await runToolContract(macosManageApps, { action: 'frontmost' });
    expect(result.structuredContent).toEqual({
      action: 'frontmost',
      app: { name: 'Code', bundle_id: 'com.vscodium', pid: 200, window_title: 'notes.md — docs' },
    });
    expect(contentText(result).split('\n')).toEqual([
      '**action:** frontmost',
      'name: `Code` pid: 200',
      'bundle_id: `com.vscodium`',
      'window_title: `notes.md — docs`',
    ]);
  });

  it.each([
    { action: 'hide', visible: true, events: ['visible=false Code/200'] },
    { action: 'show', visible: false, events: ['visible=true Code/200', 'activate Code'] },
  ] as const)(
    '$action writes visibility to the PID its lookup resolved, not to an earlier process of that name',
    async ({ action, visible, events }) => {
      const se = fakeSystemEvents(
        [
          { name: 'Code', pid: 100, bundleId: 'com.microsoft.VSCode', visible },
          { name: 'Code', pid: 200, bundleId: 'com.vscodium', visible },
        ],
        { running: { Code: 200 } },
      );
      expect(await settle({ action, app_name: 'Code' })).toEqual({
        value: { action, success: true, app_name: 'Code' },
      });
      expect(se.events).toEqual(events);
    },
  );
});

describe('macosManageApps content[] reads back as structuredContent under CommonMark', () => {
  /** Text an app can carry in a name, bundle identifier, or window title that markdown would act on. */
  const MARKUP = [
    '`',
    'a``b',
    '```',
    '*not emphasis* and **not strong**',
    '[x](https://example.com)',
    '\\*not emphasis\\*',
    '<b>not html</b> &amp; not an entity',
    ' padded ',
    'first line\n# not a heading',
    'x\n\n- not a list item',
    'one\r\ntwo\rthree',
  ];

  beforeEach(() => {
    execFileMock.mockReset();
    fakeExec(macOS({}));
  });

  it('list: each name, application name, and bundle identifier', async () => {
    fakeExec(
      workspace(
        ...MARKUP.map((name, i) => ({
          ...FINDER,
          pid: 1000 + i,
          executableName: name,
          bundleName: `${MARKUP.at(-i - 1)}.app`,
          bundleId: i === 0 ? null : (MARKUP.at(-i) ?? null),
        })),
      ),
    );
    const result = await runToolContract(macosManageApps, { action: 'list' });
    const { apps } = result.structuredContent as {
      apps: Array<{ name: string; app_name: string | null; pid: number; bundle_id: string | null }>;
    };
    expect(apps.map((a) => a.name)).toEqual(MARKUP);
    expect(apps.map((a) => a.app_name)).toEqual([...MARKUP].reverse());
    expect(commonMarkBlocks(contentText(result))).toEqual([
      'action: list',
      `Running Applications (${MARKUP.length})`,
      ...apps.map(
        (a) =>
          `name: ${a.name} app_name: ${a.app_name} pid: ${a.pid} visible: true frontmost: false bundle_id: ${a.bundle_id ?? '(none)'}`,
      ),
    ]);
  });

  it.each(MARKUP)('frontmost: a name, bundle identifier, and window title of %j', async (text) => {
    fakeSystemEvents([{ name: text, pid: 4242, bundleId: text, frontmost: true, windows: [text] }]);
    const result = await runToolContract(macosManageApps, { action: 'frontmost' });
    expect(result.structuredContent).toEqual({
      action: 'frontmost',
      app: { name: text, bundle_id: text, pid: 4242, window_title: text },
    });
    expect(commonMarkBlocks(contentText(result))).toEqual([
      `action: frontmost\nname: ${text} pid: 4242\nbundle_id: ${text}\nwindow_title: ${text}`,
    ]);
  });

  it.each(MARKUP)('launch: an app_name of %j', async (text) => {
    const result = await runToolContract(macosManageApps, { action: 'launch', app_name: text });
    expect(result.structuredContent).toEqual({ action: 'launch', success: true, app_name: text });
    expect(commonMarkBlocks(contentText(result))).toEqual([
      `action: launch\napp_name: ${text}\nsuccess: true`,
    ]);
  });
});
