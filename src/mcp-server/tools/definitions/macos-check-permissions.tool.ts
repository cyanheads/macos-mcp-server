/**
 * @fileoverview Prompt-free permission checks for macOS controls and Focus reads.
 * @module mcp-server/tools/definitions/macos-check-permissions
 */

import { execFile as execFileCallback } from 'node:child_process';
import { basename } from 'node:path';
import { promisify } from 'node:util';
import { tool, z } from '@cyanheads/mcp-ts-core';
import { SYSTEM_BINARIES } from '@/services/binaries/binary-paths.js';
import {
  checkAccessibility,
  checkAutomation,
  checkFullDiskAccess,
  checkScreenRecording,
  type PermissionCheck,
} from '@/services/permissions/permission-probes.js';
import { markdownLiteral } from '@/utils/markdown-literal.js';

const execFile = promisify(execFileCallback);

/** Why `notifications` is always null. */
const NOTIFICATIONS_UNKNOWN =
  'macOS offers no prompt-free check for notification permission; System Settings > Notifications shows which apps may post';

/** The parent process's name, or `unknown` when ps cannot tell; the caller's cancellation is rethrown. */
async function getCallingProcess(signal: AbortSignal): Promise<string> {
  try {
    const result = await execFile(SYSTEM_BINARIES.ps, ['-o', 'comm=', '-p', String(process.ppid)], {
      timeout: 3_000,
      signal,
    });
    return basename(result.stdout.trim()) || 'unknown';
  } catch (err: unknown) {
    if (signal.aborted) throw err;
    return 'unknown';
  }
}

/** A check's field value: true granted, false not granted, null unknown. */
const fieldValue = (check: PermissionCheck): boolean | null =>
  check.status === 'unknown' ? null : check.status === 'granted';

/** The check's reason under `key` when it is unknown, nothing otherwise. */
const reasonEntry = <K extends string>(key: K, check: PermissionCheck) =>
  check.status === 'unknown' ? ({ [key]: check.reason } as Record<K, string>) : {};

