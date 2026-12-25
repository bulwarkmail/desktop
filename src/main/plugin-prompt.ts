/** What the install prompt says. No Electron at runtime here, so tests can load it. */

import type { MessageBoxOptions } from 'electron';
import { oneLine } from './dialog-window-rules';

/** For a name, and for what a permission is called. */
const MAX_TEXT = 100;
/** Characters for the list of permissions, and for what an update adds: with all the rest they fit in what the dialog shows (DIALOG_LIMITS.message). */
const PERMISSIONS_ROOM = 900;
const ADDED_ROOM = 400;

export interface PromptText {
  pluginInstallTitle: (name: string) => string;
  pluginPublisher: (publisher: string) => string;
  /** A line of its own, always there: a publisher picks the name above it. */
  pluginVerified: string;
  pluginNotVerified: string;
  pluginGithub: (login: string) => string;
  pluginNoPublisher: string;
  pluginPermissions: string;
  pluginNoPermissions: string;
  pluginPrivileged: string;
  /** What `keystore` is called when the server's list has no text for it. */
  pluginKeystore: string;
  /** Below a list that is too long to show. */
  pluginMorePermissions: (count: number) => string;
  /** Above what an update adds. */
  pluginNewPermissions: string;
  install: string;
  cancel: string;
}

/** What the admin route answers for an extension (app/api/admin/marketplace/[slug]). */
export interface PluginDetail {
  extension?: {
    name?: unknown;
    author?: { displayName?: unknown; githubLogin?: unknown; verified?: unknown } | null;
    permissionDetails?: { id?: unknown; title?: unknown; highRisk?: unknown }[];
  };
  preview?: { version?: unknown; yanked?: unknown } | null;
  bundle?: {
    manifest?: { tier?: unknown; name?: unknown; permissions?: unknown; optionalPermissions?: unknown } | null;
    /** What this version asks for that the installed one doesn't. Absent on older webmails. */
    addedPermissions?: unknown;
  } | null;
}

export interface PluginFacts {
  name: string;
  publisher: string | null;
  githubLogin: string | null;
  verified: boolean;
  /** Text where the server has one, the permission's own name otherwise. */
  permissions: string[];
  /** The same ids the server was asked about, for its check that an update's additions were shown. */
  permissionIds: string[];
  /** The part of `permissions` an update adds. */
  added: string[];
  privileged: boolean;
  version: string | null;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

export function pluginFacts(detail: PluginDetail, slug: string): PluginFacts {
  const author = detail.extension?.author;
  // One line each: a break in one could pass for a line of the prompt.
  const nameOf = (value: unknown) => oneLine(value, MAX_TEXT) || null;
  const version = typeof detail.preview?.version === 'string' && detail.preview.version ? detail.preview.version : null;
  const privileged = detail.bundle?.manifest?.tier === 'privileged';
  const details = detail.extension?.permissionDetails ?? [];
  const titles = new Map<string, string>();
  const untitled: string[] = [];
  for (const entry of details) {
    if (typeof entry?.title !== 'string') continue;
    if (typeof entry.id === 'string') titles.set(entry.id, entry.title);
    else untitled.push(entry.title);
  }
  // The directory's list leaves out optional permissions on older servers, and an install
  // prompt has to show what it can get. `keystore` only reaches the privileged tier.
  const declared = [...new Set([...stringList(detail.bundle?.manifest?.permissions), ...stringList(detail.bundle?.manifest?.optionalPermissions)])]
    .filter((id) => id !== 'keystore' || privileged);
  const ids = [...new Set([...titles.keys(), ...declared])].filter((id) => id !== 'keystore' || privileged);
  const shown = (value: string) => nameOf(value) ?? '?';
  const titleOf = (id: string) => shown(titles.get(id) ?? id);
  return {
    name: nameOf(detail.extension?.name) ?? nameOf(detail.bundle?.manifest?.name) ?? slug,
    publisher: nameOf(author?.displayName) ?? nameOf(author?.githubLogin),
    githubLogin: nameOf(author?.githubLogin),
    verified: author?.verified === true,
    permissions: [...untitled.map(shown), ...ids.map(titleOf)],
    permissionIds: ids,
    added: stringList(detail.bundle?.addedPermissions).filter((id) => ids.includes(id)).map(titleOf),
    privileged,
    version: detail.preview?.yanked ? null : version,
  };
}

export function pluginPrompt(facts: PluginFacts, text: PromptText): MessageBoxOptions {
  const named = (permission: string) => (permission === 'keystore' ? text.pluginKeystore : permission);
  const bullet = (permission: string) => `• ${named(permission)}`;
  const bullets = (permissions: readonly string[], room: number) => {
    const lines: string[] = [];
    for (const line of permissions.map(bullet)) {
      room -= line.length + 1;
      if (room < 0) break;
      lines.push(line);
    }
    const more = permissions.length - lines.length;
    return more > 0 ? [...lines, text.pluginMorePermissions(more)] : lines;
  };
  const publisher = facts.publisher
    ? [
        text.pluginPublisher(facts.publisher),
        facts.verified ? text.pluginVerified : text.pluginNotVerified,
        ...(!facts.verified && facts.githubLogin ? [text.pluginGithub(facts.githubLogin)] : []),
      ]
    : [text.pluginNoPublisher];
  const lines = [
    ...(facts.privileged ? [text.pluginPrivileged, ''] : []),
    ...publisher,
    '',
    ...(facts.permissions.length > 0 ? [text.pluginPermissions, ...bullets(facts.permissions, PERMISSIONS_ROOM)] : [text.pluginNoPermissions]),
    ...(facts.added.length > 0 ? ['', text.pluginNewPermissions, ...bullets(facts.added, ADDED_ROOM)] : []),
  ];
  return {
    type: facts.privileged ? 'warning' : 'question',
    title: 'Bulwark',
    message: text.pluginInstallTitle(facts.name),
    detail: lines.join('\n'),
    buttons: [text.install, text.cancel],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  };
}
