// Search over target addresses for the copy address picker. VS Code's own
// QuickPick filter takes the query as one string, so `deploy dev5` finds
// nothing in `//pkg:deploy_us_dev5`, and it does not know that an address's
// package, usually shared by the whole list, matters less than its name.

export interface AddrItem {
  addr: string;
  // The call that declared it, when the server names one.
  call?: string;
}

// `//a/b:name@k=v` → `name`. The package may hold an `@` (`//@heph/bin:dlv`).
export function targetName(addr: string): string {
  return addr.slice(addr.indexOf(":") + 1).replace(/@.*$/, "");
}

// By convention a target whose name starts with `_` is internal to its
// package.
export function isInternal(addr: string): boolean {
  return targetName(addr).startsWith("_");
}

// Where a word starts: the first character, one after a separator, a capital
// after a lowercase letter or digit, a digit after a letter.
function wordStart(s: string, i: number): boolean {
  if (i === 0) {
    return true;
  }
  const pair = s.slice(i - 1, i + 1);
  return /^[^A-Za-z0-9][A-Za-z0-9]$|^[a-z0-9][A-Z]$|^[A-Za-z][0-9]$/.test(pair);
}

// `term` (lowercase) as pieces of `name` in order, each piece starting a
// word: `golib` and `gl` match `go_library`, `oli` does not. The fewest
// pieces that do it, undefined when none do.
function wordPieces(term: string, name: string): number | undefined {
  const lower = name.toLowerCase();
  // Where in `name` the term so far can end (exclusive), and in how many
  // pieces at least.
  let ends = new Map<number, number>([[0, 0]]);
  for (const char of term) {
    const next = new Map<number, number>();
    // The fewest pieces of the ends before `i`.
    let before = Infinity;
    for (let i = 0; i < name.length; i++) {
      const here = ends.get(i) ?? Infinity;
      before = Math.min(before, here);
      if (lower[i] !== char) {
        continue;
      }
      // Going on with the piece that ends here, or starting one. At 0 there
      // is no piece yet to go on with.
      const pieces = Math.min(i > 0 ? here : Infinity, wordStart(name, i) ? before + 1 : Infinity);
      if (pieces !== Infinity) {
        next.set(i + 1, pieces);
      }
    }
    ends = next;
  }
  return ends.size ? Math.min(...ends.values()) : undefined;
}

// How well one term matches, 0 the best; undefined when it does not.
function termRank(term: string, item: AddrItem): number | undefined {
  const addr = item.addr.toLowerCase();
  const name = targetName(item.addr);
  const lower = name.toLowerCase();
  if (term === lower || term === addr) {
    return 0;
  }
  if (lower.startsWith(term)) {
    return 1;
  }
  let at = lower.indexOf(term);
  if (at >= 0) {
    for (; at >= 0; at = lower.indexOf(term, at + 1)) {
      if (wordStart(name, at)) {
        return 2;
      }
    }
    return 3;
  }
  const pieces = wordPieces(term, name);
  if (pieces !== undefined) {
    // Fewer pieces first, all of them ahead of the next kind of match.
    return 5 - 1 / pieces;
  }
  if (addr.includes(term)) {
    return 5;
  }
  return item.call?.toLowerCase().includes(term) ? 6 : undefined;
}

// The items matching every whitespace-separated term of `query`, in any
// order, best first. At equal rank internal targets come last, then the
// given order holds; an empty query lists everything that way.
export function searchAddresses<T extends AddrItem>(items: readonly T[], query: string): T[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const hits: { item: T; rank: number; internal: number }[] = [];
  for (const item of items) {
    let rank = 0;
    for (const term of terms) {
      rank += termRank(term, item) ?? Infinity;
    }
    if (rank !== Infinity) {
      hits.push({ item, rank, internal: isInternal(item.addr) ? 1 : 0 });
    }
  }
  return hits.sort((a, b) => a.rank - b.rank || a.internal - b.internal).map((h) => h.item);
}
