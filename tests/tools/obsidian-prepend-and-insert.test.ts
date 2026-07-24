/**
 * @fileoverview Handler tests for the newest-first write paths — whole-file
 * prepend on `obsidian_append_to_note` (`position: "start"`) and
 * `obsidian_patch_note`'s `insertBefore`. Both are client-side
 * read-modify-write, so the assertions centre on the exact bytes PUT back:
 * frontmatter preserved, separators inserted, nothing clobbered.
 * @module tests/tools/obsidian-prepend-and-insert.test
 */

import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it } from 'vitest';
import { obsidianAppendToNote } from '@/mcp-server/tools/definitions/obsidian-append-to-note.tool.js';
import { obsidianPatchNote } from '@/mcp-server/tools/definitions/obsidian-patch-note.tool.js';
import { setupHarness } from '../helpers.js';

const harness = setupHarness();

const cl = (n: number) => ({ headers: { 'content-length': String(n) } });

/**
 * Script the read-modify-write round trip: HEAD (existence probe), GET (body),
 * PUT (capture), HEAD (post-write size). Returns a getter for the PUT body.
 */
function scriptReadModifyWrite(path: string, existing: string | null, finalSize = 999) {
  const pool = harness.current().pool;
  const captured = { body: '' };
  if (existing === null) {
    pool.intercept({ path, method: 'HEAD' }).reply(404, '');
  } else {
    pool
      .intercept({ path, method: 'HEAD' })
      .reply(200, '', cl(Buffer.byteLength(existing, 'utf8')));
    pool.intercept({ path, method: 'GET' }).reply(200, existing);
  }
  pool.intercept({ path, method: 'PUT' }).reply((opts) => {
    captured.body = String(opts.body ?? '');
    return { statusCode: 200, data: '' };
  });
  pool.intercept({ path, method: 'HEAD' }).reply(200, '', cl(finalSize));
  return captured;
}

describe('obsidian_append_to_note (position: start)', () => {
  it('inserts below YAML frontmatter, not above it', async () => {
    const existing = '---\ntitle: Work Log\n---\n# 2026-07-21\n\nOlder entry.\n';
    const captured = scriptReadModifyWrite('/vault/Log.md', existing);

    const out = await obsidianAppendToNote.handler(
      obsidianAppendToNote.input.parse({
        target: { type: 'path', path: 'Log.md' },
        content: '# 2026-07-24\n\nNewest entry.',
        position: 'start',
      }),
      createMockContext(),
    );

    expect(captured.body).toBe(
      '---\ntitle: Work Log\n---\n# 2026-07-24\n\nNewest entry.\n\n# 2026-07-21\n\nOlder entry.\n',
    );
    expect(out.position).toBe('start');
    expect(out.created).toBe(false);
    expect(out.sectionTargeted).toBe(false);
    expect(out.previousSizeInBytes).toBe(Buffer.byteLength(existing, 'utf8'));
  });

  it('inserts at line 0 when the note has no frontmatter', async () => {
    const captured = scriptReadModifyWrite('/vault/Plain.md', '# Old\n');

    await obsidianAppendToNote.handler(
      obsidianAppendToNote.input.parse({
        target: { type: 'path', path: 'Plain.md' },
        content: '# New',
        position: 'start',
      }),
      createMockContext(),
    );

    expect(captured.body).toBe('# New\n\n# Old\n');
  });

  it('does not add a second blank line when the body already starts blank', async () => {
    const captured = scriptReadModifyWrite('/vault/Gap.md', '\n# Old\n');

    await obsidianAppendToNote.handler(
      obsidianAppendToNote.input.parse({
        target: { type: 'path', path: 'Gap.md' },
        content: '# New',
        position: 'start',
      }),
      createMockContext(),
    );

    expect(captured.body).toBe('# New\n\n# Old\n');
  });

  it('creates the note when it does not exist, with content as the whole file', async () => {
    const captured = scriptReadModifyWrite('/vault/Fresh.md', null, 5);

    const out = await obsidianAppendToNote.handler(
      obsidianAppendToNote.input.parse({
        target: { type: 'path', path: 'Fresh.md' },
        content: 'first',
        position: 'start',
      }),
      createMockContext(),
    );

    expect(captured.body).toBe('first');
    expect(out.created).toBe(true);
    expect(out.previousSizeInBytes).toBe(0);
  });

  it('maps to a PATCH prepend when a section is targeted', async () => {
    const pool = harness.current().pool;
    pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(100));
    let seenHeaders: Record<string, string> = {};
    pool.intercept({ path: '/vault/Note.md', method: 'PATCH' }).reply((opts) => {
      seenHeaders = (opts.headers as Record<string, string>) ?? {};
      return { statusCode: 200, data: '' };
    });
    pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(120));

    const out = await obsidianAppendToNote.handler(
      obsidianAppendToNote.input.parse({
        target: { type: 'path', path: 'Note.md' },
        section: { type: 'heading', target: 'Log' },
        content: '- newest',
        position: 'start',
      }),
      createMockContext(),
    );

    expect(seenHeaders.operation ?? seenHeaders.Operation).toBe('prepend');
    expect(out.sectionTargeted).toBe(true);
    expect(out.position).toBe('start');
  });

  it('rejects contentType json on a whole-file prepend', async () => {
    await expect(
      obsidianAppendToNote.handler(
        obsidianAppendToNote.input.parse({
          target: { type: 'path', path: 'Note.md' },
          content: '{"a":1}',
          contentType: 'json',
          position: 'start',
        }),
        createMockContext({ errors: obsidianAppendToNote.errors }),
      ),
    ).rejects.toMatchObject({
      data: expect.objectContaining({ reason: 'json_needs_section' }),
    });
  });
});

