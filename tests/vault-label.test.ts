/**
 * @fileoverview Tests for the per-deployment vault label that disambiguates
 * identically-named tool sets across multiple Obsidian MCP servers.
 * @module tests/vault-label.test
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { makeVaultLabeller } from '@/mcp-server/tools/definitions/_shared/vault-label.js';
import { obsidianPatchNote } from '@/mcp-server/tools/definitions/obsidian-patch-note.tool.js';

const here = dirname(fileURLToPath(import.meta.url));
const indexSource = readFileSync(resolve(here, '../src/index.ts'), 'utf-8');

describe('makeVaultLabeller', () => {
  it('prefixes the description with the vault name', () => {
    const labelled = makeVaultLabeller('QVC (work)')(obsidianPatchNote);
    expect(labelled.description.startsWith('[Vault: QVC (work)] ')).toBe(true);
    expect(labelled.description).toContain(obsidianPatchNote.description);
  });

  it('preserves every other field of the definition', () => {
    const labelled = makeVaultLabeller('Personal')(obsidianPatchNote);
    expect(labelled.name).toBe(obsidianPatchNote.name);
    expect(labelled.input).toBe(obsidianPatchNote.input);
    expect(labelled.handler).toBe(obsidianPatchNote.handler);
    expect(labelled.annotations).toBe(obsidianPatchNote.annotations);
  });

  it('is a no-op for an unset or blank label — single-vault deployments are unchanged', () => {
    for (const label of [undefined, '', '   ']) {
      expect(makeVaultLabeller(label)(obsidianPatchNote)).toBe(obsidianPatchNote);
    }
  });

  it('produces distinct descriptions for two vaults (the whole point)', () => {
    const personal = makeVaultLabeller('Personal')(obsidianPatchNote);
    const work = makeVaultLabeller('QVC (work)')(obsidianPatchNote);
    expect(personal.description).not.toBe(work.description);
  });
});

describe('vault label wiring in src/index.ts', () => {
  /** `src/index.ts` calls `await createApp(...)` at module top level, so it
   *  cannot be imported under test — assert on the source instead. */
  it('applies the labeller to the full tool list, not a subset', () => {
    expect(indexSource).toMatch(
      /\[\s*\.\.\.readToolDefinitions,\s*searchNotesTool,\s*\.\.\.writeTools,\s*\.\.\.commandTools,?\s*\]\.map\(\s*withVaultLabel,?\s*\)/,
    );
  });

  it('names the vault in the server instructions when a label is configured', () => {
    expect(indexSource).toContain('config.vaultLabel');
    expect(indexSource).toMatch(/Every tool on this server acts on ONE vault/);
  });
});
