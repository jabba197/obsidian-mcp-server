/**
 * @fileoverview Enrich a `section_target_missing` failure with the closest
 * targets that DO resolve in the note, so a near-miss costs the caller a
 * correction rather than a blind retry.
 * @module mcp-server/tools/definitions/_shared/section-suggest
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { McpError, validationError } from '@cyanheads/mcp-ts-core/errors';
import { getObsidianService } from '@/services/obsidian/obsidian-service.js';
import type { NoteTarget, SectionTarget } from '@/services/obsidian/types.js';

/** How many alternatives to offer. Enough to be useful, few enough to read. */
const MAX_SUGGESTIONS = 3;

/**
 * Normalized similarity in [0, 1] between two target strings.
 *
 * Levenshtein over case-folded strings, scaled by the longer length. Cheap
 * enough to run against every heading in a note (document maps are tens of
 * entries, not thousands) and forgiving of the mistakes that actually happen
 * here: wrong case, a missing `Parent::` prefix, a dropped word, a typo.
 */
function similarity(a: string, b: string): number {
  const s = a.toLowerCase();
  const t = b.toLowerCase();
  if (s === t) return 1;
  if (s.length === 0 || t.length === 0) return 0;

  // Single-row Levenshtein — O(s·t) time, O(t) space.
  let previous = Array.from({ length: t.length + 1 }, (_, i) => i);
  for (let i = 1; i <= s.length; i++) {
    const current = [i];
    for (let j = 1; j <= t.length; j++) {
      const substitution = (previous[j - 1] ?? 0) + (s[i - 1] === t[j - 1] ? 0 : 1);
      const deletion = (previous[j] ?? 0) + 1;
      const insertion = (current[j - 1] ?? 0) + 1;
      current[j] = Math.min(substitution, deletion, insertion);
    }
    previous = current;
  }
  const distance = previous[t.length] ?? Math.max(s.length, t.length);
  return 1 - distance / Math.max(s.length, t.length);
}

/**
 * Rank a note's resolvable targets against the one the caller asked for.
 *
 * A containment match (the requested text appears inside a `Parent::Child`
 * path, or vice versa) is treated as a strong signal, because "used the child
 * heading without its parent prefix" is the single most common miss.
 */
function rankCandidates(requested: string, candidates: string[]): string[] {
  const needle = requested.toLowerCase();
  return candidates
    .map((candidate) => {
      const hay = candidate.toLowerCase();
      const contains = hay.includes(needle) || needle.includes(hay);
      return { candidate, score: Math.max(similarity(requested, candidate), contains ? 0.8 : 0) };
    })
    .filter((entry) => entry.score >= 0.4)
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_SUGGESTIONS)
    .map((entry) => entry.candidate);
}

/**
 * Run a section-targeting write and, if the target turns out not to exist,
 * re-throw the failure with the nearest resolvable targets attached.
 *
 * The upstream error is accurate but leaves the caller to go and fetch the
 * document map before it can retry, which is a guaranteed extra round trip for
 * a mistake the server can already see the answer to. Fetching the map only on
 * the failure path keeps the happy path at its original cost.
 *
 * Wrapping a call in try/catch is a deliberate exception to this codebase's
 * "handlers throw, the framework catches" rule: nothing is being swallowed —
 * the original code, message and reason are preserved, and only `data` gains
 * the suggestions.
 */
export async function withNearestTargets<T>(
  ctx: Context,
  target: NoteTarget,
  section: SectionTarget,
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch (err) {
    if (!(err instanceof McpError) || err.data?.['reason'] !== 'section_target_missing') throw err;

    let nearest: string[] = [];
    try {
      const map = await getObsidianService().getDocumentMap(ctx, target);
      const candidates =
        section.type === 'heading'
          ? map.headings
          : section.type === 'block'
            ? map.blocks
            : map.frontmatterFields;
      nearest = rankCandidates(section.target, candidates);
    } catch {
      // The map lookup is a courtesy. If it fails (note deleted mid-flight,
      // upstream hiccup) the caller still gets the original, correct error.
      throw err;
    }

    if (nearest.length === 0) throw err;
    // No `Parent::Child` reminder here — the upstream message the hint is
    // appended to already carries one, and repeating it reads as a stutter.
    const hint = `Closest ${section.type} targets that DO exist: ${nearest.map((n) => `\`${n}\``).join(', ')}.`;
    throw validationError(`${err.message} ${hint}`, {
      ...err.data,
      nearestTargets: nearest,
      recovery: { hint },
    });
  }
}
