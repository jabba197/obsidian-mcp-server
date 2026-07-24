/**
 * @fileoverview obsidian_append_to_note — add content to the end of a note (or
 * of a heading/block/frontmatter section via PATCH-with-append), or to the top
 * of either with `position: "start"`. Whole-file appends are silently upserts
 * (POST creates the file when the path does not exist), so the response surface
 * flags `created` and `previousSize` for agent self-correction. Whole-file
 * prepends have no upstream endpoint and go through the service's
 * frontmatter-preserving read-modify-write.
 * @module mcp-server/tools/definitions/obsidian-append-to-note.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { getObsidianService } from '@/services/obsidian/obsidian-service.js';
import { ContentTypeSchema, SectionSchema, TargetSchema } from './_shared/schemas.js';
import { withNearestTargets } from './_shared/section-suggest.js';

export const obsidianAppendToNote = tool('obsidian_append_to_note', {
  description:
    'APPEND content to the end of a note, or PREPEND it to the top with `position: "start"`. This is the tool for adding to a note without rewriting it, and `position: "start"` is the tool for newest-first running logs, changelogs and journals — no find-and-replace of the current top entry needed. **Without `section`: acts on the whole file — appends after the last line, or (with `position: "start"`) inserts above the first line while preserving YAML frontmatter. Creates the file if it does not exist, in which case your content becomes the entire file.** With `section`: adds to the end (or start) of that heading/block/frontmatter body; nested headings need `Parent::Child` syntax — use `obsidian_get_note` with `format: "document-map"` to discover available targets. For block-reference targets, content is concatenated adjacent to the block line without inserting a separator — include a leading newline in `content` if you want one. Set `createTargetIfMissing` to bring the target section into existence rather than failing when it does not exist. Not for placing content ABOVE a heading (use `obsidian_patch_note` with `operation: "insertBefore"`), replacing existing text (`obsidian_replace_in_note`), or overwriting a whole note (`obsidian_write_note`).',
  annotations: { destructiveHint: true },
  input: z.object({
    target: TargetSchema.describe('Where the note lives.'),
    content: z.string().describe('Body to add. Markdown unless `contentType` is `json`.'),
    section: SectionSchema.optional().describe(
      'Optional sub-document target. When set, content goes into that section instead of the whole file.',
    ),
    position: z
      .enum(['end', 'start'])
      .default('end')
      .describe(
        "Where the content lands. `end` (default) appends. `start` prepends — at the top of the file (below any YAML frontmatter) when `section` is omitted, or at the top of the targeted section's body when it is set. Use `start` for newest-first logs.",
      ),
    contentType: ContentTypeSchema,
    createTargetIfMissing: z
      .boolean()
      .default(false)
      .describe(
        'When `section` is provided, create the section if it does not already exist (otherwise the call fails when the section is missing).',
      ),
  }),
  output: z.object({
    path: z.string().describe('Resolved vault-relative path of the note.'),
    position: z.enum(['end', 'start']).describe('Echoed position the content was written to.'),
    sectionTargeted: z
      .boolean()
      .describe(
        'True when the write went to a heading/block/frontmatter section (PATCH); false for whole-file writes.',
      ),
    created: z
      .boolean()
      .describe(
        'True when the whole-file write created a new file. Always false for section writes — PATCH requires the file to exist. Best-effort under concurrent writers, racy between the existence check and the write.',
      ),
    previousSizeInBytes: z
      .number()
      .describe('Byte size of the note before the write. Zero when `created` is true.'),
    currentSizeInBytes: z
      .number()
      .describe(
        'Byte size of the note after the append, read from the upstream after the operation completed. Compare against `previousSizeInBytes` and your own content length to detect unexpected upstream behavior (e.g. auto-newline injection, concurrent writers).',
      ),
  }),
  auth: ['tool:obsidian_append_to_note:write'],
  errors: [
    {
      reason: 'path_forbidden',
      code: JsonRpcErrorCode.Forbidden,
      when: 'The target path is outside OBSIDIAN_WRITE_PATHS, or OBSIDIAN_READ_ONLY=true denies all writes.',
      recovery:
        'Use a path inside the configured write scope. The error data echoes the active scope.',
    },
    {
      reason: 'note_missing',
      code: JsonRpcErrorCode.NotFound,
      when: 'Section append targets a path that does not resolve to an existing note (PATCH requires the file to exist).',
      recovery:
        'Verify the path with obsidian_list_notes, or omit `section` to fall back to whole-file append (which creates the note if missing).',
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
      recovery: 'Create the periodic note first or pass an explicit path target.',
    },
    {
      reason: 'periodic_disabled',
      code: JsonRpcErrorCode.ValidationError,
      when: "Target was `periodic` but the requested period is not enabled in Obsidian's Periodic Notes plugin settings.",
      recovery:
        "Pass an explicit path target — the requested period is disabled in the operator's Periodic Notes plugin.",
    },
    {
      reason: 'section_target_missing',
      code: JsonRpcErrorCode.ValidationError,
      when: '`section` was provided but the named heading/block/frontmatter field does not exist in the note.',
      recovery:
        'Call obsidian_get_note with format document-map to discover available targets, or pass createTargetIfMissing: true to bring it into existence.',
    },
    {
      reason: 'content_preexists',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Section append where the supplied content already appears at the target — rejected to keep retries idempotent (the default for the section path).',
      recovery:
        'Change the content to something not already present at the target, or use obsidian_patch_note with `patchOptions.applyIfContentPreexists: true` if a duplicate is intended.',
    },
    {
      reason: 'json_needs_section',
      code: JsonRpcErrorCode.ValidationError,
      when: '`contentType: "json"` was combined with `position: "start"` and no `section` — a whole-file prepend writes markdown and has no JSON interpretation.',
      recovery:
        'Drop contentType to prepend markdown, or supply a section target for the JSON payload.',
    },
  ],

  async handler(input, ctx) {
    const svc = getObsidianService();

    /**
     * Resolve once and pin the rest of the flow to a path target so the
     * presence probe and the write itself act on the same concrete file —
     * avoids re-resolving `active` / `periodic` targets across calls.
     */
    const path = await svc.resolvePath(ctx, input.target);
    const pathTarget = { type: 'path' as const, path };

    if (input.section) {
      const section = input.section;
      const previousSizeInBytes = await svc.getSize(ctx, pathTarget);
      await withNearestTargets(ctx, pathTarget, section, () =>
        svc.patchNote(ctx, pathTarget, input.content, {
          // Section writes map straight onto the upstream PATCH protocol, which
          // already understands both ends of a section's body.
          operation: input.position === 'start' ? 'prepend' : 'append',
          targetType: section.type,
          target: section.target,
          targetDelimiter: section.type === 'heading' ? '::' : undefined,
          createTargetIfMissing: input.createTargetIfMissing,
          contentType: input.contentType,
        }),
      );
      const currentSizeInBytes = await svc.getSize(ctx, pathTarget);
      return {
        path,
        position: input.position,
        sectionTargeted: true,
        created: false,
        previousSizeInBytes,
        currentSizeInBytes,
      };
    }

    if (input.position === 'start') {
      /**
       * Whole-file prepend has no upstream endpoint, so the service does a
       * read-modify-write that preserves frontmatter. `contentType: 'json'`
       * has no meaning here — JSON content types exist for frontmatter and
       * array-field patches, both of which require a `section`.
       */
      if (input.contentType === 'json') {
        throw ctx.fail(
          'json_needs_section',
          'contentType `json` is only meaningful with a `section` target (frontmatter or array field). Drop `contentType` to prepend markdown, or supply a `section`.',
          { ...ctx.recoveryFor('json_needs_section') },
        );
      }
      const { created, previousSizeInBytes } = await svc.prependToNote(
        ctx,
        pathTarget,
        input.content,
      );
      const currentSizeInBytes = await svc.getSize(ctx, pathTarget);
      return {
        path,
        position: input.position,
        sectionTargeted: false,
        created,
        previousSizeInBytes,
        currentSizeInBytes,
      };
    }

    const previousSizeInBytes = await svc.tryGetSize(ctx, pathTarget);
    await svc.appendToNote(ctx, pathTarget, input.content, input.contentType);
    const currentSizeInBytes = await svc.getSize(ctx, pathTarget);
    return {
      path,
      position: input.position,
      sectionTargeted: false,
      created: previousSizeInBytes === null,
      previousSizeInBytes: previousSizeInBytes ?? 0,
      currentSizeInBytes,
    };
  },

  format: (result) => {
    const verb = result.position === 'start' ? 'Prepended to' : 'Appended to';
    const action = result.created ? 'Created' : verb;
    const lines = [`**${action} ${result.path}**`];
    if (result.created) {
      lines.push(
        '*Note:* this file did not exist before — your content is now the entire file. If you expected to add to existing content, double-check the path.',
      );
    }
    lines.push(`*Size:* ${result.previousSizeInBytes} → ${result.currentSizeInBytes} bytes`);
    lines.push(`*Created:* ${result.created}`);
    lines.push(`*Position:* ${result.position}`);
    lines.push(`*Section targeted:* ${result.sectionTargeted}`);
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
