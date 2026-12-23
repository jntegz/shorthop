/**
 * What the command bar lists for the text as it is typed. Links are searched
 * once typing pauses, so until then those found for earlier text stay only if
 * they match what is typed now: Enter opens the first item.
 */
export function commandItems<T extends { label: string; hint?: string }>(typed: string, pages: readonly T[], found: readonly T[], foundFor: string): T[] {
  const needle = typed.trim().toLowerCase();
  if (!needle) return [...pages];
  const links = foundFor.toLowerCase() === needle ? found : found.filter((i) => `${i.label}\n${i.hint ?? ""}`.toLowerCase().includes(needle));
  return [...links, ...pages.filter((i) => i.label.toLowerCase().includes(needle))];
}
