// Program names that more than one check reads, kept in one place so the lists cannot drift
// apart (round 4 review): the engine's .NET and listing deletes, the exemption's inspection
// calls, the secret checks and the PowerShell reader's `$_` binding.

/** Programs that list a folder: Get-ChildItem and its PowerShell aliases. */
export const LISTING_PROGRAMS: readonly string[] = ['get-childitem', 'gci', 'ls', 'dir'];

/** The aliases of Remove-Item. */
export const REMOVE_ITEM_ALIASES: readonly string[] = ['ri', 'rm', 'del', 'erase', 'rd', 'rmdir'];

/** Remove-Item and its aliases. */
export const REMOVE_ITEM_NAMES: readonly string[] = ['remove-item', ...REMOVE_ITEM_ALIASES];

/** Programs that test whether a path exists. */
export const TEST_PROGRAMS: readonly string[] = ['test', '[', '[[', 'test-path'];

/** Programs that show a path's metadata, never its content. */
export const METADATA_PROGRAMS: readonly string[] = [
  'stat',
  'get-item',
  'gi',
  'resolve-path',
  'rvpa',
];

/** The names as a regular expression alternation (`a|b|c`), special characters escaped. */
export function alternation(names: readonly string[]): string {
  return names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
}
