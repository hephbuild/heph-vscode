// Search over target addresses for the copy address picker. VS Code's own
// QuickPick filter takes the query as one string, so `deploy dev5` finds
// nothing in `//pkg:deploy_us_dev5`, and it does not know that an address's
// package, usually shared by the whole list, matters less than its name.

export interface AddrItem {
  addr: string;
  // The first line of its doc.
  title?: string;
  // Where it comes from, when the server says: the call that declared it, or
  // the container of those no call did.
  call?: string;
}

export function packageLabel(pkg: string): string {
  return pkg.startsWith("//") ? pkg : `//${pkg}`;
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

// Whether `piece` (lowercase) is in `name` where a word starts.
function startsWord(piece: string, name: string): boolean {
  const lower = name.toLowerCase();
  for (let at = lower.indexOf(piece); at >= 0; at = lower.indexOf(piece, at + 1)) {
    if (wordStart(name, at)) {
      return true;
    }
  }
  return false;
}

// `wordPieces` with the pieces in any order (`dev5deploy` for `deploy_dev5`),
// of two characters or more: single letters would match nearly anything.
function shuffledPieces(term: string, name: string): number | undefined {
  // By length of the term's start: the fewest pieces that make it.
  const fewest = [0];
  for (let end = 1; end <= term.length; end++) {
    fewest[end] = Infinity;
    for (let start = 0; start <= end - 2; start++) {
      if (fewest[start] + 1 < fewest[end] && startsWord(term.slice(start, end), name)) {
        fewest[end] = fewest[start] + 1;
      }
    }
  }
  return fewest[term.length] === Infinity ? undefined : fewest[term.length];
}

// How well a term matches one segment, from 0, the best, to under 5;
// undefined when it does not.
function segmentRank(term: string, segment: string): number | undefined {
  const lower = segment.toLowerCase();
  if (term === lower) {
    return 0;
  }
  if (lower.startsWith(term)) {
    return 1;
  }
  if (lower.includes(term)) {
    return startsWord(term, segment) ? 2 : 3;
  }
  // Fewer pieces first, in order before shuffled.
  const pieces = wordPieces(term, segment);
  if (pieces !== undefined) {
    return 4.5 - 0.5 / pieces;
  }
  const shuffled = shuffledPieces(term, segment);
  return shuffled === undefined ? undefined : 5 - 0.5 / shuffled;
}

interface Term {
  text: string;
  // After a `/` or `:`: in a later segment than the term before, not the same
  // one. Not always the next one, so `cmd/api` finds `cmd/internal/api`.
  later: boolean;
  // After a `:`: in the target's name.
  name: boolean;
  // Before a `/` or `:`: in the package, a segment having to follow.
  pkg: boolean;
}

function parseQuery(query: string): Term[] {
  const terms: Term[] = [];
  for (const [, sep, text, after] of query.matchAll(/([\s/:]*)([^\s/:]+)(?=([\s/:]*))/g)) {
    terms.push({
      text,
      later: terms.length > 0 && /[/:]/.test(sep),
      name: sep.includes(":"),
      pkg: /[/:]/.test(after),
    });
  }
  return terms;
}

// How well the terms match an address, 0 the best, Infinity when they do not.
// The address is a list of segments, the package's and then the name; terms
// match segments in that order, several to a segment in any order.
function rank(terms: Term[], item: AddrItem): number {
  const colon = item.addr.indexOf(":");
  const segments = item.addr.slice(0, colon).split("/").filter(Boolean);
  const last = segments.length;
  const name = targetName(item.addr);
  // The name with its `@k=v` arguments.
  const full = item.addr.slice(colon + 1).toLowerCase();
  const title = item.title?.toLowerCase();
  const call = item.call?.toLowerCase();

  const rankAt = (term: Term, i: number): number => {
    if (i === last) {
      if (term.pkg) {
        return Infinity;
      }
      return segmentRank(term.text, name) ?? (full.includes(term.text) ? 5 : Infinity);
    }
    // Any package match is behind every match of the name: targets listed
    // together mostly share their package.
    return term.name ? Infinity : 6 + (segmentRank(term.text, segments[i]) ?? Infinity) / 10;
  };

  // By segment: the best total with the latest term matched there.
  let best: number[] = new Array(last + 1).fill(Infinity);
  best[0] = 0;
  for (const term of terms) {
    const ranks = best.map((_, i) => rankAt(term, i));
    if (ranks.every((r) => r === Infinity)) {
      // Not in the address: the doc and the declaring call have no place in
      // the order. Behind any match of the address, the doc first.
      const inTitle = title?.includes(term.text);
      if (term.name || term.pkg || (!inTitle && !call?.includes(term.text))) {
        return Infinity;
      }
      best = best.map((b) => b + (inTitle ? 6.75 : 7));
      continue;
    }
    let before = Infinity;
    best = best.map((b, i) => {
      const from = term.later ? before : Math.min(before, b);
      before = Math.min(before, b);
      return from + ranks[i];
    });
  }
  return Math.min(...best);
}

// The items matching every term of `query`, best first, but internal targets
// always after the others, however well they match. At equal rank the given
// order holds; an empty query lists everything that way.
export function searchAddresses<T extends AddrItem>(items: readonly T[], query: string): T[] {
  const text = query.trim().toLowerCase();
  const terms = parseQuery(text);
  return items
    .map((item) => ({
      item,
      rank: text === item.addr.toLowerCase() ? 0 : rank(terms, item),
      internal: isInternal(item.addr) ? 1 : 0,
    }))
    .filter((h) => h.rank !== Infinity)
    .sort((a, b) => a.internal - b.internal || a.rank - b.rank)
    .map((h) => h.item);
}
