/** CJK text has no word breaks, so the simple text-search configuration cannot index its words. */
export function hasCjk(query: string): boolean {
  return /[⺀-鿿぀-ヿ가-힯]/u.test(query);
}
/** An ILIKE pattern that matches the query literally anywhere in a text. */
export function substringPattern(query: string): string {
  return `%${query.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')}%`;
}
