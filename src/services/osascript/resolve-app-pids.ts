/**
 * @fileoverview NSWorkspace's running-application list, read once per call,
 * and the app-name resolution built on it. The read needs no permission, sends
 * no app an Apple event, and launches nothing.
 * @module services/osascript/resolve-app-pids
 */

import { realpath } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { type Context, z } from '@cyanheads/mcp-ts-core';
import { internalError, invalidParams } from '@cyanheads/mcp-ts-core/errors';
import { getOsascriptService } from '@/services/osascript/osascript-service.js';
import { parseJsonOutput } from '@/utils/parse-json-output.js';

/**
 * Every running application's PID with its localized name, bundle path and file name,
 * executable (process) name, bundle identifier, activation policy, and hidden
 * and active flags. A field whose read throws prints as null, so one
 * unreadable field never fails the whole list. The caller's name never enters
 * the script; it is matched against this list in TypeScript. AppKit runs in an
 * osascript process of its own: AppKit and System Events in one JXA process
 * fail with "Can't convert types". It takes no side of the NSScreen /
 * process-enumeration exclusion: reading NSWorkspace, unlike NSScreen, does
 * not disturb a concurrent System Events process enumeration.
 */
const RUNNING_APPS_JXA = `ObjC.import('AppKit');
const apps = $.NSWorkspace.sharedWorkspace.runningApplications;
const text = (value) => { const s = ObjC.unwrap(value); return typeof s === 'string' ? s : null; };
const out = [];
for (let i = 0; i < Number(apps.count); i++) {
  const app = apps.objectAtIndex(i);
  const entry = { pid: Number(app.processIdentifier), localizedName: null, bundleName: null, bundlePath: null, executableName: null, bundleId: null, activationPolicy: null, hidden: null, active: null };
  try { entry.localizedName = text(app.localizedName); } catch (e) {}
  try {
    const bundle = app.bundleURL;
    if (bundle !== null) {
      entry.bundleName = text(bundle.lastPathComponent);
      entry.bundlePath = text(bundle.path);
    }
  } catch (e) { entry.bundleReadFailed = true; }
  try { entry.executableName = text(app.executableURL.lastPathComponent); } catch (e) {}
  try { entry.bundleId = text(app.bundleIdentifier); } catch (e) {}
  try { entry.activationPolicy = Number(app.activationPolicy); } catch (e) {}
  try { entry.hidden = app.hidden; } catch (e) {}
  try { entry.active = app.active; } catch (e) {}
  out.push(entry);
}
JSON.stringify(out);`;

/** The NSWorkspace read answers in about 150 ms; this bounds a stuck osascript process. */
const RESOLVE_TIMEOUT_MS = 5_000;

const RunningAppSchema = z.object({
  pid: z.number().int(),
  localizedName: z.string().nullable(),
  bundleName: z.string().nullable(),
  executableName: z.string().nullable(),
  bundleId: z.string().nullable(),
  activationPolicy: z.number().int().nullable(),
  hidden: z.boolean().nullable(),
  active: z.boolean().nullable(),
});

/** A running application as NSWorkspace reports it. */
export type RunningApp = z.infer<typeof RunningAppSchema>;

/** The fields name resolution reads, so a resolution never fails on a flag it does not use. */
const NamedAppSchema = RunningAppSchema.pick({
  pid: true,
  localizedName: true,
  bundleName: true,
  executableName: true,
  activationPolicy: true,
});

type NamedApp = z.infer<typeof NamedAppSchema>;

/**
 * Runs the NSWorkspace script once and parses each entry as `entry`, keeping
 * the entries that have a process, in NSWorkspace order: an app that has
 * exited keeps an entry with no process (PID -1). Throws when the list cannot
 * be read.
 */
