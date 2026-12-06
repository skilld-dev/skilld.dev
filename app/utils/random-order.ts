/** Change presentation order while leaving the source data intact. */
export function shuffled<T>(items: readonly T[], random: () => number): T[] {
  const result = [...items]
  for (let index = result.length - 1; index > 0; index--) {
    const target = Math.floor(random() * (index + 1))
    ;[result[index], result[target]] = [result[target]!, result[index]!]
  }
  return result
}

/**
 * Keep the first item in slot 0 and shuffle the rest so hydrating a
 * server-rendered hero does not replace its opening image.
 */
export function shuffledAfterFirst<T>(items: readonly T[], random: () => number): T[] {
  if (items.length <= 1)
    return [...items]
  return [items[0]!, ...shuffled(items.slice(1), random)]
}
