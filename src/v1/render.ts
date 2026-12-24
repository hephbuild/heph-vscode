// Any JSON as YAML, laid out to be read: what `heph inspect` prints, whose
// shape is heph's and its plugins' to change. Nothing here knows a field's
// name. Parsing the text gives the value back, minus what is noted in it: the
// empty fields (a `# empty:` comment) and the type wrappers (`untag`).

const WIDTH = 110;

type Json = unknown;
type JsonObject = Record<string, Json>;

function isObject(v: Json): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

const isString = (v: Json) => typeof v === "string";
const isNumber = (v: Json) => typeof v === "number";

// Wrappers that only name the JSON type of what they hold, as Rust's serde
// writes an enum of values: `{"String": "x"}`, `{"List": […]}`. One whose name
// says more (`{"FilePath": "a/b"}`) is content, and stays.
const TYPE_TAGS = new Map<string, (v: Json) => boolean>([
  ["String", isString],
  ["Str", isString],
  ["Int", isNumber],
  ["Uint", isNumber],
  ["Float", isNumber],
  ["Number", isNumber],
  ["Bool", (v) => typeof v === "boolean"],
  ["List", Array.isArray],
  ["Tuple", Array.isArray],
  ["Array", Array.isArray],
  ["Map", isObject],
  ["Dict", isObject],
  ["Struct", isObject],
]);

function mapObject(o: JsonObject, f: (v: Json) => Json): JsonObject {
  // Not assignment, which would lose a `__proto__` key.
  return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, f(v)]));
}

// `v` without its type wrappers, at any depth. What a wrapper holds is not
// looked at as a wrapper itself, so a map with a key named `Map` survives.
export function untag(v: Json): Json {
  if (Array.isArray(v)) {
    return v.map(untag);
  }
  if (!isObject(v)) {
    return v;
  }
  const keys = Object.keys(v);
  if (keys.length === 1 && TYPE_TAGS.get(keys[0])?.(v[keys[0]])) {
    const inner = v[keys[0]];
    return isObject(inner) ? mapObject(inner, untag) : untag(inner);
  }
  return mapObject(v, untag);
}

// Says nothing: null, "", [], {} and objects of only those. `false` and `0`
// say something.
function isEmpty(v: Json): boolean {
  if (v === null || v === "") {
    return true;
  }
  return Array.isArray(v) ? v.length === 0 : isObject(v) && Object.values(v).every(isEmpty);
}

const isScalar = (v: Json) => typeof v !== "object" || v === null;

/* eslint-disable no-control-regex */
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029\ufeff]/;

function quoted(s: string): string {
  // JSON leaves these as they are; YAML does not allow them.
  return JSON.stringify(s).replace(
    /[\x7f-\x9f\u2028\u2029\ufeff]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`
  );
}
/* eslint-enable no-control-regex */

// A string on one line, quoted when YAML would read it as something else. In
// a flow collection (`[a, b]`, `{k: v}`) more characters mean something.
function str(s: string, flow: boolean): string {
  const special =
    /^$|^\s|\s$|[\n\t]|: |:$| #/.test(s) ||
    CONTROL.test(s) ||
    /^[,[\]{}#&*!|>'"%@`=]|^[-?:](\s|$)|^(---|\.\.\.|<<)/.test(s) ||
    /^(null|~|true|false|yes|no|on|off)$/i.test(s) ||
    /^[-+]?(\.?\d|\.(inf|nan)$)/i.test(s) ||
    (flow && /[,[\]{}]|^[-?:]/.test(s));
  return special ? quoted(s) : s;
}

function scalar(v: Json, flow: boolean): string {
  return typeof v === "string" ? str(v, flow) : JSON.stringify(v);
}

const entry = (k: string, v: Json) => `${str(k, true)}: ${scalar(v, true)}`;

const emptyNote = (keys: string[]) => (keys.length ? `# empty: ${keys.map((k) => str(k, true)).join(", ")}` : "");

function split(o: JsonObject): { full: [string, Json][]; empty: string[] } {
  const all = Object.entries(o);
  return {
    full: all.filter(([, v]) => !isEmpty(v)),
    empty: all.filter(([, v]) => isEmpty(v)).map(([k]) => k),
  };
}

// On one line, undefined when it reads better on several: a scalar, a list of
// words, a flat object.
function oneLine(v: Json, width: number): string | undefined {
  if (isScalar(v)) {
    return typeof v === "string" && blockable(v) ? undefined : scalar(v, false);
  }
  let line: string;
  if (Array.isArray(v)) {
    // Items with spaces are commands and sentences, one per line.
    if (!v.every((i) => isScalar(i) && !(typeof i === "string" && /\s/.test(i)))) {
      return undefined;
    }
    line = `[${v.map((i) => scalar(i, true)).join(", ")}]`;
  } else {
    const { full, empty } = split(v as JsonObject);
    if (!full.every(([, i]) => isScalar(i) && !(typeof i === "string" && i.includes("\n")))) {
      return undefined;
    }
    const note = emptyNote(empty);
    line = `{${full.map(([k, i]) => entry(k, i)).join(", ")}}${note && `  ${note}`}`;
  }
  return line.length <= width ? line : undefined;
}