describe('obsidian_patch_note (operation: insertBefore)', () => {
  it('places content above the heading line, not inside the section', async () => {
    const existing = '---\ntype: log\n---\n# 2026-07-21\n\nOlder entry.\n';
    const captured = scriptReadModifyWrite('/vault/Log.md', existing);

    const out = await obsidianPatchNote.handler(
      obsidianPatchNote.input.parse({
        target: { type: 'path', path: 'Log.md' },
        section: { type: 'heading', target: '2026-07-21' },
        operation: 'insertBefore',
        content: '# 2026-07-24\n\nNewest entry.',
      }),
      createMockContext(),
    );

    expect(captured.body).toBe(
      '---\ntype: log\n---\n# 2026-07-24\n\nNewest entry.\n\n# 2026-07-21\n\nOlder entry.\n',
    );
    expect(out.operation).toBe('insertBefore');
    expect(out.previousSizeInBytes).toBe(Buffer.byteLength(existing, 'utf8'));
  });

  it('resolves a nested Parent::Child heading and inserts above the child', async () => {
    const existing = '# Parent\n\nintro\n\n## Child\n\nchild body\n';
    const captured = scriptReadModifyWrite('/vault/Nested.md', existing);

    await obsidianPatchNote.handler(
      obsidianPatchNote.input.parse({
        target: { type: 'path', path: 'Nested.md' },
        section: { type: 'heading', target: 'Parent::Child' },
        operation: 'insertBefore',
        content: '## Newer',
      }),
      createMockContext(),
    );

    expect(captured.body).toBe('# Parent\n\nintro\n\n## Newer\n\n## Child\n\nchild body\n');
  });

  it('reports section_target_missing with the closest existing headings', async () => {
    const pool = harness.current().pool;
    const existing = '# Decision log\n\nbody\n';
    pool
      .intercept({ path: '/vault/Note.md', method: 'HEAD' })
      .reply(200, '', cl(Buffer.byteLength(existing, 'utf8')));
    pool.intercept({ path: '/vault/Note.md', method: 'GET' }).reply(200, existing);
    // The near-miss suggester re-reads the note as a document map.
    pool.intercept({ path: '/vault/Note.md', method: 'GET' }).reply(200, {
      blocks: [],
      frontmatterFields: [],
      headings: ['Decision log', 'Attendees'],
    });

    await expect(
      obsidianPatchNote.handler(
        obsidianPatchNote.input.parse({
          target: { type: 'path', path: 'Note.md' },
          section: { type: 'heading', target: 'Decision Log' },
          operation: 'insertBefore',
          content: 'x',
        }),
        createMockContext({ errors: obsidianPatchNote.errors }),
      ),
    ).rejects.toMatchObject({
      data: expect.objectContaining({
        nearestTargets: ['Decision log'],
        reason: 'section_target_missing',
      }),
    });
  });

  it('rejects insertBefore against a frontmatter field', async () => {
    await expect(
      obsidianPatchNote.handler(
        obsidianPatchNote.input.parse({
          target: { type: 'path', path: 'Note.md' },
          section: { type: 'frontmatter', target: 'tags' },
          operation: 'insertBefore',
          content: 'x',
        }),
        createMockContext({ errors: obsidianPatchNote.errors }),
      ),
    ).rejects.toMatchObject({
      data: expect.objectContaining({ reason: 'insert_before_frontmatter' }),
    });
  });
});

describe('near-miss suggestions on a failed PATCH', () => {
  it('appends the closest resolvable headings to an upstream target miss', async () => {
    const pool = harness.current().pool;
    pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(100));
    pool
      .intercept({ path: '/vault/Note.md', method: 'PATCH' })
      .reply(400, { message: 'Your patch could not be applied to the target content' });
    pool.intercept({ path: '/vault/Note.md', method: 'GET' }).reply(200, {
      blocks: [],
      frontmatterFields: [],
      headings: ['Meeting notes', 'Meeting notes::Decision log', 'Actions'],
    });

    await expect(
      obsidianPatchNote.handler(
        obsidianPatchNote.input.parse({
          target: { type: 'path', path: 'Note.md' },
          section: { type: 'heading', target: 'Decision log' },
          operation: 'append',
          content: '- a decision',
        }),
        createMockContext({ errors: obsidianPatchNote.errors }),
      ),
    ).rejects.toMatchObject({
      data: expect.objectContaining({
        nearestTargets: ['Meeting notes::Decision log'],
        reason: 'section_target_missing',
      }),
    });
  });

  it('leaves the original error untouched when nothing is close enough', async () => {
    const pool = harness.current().pool;
    pool.intercept({ path: '/vault/Note.md', method: 'HEAD' }).reply(200, '', cl(100));
    pool
      .intercept({ path: '/vault/Note.md', method: 'PATCH' })
      .reply(400, { message: 'Your patch could not be applied to the target content' });
    pool
      .intercept({ path: '/vault/Note.md', method: 'GET' })
      .reply(200, { blocks: [], frontmatterFields: [], headings: ['Completely unrelated'] });

    await expect(
      obsidianPatchNote.handler(
        obsidianPatchNote.input.parse({
          target: { type: 'path', path: 'Note.md' },
          section: { type: 'heading', target: 'Decision log' },
          operation: 'append',
          content: '- a decision',
        }),
        createMockContext({ errors: obsidianPatchNote.errors }),
      ),
    ).rejects.toMatchObject({
      data: expect.not.objectContaining({ nearestTargets: expect.anything() }),
    });
  });
});
