/**
 * @fileoverview Handler tests for obsidian_delete_note — recoverable `.trash/`
 * delete by default, opt-in permanent unlink, and elicit confirmation.
 * @module tests/tools/obsidian-delete-note.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it, vi } from 'vitest';
import { obsidianDeleteNote } from '@/mcp-server/tools/definitions/obsidian-delete-note.tool.js';
import { setupHarness } from '../helpers.js';

const harness = setupHarness();

const cl = (n: number) => ({ headers: { 'content-length': String(n) } });

/**
 * Wire up the full recoverable-delete round trip for `path` and record what
 * the handler actually did to the vault.
 *
 * The ordering matters more than the individual calls: the copy into `.trash/`
 * must land before the original is unlinked, so a mid-flight failure can only
 * ever leave a spare copy — never nothing at all.
 */
function scriptTrashDelete(
  pool: ReturnType<typeof harness.current>['pool'],
  path: string,
  opts: { body?: string; size?: number; trashOccupied?: string[] } = {},
) {
  const { body = 'note body', size = 1234, trashOccupied = [] } = opts;
  const calls: string[] = [];

  pool.intercept({ path: `/vault/${path}`, method: 'HEAD' }).reply(200, '', cl(size));

  // Every `.trash/` candidate the collision probe may try, in order.
  const base = `.trash/${path}`;
  const stem = base.slice(0, base.lastIndexOf('.'));
  const ext = base.slice(base.lastIndexOf('.'));
  for (const candidate of [base, `${stem}-2${ext}`, `${stem}-3${ext}`]) {
    const occupied = trashOccupied.includes(candidate);
    pool.intercept({ path: `/vault/${candidate}`, method: 'HEAD' }).reply(() => {
      calls.push(`HEAD ${candidate}`);
      return occupied
        ? { statusCode: 200, data: '', responseOptions: cl(9) }
        : { statusCode: 404, data: '' };
    });
    pool.intercept({ path: `/vault/${candidate}`, method: 'PUT' }).reply(() => {
      calls.push(`PUT ${candidate}`);
      return { statusCode: 200, data: '' };
    });
  }

  pool.intercept({ path: `/vault/${path}`, method: 'GET' }).reply(() => {
    calls.push(`GET ${path}`);
    return { statusCode: 200, data: body };
  });
  pool.intercept({ path: `/vault/${path}`, method: 'DELETE' }).reply(() => {
    calls.push(`DELETE ${path}`);
    return { statusCode: 200, data: '' };
  });

  return calls;
}

