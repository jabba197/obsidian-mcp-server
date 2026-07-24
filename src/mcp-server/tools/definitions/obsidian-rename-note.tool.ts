/**
 * @fileoverview obsidian_rename_note — rename or move a note/folder and rewrite
 * every inbound link and embed via Obsidian's own fileManager.renameFile (routed
 * through the companion "Local REST API — Rename Bridge" plugin). The plain REST
 * API cannot do this; a PUT-new + DELETE-old would orphan all backlinks.
 * @module mcp-server/tools/definitions/obsidian-rename-note.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { getObsidianService } from '@/services/obsidian/obsidian-service.js';
import { TargetSchema } from './_shared/schemas.js';

export const obsidianRenameNote = tool('obsidian_rename_note', {
  description:
    "Rename or move a note (or folder) and automatically rewrite every reference to it — wikilinks, aliased links, heading/block anchors, ![[Note#Heading]] embeds, and frontmatter links — using Obsidian's own rename engine. Use this instead of write+delete whenever a note that other notes link to is being renamed or relocated, so no backlink is left dangling. The destination must not already exist; missing parent folders are created.",
  annotations: { idempotentHint: false },
  input: z.object({
    source: TargetSchema.describe('Which note to rename or move (path, active, or periodic).'),
    destination: z
      .string()
      .min(1)
      .describe(
        'New vault-relative path, including the .md extension for notes (e.g. "Main Notes/QI-09 - Modern Data Stack (MDS).md"). Missing parent folders are created. Must not already exist.',
      ),
  }),
  output: z.object({
    source: z.string().describe('Resolved vault-relative path that was renamed/moved.'),
    destination: z.string().describe('New vault-relative path.'),
    kind: z.string().describe('"file" or "folder".'),
    renamed: z.boolean().describe('True on success.'),
  }),
  auth: ['tool:obsidian_rename_note:write'],
  errors: [
    {
      reason: 'path_forbidden',
      code: JsonRpcErrorCode.Forbidden,
      when: 'The source or destination path is outside OBSIDIAN_WRITE_PATHS, or OBSIDIAN_READ_ONLY=true denies all writes.',
      recovery:
        'Use paths inside the configured write scope. The error data echoes the active scope.',
    },
    {
      reason: 'note_missing',
      code: JsonRpcErrorCode.NotFound,
      when: 'The source path does not resolve to an existing note or folder.',
      recovery: 'Verify the path with obsidian_list_notes or obsidian_search_notes.',
    },
    {
      reason: 'destination_exists',
      code: JsonRpcErrorCode.InvalidRequest,
      when: 'A file or folder already exists at the destination path.',
      recovery:
        'Choose a destination path that does not yet exist, or delete the existing target first.',
    },
    {
      reason: 'no_active_file',
      code: JsonRpcErrorCode.NotFound,
      when: 'Source was `active` but no file is currently open in Obsidian.',
      recovery:
        'Call obsidian_open_in_ui to focus a file, or pass an explicit path target instead.',
    },
    {
      reason: 'rename_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The /rename/ route is not present — the "Local REST API — Rename Bridge" companion plugin is not installed or not enabled in the vault.',
      recovery:
        'Install and enable the "Local REST API — Rename Bridge" community plugin in the Obsidian vault, then retry.',
    },
  ],

  async handler(input, ctx) {
    const svc = getObsidianService();
    const source = await svc.resolvePath(ctx, input.source);
    const result = await svc.renameNote(ctx, source, input.destination);
    return {
      source: result.source,
      destination: result.destination,
      kind: result.kind,
      renamed: true,
    };
  },

  format: (result) => [
    {
      type: 'text',
      text: `**Renamed ${result.kind}** \`${result.source}\` → \`${result.destination}\` — all backlinks rewritten.`,
    },
  ],
});
