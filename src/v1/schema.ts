import { z } from "zod";

// What the schemas of heph's JSON share. heph only ever adds fields and enum
// values, so unknown ones are ignored, not errors.

// A list without the items that do not fit: one row from a newer heph, or a
// broken one, must not take the others with it.
export function listOf<T extends z.ZodType>(item: T) {
  return z.array(z.unknown()).transform((values) =>
    values.flatMap((v): z.output<T>[] => {
      const parsed = item.safeParse(v);
      return parsed.success ? [parsed.data] : [];
    })
  );
}

// The items of a list as heph prints one, `[]` for anything else. One it could
// not complete has no `]`, and maybe a torn last item, but still an item per
// line.
export function jsonList(text: string): unknown[] {
  try {
    const all: unknown = JSON.parse(text);
    return Array.isArray(all) ? all : [];
  } catch {
    return text.split("\n").flatMap((line) => {
      const json = line.trim().replace(/^[[,]\s*/, "").replace(/\s*[,\]]$/, "");
      try {
        return json.startsWith("{") ? [JSON.parse(json) as unknown] : [];
      } catch {
        return [];
      }
    });
  }
}