describe('obsidian_delete_note', () => {
  it('moves the note to .trash/ by default and reports where it went', async () => {
    const pool = harness.current().pool;
    const calls = scriptTrashDelete(pool, 'N.md', { body: 'keep me', size: 1234 });

    const out = await obsidianDeleteNote.handler(
      obsidianDeleteNote.input.parse({ target: { type: 'path', path: 'N.md' } }),
      createMockContext(),
    );

    expect(out).toEqual({
      path: 'N.md',
      deleted: true,
      recoverable: true,
      trashPath: '.trash/N.md',
      previousSizeInBytes: 1234,
      currentSizeInBytes: 0,
    });
    // The copy must precede the unlink — see scriptTrashDelete.
    expect(calls.indexOf('PUT .trash/N.md')).toBeLessThan(calls.indexOf('DELETE N.md'));
    expect(calls).toContain('DELETE N.md');
  });

  it('preserves the folder structure of the original inside .trash/', async () => {
    const pool = harness.current().pool;
    scriptTrashDelete(pool, 'Projects/Deep/N.md');

    const out = await obsidianDeleteNote.handler(
      obsidianDeleteNote.input.parse({
        target: { type: 'path', path: 'Projects/Deep/N.md' },
      }),
      createMockContext(),
    );
    expect(out.trashPath).toBe('.trash/Projects/Deep/N.md');
  });

  it('does not overwrite an existing trashed copy — picks the next free slot', async () => {
    const pool = harness.current().pool;
    const calls = scriptTrashDelete(pool, 'N.md', { trashOccupied: ['.trash/N.md'] });

    const out = await obsidianDeleteNote.handler(
      obsidianDeleteNote.input.parse({ target: { type: 'path', path: 'N.md' } }),
      createMockContext(),
    );

    expect(out.trashPath).toBe('.trash/N-2.md');
    // Crucially, the already-occupied slot was probed and left alone.
    expect(calls).toContain('HEAD .trash/N.md');
    expect(calls).not.toContain('PUT .trash/N.md');
    expect(calls).toContain('PUT .trash/N-2.md');
  });

  it('unlinks without a trash copy when permanent: true', async () => {
    const pool = harness.current().pool;
    pool.intercept({ path: '/vault/N.md', method: 'HEAD' }).reply(200, '', cl(500));

    const seen: string[] = [];
    pool.intercept({ path: '/vault/N.md', method: 'DELETE' }).reply(() => {
      seen.push('DELETE');
      return { statusCode: 200, data: '' };
    });
    // Deliberately NOT intercepting the trash PUT: if the handler tried to
    // copy anything, the request would fail the test rather than pass silently.

    const out = await obsidianDeleteNote.handler(
      obsidianDeleteNote.input.parse({ target: { type: 'path', path: 'N.md' }, permanent: true }),
      createMockContext(),
    );

    expect(seen).toEqual(['DELETE']);
    expect(out).toEqual({
      path: 'N.md',
      deleted: true,
      recoverable: false,
      trashPath: null,
      previousSizeInBytes: 500,
      currentSizeInBytes: 0,
    });
  });

  it('tells the user which kind of delete they are confirming', async () => {
    const pool = harness.current().pool;
    scriptTrashDelete(pool, 'N.md', { size: 500 });

    const elicit = vi.fn().mockResolvedValue({ action: 'accept', content: { confirm: true } });
    await obsidianDeleteNote.handler(
      obsidianDeleteNote.input.parse({ target: { type: 'path', path: 'N.md' } }),
      createMockContext({ elicit }),
    );

    const prompt = String(elicit.mock.calls[0]?.[0]);
    expect(prompt).toContain('500 bytes');
    expect(prompt).toContain('.trash/');
    expect(prompt).not.toContain('PERMANENT');
  });

  it('warns that a permanent delete is final when confirming', async () => {
    const pool = harness.current().pool;
    pool.intercept({ path: '/vault/N.md', method: 'HEAD' }).reply(200, '', cl(500));
    pool.intercept({ path: '/vault/N.md', method: 'DELETE' }).reply(200, '');

    const elicit = vi.fn().mockResolvedValue({ action: 'accept', content: { confirm: true } });
    await obsidianDeleteNote.handler(
      obsidianDeleteNote.input.parse({ target: { type: 'path', path: 'N.md' }, permanent: true }),
      createMockContext({ elicit }),
    );

    expect(String(elicit.mock.calls[0]?.[0])).toContain('PERMANENT');
  });

  it('throws cancelled (InvalidRequest) and touches nothing when the user declines elicit', async () => {
    const pool = harness.current().pool;
    pool.intercept({ path: '/vault/N.md', method: 'HEAD' }).reply(200, '', cl(500));

    let mutations = 0;
    const elicit = vi.fn().mockResolvedValue({ action: 'reject' });
    pool.intercept({ path: '/vault/N.md', method: 'DELETE' }).reply(() => {
      mutations++;
      return { statusCode: 200, data: '' };
    });
    pool.intercept({ path: '/vault/.trash/N.md', method: 'PUT' }).reply(() => {
      mutations++;
      return { statusCode: 200, data: '' };
    });

    await expect(
      obsidianDeleteNote.handler(
        obsidianDeleteNote.input.parse({ target: { type: 'path', path: 'N.md' } }),
        createMockContext({ elicit, errors: obsidianDeleteNote.errors }),
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.InvalidRequest,
      data: { reason: 'cancelled' },
    });
    expect(mutations).toBe(0);
  });

  it('treats accept-without-confirm as a cancellation', async () => {
    const pool = harness.current().pool;
    pool.intercept({ path: '/vault/N.md', method: 'HEAD' }).reply(200, '', cl(500));

    const elicit = vi.fn().mockResolvedValue({ action: 'accept', content: { confirm: false } });
    await expect(
      obsidianDeleteNote.handler(
        obsidianDeleteNote.input.parse({ target: { type: 'path', path: 'N.md' } }),
        createMockContext({ elicit, errors: obsidianDeleteNote.errors }),
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.InvalidRequest,
      data: { reason: 'cancelled' },
    });
  });

  it('throws note_missing when the pre-delete HEAD returns 404', async () => {
    harness.current().pool.intercept({ path: '/vault/Gone.md', method: 'HEAD' }).reply(404, '');

    await expect(
      obsidianDeleteNote.handler(
        obsidianDeleteNote.input.parse({ target: { type: 'path', path: 'Gone.md' } }),
        createMockContext({ errors: obsidianDeleteNote.errors }),
      ),
    ).rejects.toMatchObject({
      data: expect.objectContaining({ reason: 'note_missing' }),
    });
  });

  it('renders both outcomes in format(), including the restore path', async () => {
    const recoverable = obsidianDeleteNote.format?.({
      path: 'N.md',
      deleted: true,
      recoverable: true,
      trashPath: '.trash/N.md',
      previousSizeInBytes: 10,
      currentSizeInBytes: 0,
    });
    expect(JSON.stringify(recoverable)).toContain('.trash/N.md');

    const permanent = obsidianDeleteNote.format?.({
      path: 'N.md',
      deleted: true,
      recoverable: false,
      trashPath: null,
      previousSizeInBytes: 10,
      currentSizeInBytes: 0,
    });
    expect(JSON.stringify(permanent)).toContain('No undo');
  });
});