async function readList<T extends { pid: number }>(
  entry: z.ZodType<T>,
  ctx: Context,
): Promise<T[]> {
  const { stdout } = await getOsascriptService().runJxa(RUNNING_APPS_JXA, ctx, {
    timeoutMs: RESOLVE_TIMEOUT_MS,
  });
  const apps = parseJsonOutput(z.array(entry), stdout);
  if (!apps) {
    throw internalError('The running-application list read from NSWorkspace was not a JSON list.');
  }
  return apps.filter((app) => app.pid > 0);
}

/**
 * Every running application NSWorkspace lists that has a process, with the
 * fields used by the list action, in NSWorkspace order. Throws when the list cannot
 * be read.
 */
export function readRunningApps(ctx: Context): Promise<RunningApp[]> {
  return readList(RunningAppSchema, ctx);
}

/**
 * The application name: the bundle file name without `.app` ("Visual Studio
 * Code"), the name `application "…"` resolves in AppleScript. Null for an app
 * with no `.app` bundle.
 */
export function applicationName(app: Pick<RunningApp, 'bundleName'>): string | null {
  const bundle = app.bundleName;
  return bundle !== null && bundle.length > 4 && bundle.slice(-4).toLowerCase() === '.app'
    ? bundle.slice(0, -4)
    : null;
}

/**
 * An app's place in the order a name's matches are returned, from its
 * NSApplicationActivationPolicy, whose values already run in that order:
 * regular apps (0, a Dock icon and windows), then accessory apps (1, windows
 * but no Dock icon), then prohibited ones (2: app extensions and helpers, which
 * may not create windows). An app whose policy could not be read comes last.
 */
const policyRank = (app: NamedApp) => app.activationPolicy ?? 3;

/** Case-insensitive comparison form; NFC so a decomposed bundle file name matches its composed spelling. */
const fold = (name: string) => name.normalize('NFC').toLowerCase();

/**
 * The names a running app answers to: its localized name ("Code"), its
 * application name ("Visual Studio Code"; the whole bundle file name for a
 * bundle that is not an `.app`), and its process name ("firefox"), which
 * System Events reports.
 */
function namesOf(app: NamedApp): string[] {
  return [app.localizedName, applicationName(app) ?? app.bundleName, app.executableName].filter(
    (name): name is string => typeof name === 'string' && name !== '',
  );
}

/**
 * The PIDs of every running application whose application name, localized
 * name, or process name equals `appName`, ignoring case: regular apps first,
 * then accessory apps, then app extensions and helpers (`policyRank`), in
 * NSWorkspace order within each, so an app comes before an extension that
 * shares its name. Empty when no running app has that name. Throws when the
 * list cannot be read.
 */
export async function resolveAppPids(appName: string, ctx: Context): Promise<number[]> {
  const wanted = fold(appName);
  return (await readList(NamedAppSchema, ctx))
    .filter((app) => namesOf(app).some((name) => fold(name) === wanted))
    .sort((a, b) => policyRank(a) - policyRank(b))
    .map((app) => app.pid);
}

const ForceQuitAppSchema = NamedAppSchema.extend({
  pid: z.int32(), // Darwin pid_t
  activationPolicy: z.literal([0, 1, 2]).nullable(),
  bundlePath: z.string().nullable(),
  bundleReadFailed: z.literal(true).optional(),
}).refine(
  ({ bundlePath, bundleName }) =>
    bundlePath === null ||
    (bundleName !== null && bundlePath.startsWith('/') && basename(bundlePath) === bundleName),
);

type ForceQuitApp = z.infer<typeof ForceQuitAppSchema>;

