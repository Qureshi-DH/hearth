/**
 * Whether one release came before another. Anything that isn't three numbers,
 * a development build or a phone that never said, is not called old.
 */
export function versionBefore(version: string | null | undefined, than: string): boolean {
  const parse = (value: string) => /^(\d+)\.(\d+)\.(\d+)/.exec(value)?.slice(1).map(Number)
  const a = version ? parse(version) : undefined
  const b = parse(than)
  if (!a || !b) return false
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i]! < b[i]!
  }
  return false
}