export const macosCheckPermissions = tool('macos_check_permissions', {
  title: 'Check macOS Permissions',
  description:
    "Check the server host's permissions without prompting. Accessibility covers all macos_manage_windows actions including list, macos_manage_apps hide and show, the window_title read in frontmost, and the ⌃⌘Q keystroke macos_control_system lock tries before its screen saver fallback. Screen Recording covers screenshots. Full Disk Access checks the Focus directory used by macos_manage_focus get and list. Automation > System Events covers macos_control_appearance, every macos_manage_windows action, macos_manage_apps frontmost, hide and show, and the lock keystroke. Automation > Finder covers macos_manage_finder frontmost_path, get_selection and trash. Automation > Music covers macos_control_music. No check sends an Apple event, launches an app or captures the screen. A null field has a reason in unknown_reasons. Automation is unknown before consent has been requested or while the target is stopped. System Events starts when scripted and quits when idle, so check it just after a call that scripts it. Notifications is always null because macOS offers no prompt-free check.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  input: z.object({}),
  output: z.object({
    accessibility: z
      .boolean()
      .nullable()
      .describe(
        'True when Accessibility is granted, false when it is not (denied or never asked), null when the check could not run (see unknown_reasons.accessibility).',
      ),
    screen_recording: z
      .boolean()
      .nullable()
      .describe(
        'True when Screen Recording is granted, false when it is not (denied or never asked), null when the check could not run (see unknown_reasons.screen_recording).',
      ),
    full_disk_access: z
      .boolean()
      .nullable()
      .describe(
        'True when the server can open the Focus database directory for reading, false when macOS refuses the open (EPERM), null for other failures. A readable directory does not guarantee readable or valid Focus files.',
      ),
    automation_system_events: z
      .boolean()
      .nullable()
      .describe(
        'True when Automation > System Events is granted, false when it was denied, null when macOS has not asked yet, System Events is not running (it starts when a call scripts it and quits once idle), or the check could not run (see unknown_reasons.automation_system_events).',
      ),
    automation_finder: z
      .boolean()
      .nullable()
      .describe(
        'True when Automation > Finder is granted, false when it was denied, null when macOS has not asked yet, Finder is not running, or the check could not run (see unknown_reasons.automation_finder).',
      ),
    automation_music: z
      .boolean()
      .nullable()
      .describe(
        'True when Automation > Music is granted, false when it was denied, null when macOS has not asked yet, Music is not running, or the check could not run (see unknown_reasons.automation_music).',
      ),
    notifications: z
      .boolean()
      .nullable()
      .describe(
        'Always null: macOS offers no prompt-free check for notification permission (see unknown_reasons.notifications).',
      ),
    unknown_reasons: z
      .object({
        accessibility: z.string().optional().describe('Why accessibility is null.'),
        screen_recording: z.string().optional().describe('Why screen_recording is null.'),
        full_disk_access: z.string().optional().describe('Why full_disk_access is null.'),
        automation_system_events: z
          .string()
          .optional()
          .describe('Why automation_system_events is null.'),
        automation_finder: z.string().optional().describe('Why automation_finder is null.'),
        automation_music: z.string().optional().describe('Why automation_music is null.'),
        notifications: z.string().optional().describe('Why notifications is null.'),
      })
      .describe(
        'Why each null permission field is unknown, keyed by field name. A key is present exactly when its field is null.',
      ),
    calling_process: z
      .string()
      .describe(
        'Name of the process that launched this server (e.g. "ghostty", "node"), or "unknown" if unavailable.',
      ),
  }),

  async handler(_input, ctx) {
    ctx.log.info('macos_check_permissions');
    const [
      accessibility,
      screen_recording,
      full_disk_access,
      automation_system_events,
      automation_finder,
      automation_music,
      calling_process,
    ] = await Promise.all([
      checkAccessibility(ctx),
      checkScreenRecording(ctx),
      checkFullDiskAccess(ctx),
      checkAutomation('System Events', ctx),
      checkAutomation('Finder', ctx),
      checkAutomation('Music', ctx),
      getCallingProcess(ctx.signal),
    ]);

    return {
      accessibility: fieldValue(accessibility),
      screen_recording: fieldValue(screen_recording),
      full_disk_access: fieldValue(full_disk_access),
      automation_system_events: fieldValue(automation_system_events),
      automation_finder: fieldValue(automation_finder),
      automation_music: fieldValue(automation_music),
      notifications: null,
      unknown_reasons: {
        ...reasonEntry('accessibility', accessibility),
        ...reasonEntry('screen_recording', screen_recording),
        ...reasonEntry('full_disk_access', full_disk_access),
        ...reasonEntry('automation_system_events', automation_system_events),
        ...reasonEntry('automation_finder', automation_finder),
        ...reasonEntry('automation_music', automation_music),
        notifications: NOTIFICATIONS_UNKNOWN,
      },
      calling_process,
    };
  },

  format: (result) => {
    const reasons = result.unknown_reasons;
    // A reason can carry osascript's error text, and the process name is whatever ps reports.
    const show = (value: boolean | null, reason: string | undefined) => {
      const state = value === null ? 'Unknown' : value ? '✓ Granted' : '✗ Not granted';
      return reason === undefined ? state : `${state} — ${markdownLiteral(reason)}`;
    };
    const lines = [
      '## macOS Permission Status',
      `**Calling Process:** ${markdownLiteral(result.calling_process)}`,
      '',
      `**Accessibility:** ${show(result.accessibility, reasons.accessibility)}`,
      `**Screen Recording:** ${show(result.screen_recording, reasons.screen_recording)}`,
      `**Full Disk Access:** ${show(result.full_disk_access, reasons.full_disk_access)}`,
      `**Automation > System Events:** ${show(result.automation_system_events, reasons.automation_system_events)}`,
      `**Automation > Finder:** ${show(result.automation_finder, reasons.automation_finder)}`,
      `**Automation > Music:** ${show(result.automation_music, reasons.automation_music)}`,
      `**Notifications:** ${show(result.notifications, reasons.notifications)}`,
      '',
      '> To grant missing permissions: System Settings > Privacy & Security > [permission type]',
    ];
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