// Whether a string can be a YAML block (`|`), every line as it is.
function blockable(s: string): boolean {
  return s.includes("\n") && !CONTROL.test(s) && /\S/.test(s) && !s.endsWith("\n\n");
}

// `|` and the lines after it, indented by two.
function blockString(s: string): string[] {
  const text = s.endsWith("\n") ? s.slice(0, -1) : s;
  // YAML takes the indentation from the first line, unless told.
  const header = `|${/^\s/.test(s) ? "2" : ""}${s.endsWith("\n") ? "" : "-"}`;
  return [header, ...text.split("\n").map((l) => (l ? `  ${l}` : ""))];
}

// A list of flat objects with the same keys: one per line, in columns.
function table(rows: Json[], width: number): string[] | undefined {
  if (rows.length < 2 || !rows.every(isObject)) {
    return undefined;
  }
  const keys = Object.keys(rows[0] as JsonObject);
  const same = (rows as JsonObject[]).every((r) => {
    const own = Object.keys(r);
    return own.length === keys.length && keys.every((k) => Object.hasOwn(r, k));
  });
  if (!same) {
    return undefined;
  }
  const values = rows as JsonObject[];
  const empty = keys.filter((k) => values.every((r) => isEmpty(r[k])));
  const shown = keys.filter((k) => !empty.includes(k));
  if (!shown.length || !values.every((r) => shown.every((k) => isScalar(r[k]) || isEmpty(r[k])))) {
    return undefined;
  }
  const cells = values.map((r) => shown.map((k) => entry(k, r[k])));
  // Not spread into `Math.max`: a list can be longer than a call allows.
  const widths = shown.map((_, i) => cells.reduce((w, c) => Math.max(w, c[i].length), 0));
  const lines = cells.map(
    (c) => `- {${c.map((t, i) => (i < c.length - 1 ? `${t},`.padEnd(widths[i] + 1) : t)).join(" ")}}`
  );
  if (lines.some((l) => l.length > width)) {
    return undefined;
  }
  return empty.length ? [...lines, emptyNote(empty)] : lines;
}

function block(v: Json, width: number): string[] {
  if (typeof v === "string" && blockable(v) && !/^\s/.test(v)) {
    return blockString(v);
  }
  if (isScalar(v)) {
    return [scalar(v, false)];
  }
  const inner = width - 2;
  if (Array.isArray(v)) {
    if (!v.length) {
      return ["[]"];
    }
    return (
      table(v, width) ??
      v.flatMap((item) => {
        if (typeof item === "string" && blockable(item)) {
          // Already indented from the dash.
          const [header, ...text] = blockString(item);
          return [`- ${header}`, ...text];
        }
        const line = oneLine(item, inner);
        const [first, ...rest] = line !== undefined ? [line] : block(item, inner);
        return [`- ${first}`, ...rest.map((l) => (l ? `  ${l}` : ""))];
      })
    );
  }
  const { full, empty } = split(v as JsonObject);
  if (!full.length) {
    return [`{}  ${emptyNote(empty)}`.trim()];
  }
  const lines = full.flatMap(([k, item]) => {
    const key = `${str(k, true)}:`;
    const line = oneLine(item, width - key.length - 1);
    if (line !== undefined) {
      return [`${key} ${line}`];
    }
    if (typeof item === "string") {
      const [header, ...rest] = blockable(item) ? blockString(item) : [scalar(item, false)];
      return [`${key} ${header}`, ...rest];
    }
    return [key, ...block(item, inner).map((l) => (l ? `  ${l}` : ""))];
  });
  return empty.length ? [...lines, emptyNote(empty)] : lines;
}

export function renderValue(v: Json, width = WIDTH): string {
  return block(untag(v), width).join("\n") + "\n";
}

export interface AddressLink {
  start: number;
  end: number;
  addr: string;
}

// The target addresses in a text, without the output group (`|out`) that may
// follow: whole quoted strings, or up to what ends a plain word in YAML's flow
// collections.
const ADDRESSES = /(?<=")\/\/[^\s":|]*:[^\s"|\\]+(?=["|])|(?<![\w:/])\/\/[^\s:,{}[\]"'|]*:[^\s,{}[\]"'|)\\]+/g;

export function addressLinks(text: string): AddressLink[] {
  return [...text.matchAll(ADDRESSES)].map((m) => ({
    start: m.index,
    end: m.index + m[0].length,
    addr: m[0],
  }));
}
