/**
 * @fileoverview Stamp a deployment's vault name onto tool descriptions so a
 * client connected to several Obsidian servers can tell identically-named
 * tool sets apart.
 * @module mcp-server/tools/definitions/_shared/vault-label
 */

/** Render the prefix a labelled description carries. */
export function vaultLabelPrefix(label: string): string {
  return `[Vault: ${label}] `;
}

/**
 * Build a mapper that prefixes each tool description with `[Vault: <label>]`.
 *
 * One server process serves one vault, but every process exposes the same tool
 * names — so a client holding a personal and a work connection sees two
 * identical `obsidian_patch_note` entries, discriminated only by whatever
 * server prefix its UI happens to render. Tool-search results and truncated
 * listings routinely drop that prefix, which makes writing work content into
 * the personal vault a realistic mistake rather than a theoretical one.
 * Putting the vault inside the description places it in the text the client
 * actually matches on and displays.
 *
 * Returns the identity function when `label` is empty, so single-vault
 * deployments are byte-for-byte unchanged.
 *
 * Generic in `T` so each definition keeps its own literal type — returning a
 * widened tool type would erase the input/output generics `createApp()` needs.
 */
export function makeVaultLabeller(
  label: string | undefined,
): <T extends { description: string }>(def: T) => T {
  const trimmed = (label ?? '').trim();
  if (trimmed.length === 0) return (def) => def;
  const prefix = vaultLabelPrefix(trimmed);
  return (def) => ({ ...def, description: `${prefix}${def.description}` });
}