/** Confirm case changes and parent traversal on disk only for a candidate running bundle. */
async function matchesByPath(apps: ForceQuitApp[], path: string, signal: AbortSignal) {
  const normalized = resolve(path).normalize('NFC');
  const wanted = fold(normalized);
  const candidates = apps.filter(
    (app) => app.bundlePath && applicationName(app) && fold(app.bundlePath) === wanted,
  );
  const exact = candidates.filter((app) => app.bundlePath?.normalize('NFC') === normalized);
  // resolve() also collapses a missing child followed by ".." and a file followed by ".".
  const traversal = path.split('/').includes('..') || path.endsWith('/.');
  if (!candidates.length || (exact.length && !traversal)) return exact;
  signal.throwIfAborted();
  try {
    const canonical = (await realpath(path)).normalize('NFC');
    return candidates.filter((app) => app.bundlePath?.normalize('NFC') === canonical);
  } catch (err) {
    signal.throwIfAborted();
    if (err instanceof Error && err.name === 'AbortError') throw err;
    if (
      err instanceof Error &&
      'code' in err &&
      (err.code === 'ENOENT' || err.code === 'ENOTDIR')
    ) {
      return [];
    }
    throw internalError(
      'Could not verify the spelling of the running application path.',
      undefined,
      { cause: err },
    );
  }
}

/**
 * The bundle name from list takes precedence over aliases. A nested helper
 * sharing a parent name can outlive its parent. Require the helper's own
 * distinct bundle name or full path in that case.
 */
function matchesByName(apps: ForceQuitApp[], appName: string) {
  const wanted = fold(appName);
  const listed: ForceQuitApp[] = [];
  const accessories: ForceQuitApp[] = [];
  const other: ForceQuitApp[] = [];
  let uncertain = false;
  for (const app of apps) {
    const name = applicationName(app);
    const names = namesOf(app).map(fold);
    const stem = name === null ? null : fold(name);
    const bundle = stem !== null && (stem === wanted || `${stem}.app` === wanted);
    if (!bundle && !names.includes(wanted)) continue;
    if (app.bundleReadFailed || app.activationPolicy === null) {
      uncertain = true;
      continue;
    }
    if (name === null) continue;
    if (app.activationPolicy === 0 && bundle) {
      listed.push(app);
      continue;
    }
    if (app.activationPolicy !== 0) {
      if (!app.bundlePath) {
        uncertain = true;
        continue;
      }
      if (!bundle && app.activationPolicy === 2) continue;
      const parents = fold(dirname(app.bundlePath))
        .split('/')
        .filter((part) => part.endsWith('.app'));
      if (parents.some((parent) => parent === wanted || parent === `${wanted}.app`)) continue;
      if (
        !bundle &&
        parents.some((parent) => names.includes(parent.slice(0, -4)) || names.includes(parent))
      ) {
        continue;
      }
      // Two menu bar apps can share a localized name (Siri and Siri AI).
      if (bundle && app.activationPolicy === 1) {
        accessories.push(app);
        continue;
      }
    }
    other.push(app);
  }
  if (listed.length) {
    const exact = listed.filter(
      (app) => applicationName(app) === appName || app.bundleName === appName,
    );
    return exact.length ? exact : listed;
  }
  if (uncertain) {
    throw internalError('NSWorkspace could not identify a matching running application.');
  }
  return accessories.length ? accessories : other;
}

/** A destructive action requires a single unambiguous process from NSWorkspace. */
export async function resolveForceQuitPid(
  appName: string,
  ctx: Context,
): Promise<number | undefined> {
  const apps = await readList(ForceQuitAppSchema, ctx);
  const [first, second] = appName.startsWith('/')
    ? await matchesByPath(apps, appName, ctx.signal)
    : matchesByName(apps, appName);
  ctx.signal.throwIfAborted();
  if (second) {
    throw invalidParams('app_name matches more than one running application.', {
      reason: 'invalid_arguments',
      recovery: {
        hint: 'Pass a unique name or absolute .app path as app_name. If several processes share both, use Activity Monitor.',
      },
    });
  }
  if (
    first &&
    (first.bundleReadFailed || apps.some((app) => app !== first && app.pid === first.pid))
  ) {
    throw internalError(
      'NSWorkspace reported inconsistent application identity for the selected process.',
    );
  }
  return first?.pid;
}
