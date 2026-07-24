/**
 * @fileoverview obsidian_delete_note — permanently delete a note. Calls
 * `ctx.elicit` to confirm with the user when the client supports it; falls
 * back to the destructive-hint annotation otherwise.
 * @module mcp-server/tools/definitions/obsidian-delete-note.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { getObsidianService } from '@/services/obsidian/obsidian-service.js';
import { TargetSchema } from './_shared/schemas.js';

export const obsidianDeleteNote = tool('obsidian_delete_note', {
  description:
    "DELETE a note. By default this is recoverable: the note is moved to the vault's `.trash/` folder, and the response tells you where, so an undo is just moving it back. Pass `permanent: true` to unlink it instead — that has no undo of any kind, no trash copy, and no API-level recovery. Confirms with the user first when the client supports interactive confirmation; many clients do not, so do not rely on being stopped.",
  annotations: { destructiveHint: true },
  input: z.object({
    target: TargetSchema.describe('Which note to delete.'),
    permanent: z
      .boolean()
      .default(false)
      .describe(
        'When false (the default) the note is moved to `.trash/` and can be restored. When true it is unlinked outright and cannot be recovered through this API. Only pass true when the user has asked for a permanent purge.',
      ),
  }),
  output: z.object({
    path: z.string().describe('Resolved vault-relative path of the deleted note.'),
    deleted: z.boolean().describe('True when the file was removed from its original path.'),
    recoverable: z
      .boolean()
      .describe(
        'True when a copy survives in `.trash/` and the delete can be undone. False after a permanent delete.',
      ),
    trashPath: z
      .string()
      .nullable()
      .describe(
        'Vault-relative path of the trashed copy — move this back to restore the note. Null after a permanent delete.',
      ),
    previousSizeInBytes: z
      .number()
      .describe(
        'Byte size of the note immediately before deletion. The destructive blast radius — useful for confirming the agent destroyed what it expected.',
      ),
    currentSizeInBytes: z
      .number()
      .describe('Always 0 after a successful delete — the file no longer exists.'),
  }),
  auth: ['tool:obsidian_delete_note:write'],
  errors: [
    {
      reason: 'path_forbidden',
      code: JsonRpcErrorCode.Forbidden,
      when: 'The target path — or, for a recoverable delete, its `.trash/` destination — is outside OBSIDIAN_WRITE_PATHS, or OBSIDIAN_READ_ONLY=true denies all writes.',
      recovery:
        'Use a path inside the configured write scope, and ensure that scope also covers `.trash/`. The error data echoes the active scope.',
    },
    {
      reason: 'cancelled',
      code: JsonRpcErrorCode.InvalidRequest,
      when: 'User declined the deletion via interactive elicitation.',
      recovery: 'Re-run the tool when the user is ready to confirm deletion.',
    },
    {
      reason: 'note_missing',
      code: JsonRpcErrorCode.NotFound,
      when: 'The vault path does not resolve to an existing note.',
      recovery:
        'Verify the path with obsidian_list_notes or use obsidian_search_notes to locate the note.',
    },
    {
      reason: 'no_active_file',
      code: JsonRpcErrorCode.NotFound,
      when: 'Target was `active` but no file is currently open in Obsidian.',
      recovery:
        'Call obsidian_open_in_ui to focus a file, or pass an explicit path target instead.',
    },
    {
      reason: 'periodic_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'Target was `periodic` but no matching periodic note exists.',
      recovery: 'Pass an explicit path target — periodic notes must already exist.',
    },
    {
      reason: 'periodic_disabled',
      code: JsonRpcErrorCode.ValidationError,
      when: "Target was `periodic` but the requested period is not enabled in Obsidian's Periodic Notes plugin settings.",
      recovery:
        "Pass an explicit path target — the requested period is disabled in the operator's Periodic Notes plugin.",
    },
  ],

  async handler(input, ctx) {
    const svc = getObsidianService();

    const path = await svc.resolvePath(ctx, input.target);
    const pathTarget = { type: 'path' as const, path };

    /**
     * Probe size before showing the elicitation prompt so the user sees how
     * much they're about to destroy. Throws `note_missing` if the file is
     * already gone — preempts a confusing post-elicit DELETE 404.
     */
    const previousSizeInBytes = await svc.getSize(ctx, pathTarget);

    if (ctx.elicit) {
      // State which of the two deletes is about to happen — the whole point of
      // the prompt is that the user can tell a recoverable one from a final one.
      const consequence = input.permanent
        ? 'This is PERMANENT: the file is unlinked, there is no trash copy and no API-level undo.'
        : "The note will be moved to '.trash/' and can be restored by moving it back.";
      const confirmed = await ctx.elicit(
        `Delete '${path}' (${previousSizeInBytes} bytes)? ${consequence}`,
        z.object({
          confirm: z.boolean().describe('Set to true to delete the note. Any other value cancels.'),
        }),
      );
      if (confirmed.action !== 'accept' || confirmed.content?.confirm !== true) {
        throw ctx.fail('cancelled', 'Deletion cancelled by user.', {
          path,
          ...ctx.recoveryFor('cancelled'),
        });
      }
    }

    if (input.permanent) {
      await svc.deleteNote(ctx, pathTarget);
      return {
        path,
        deleted: true,
        recoverable: false,
        trashPath: null,
        previousSizeInBytes,
        currentSizeInBytes: 0,
      };
    }

    const trashPath = await svc.trashNote(ctx, pathTarget);
    return {
      path,
      deleted: true,
      recoverable: true,
      trashPath,
      previousSizeInBytes,
      currentSizeInBytes: 0,
    };
  },

  format: (result) => [
    {
      type: 'text',
      text: result.recoverable
        ? `**Deleted ${result.path}** (size: ${result.previousSizeInBytes} → ${result.currentSizeInBytes} bytes) — recoverable: moved to \`${result.trashPath}\`, restore by moving it back.`
        : `**Permanently deleted ${result.path}** (size: ${result.previousSizeInBytes} → ${result.currentSizeInBytes} bytes) — recoverable: false, trashPath: none. No undo.`,
    },
  ],
});
