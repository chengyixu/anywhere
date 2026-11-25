/** CJK text has no word breaks, so the simple text-search configuration cannot index its words. */
export function hasCjk(query: string): boolean {
  return /[⺀-鿿぀-ヿ가-힯]/u.test(query);
}
/**
 * Whether pg_trgm can extract a GIN trigram key from an ILIKE '%query%' pattern:
 * a 3+ word-char run, a 2-word-char run bounded by a non-word char, or a 1-word-char run bounded on both sides.
 */
export function hasTrigramKey(query: string): boolean {
  return /[\p{L}\p{N}]{3}|[^\p{L}\p{N}][\p{L}\p{N}]{2}|[\p{L}\p{N}]{2}[^\p{L}\p{N}]|[^\p{L}\p{N}][\p{L}\p{N}][^\p{L}\p{N}]/u.test(query);
}
/** An ILIKE pattern that matches the query literally anywhere in a text. */
export function substringPattern(query: string): string {
  return `%${query.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')}%`;
}
