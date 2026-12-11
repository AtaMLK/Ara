export function matchesProductPage(url: URL, title: unknown, partNumbers: readonly string[]) {
  const pathname = decodeURIComponent(url.pathname);
  return partNumbers.some((part) => {
    const escaped = part.trim().split('').map((char) =>
      /[a-z0-9]/i.test(char) ? char : '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'),
    ).join('');
    if (!escaped) return false;
    const exact = new RegExp('(?:^|[^a-z0-9])' + escaped + '(?:$|[^a-z0-9])', 'i');
    return exact.test(pathname) || (typeof title === 'string' && exact.test(title))
      || [...url.searchParams].some(([key, value]) =>
        /^(idprodotto|sku|mpn|part_?number|product_?id|model)$/i.test(key)
        && value.trim().toLowerCase() === part.trim().toLowerCase(),
      );
  });
}
