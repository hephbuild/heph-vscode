import * as vscode from "vscode";
import { z } from "zod";
import { runHeph } from "./cli";
import { packageLabel } from "./addrsearch";

// The doc titles of a package's targets, for the picker: the `rows` of
// `heph/packageTargets`. A heph from before `rows` is asked with `heph query`,
// best effort: one whose `query` knows no `--fields` or `doc` fails, and the
// picker goes without.

const TIMEOUT_MS = 20_000;

// Unknown fields are ignored: heph only ever adds some.

export const PackageTargets = z.object({
  // As `heph query --json` prints it: `a/b`, empty at the root.
  package: z.string(),
  // `//pkg:name`, sorted.
  targets: z.array(z.string()),
  // One per target. Missing from a heph before it; one that cannot be read
  // counts as missing, the addresses being what matters.
  rows: z.array(z.object({ addr: z.string(), title: z.string() })).optional().catch(undefined),
});

export const QueryRows = z.array(
  z.object({ addr: z.string(), doc: z.object({ title: z.string() }).nullable() })
);

function byAddress(titles: { addr: string; title: string | undefined }[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const { addr, title } of titles) {
    if (title?.trim()) {
      out.set(addr, title.trim());
    }
  }
  return out;
}

// A row's title is the target's name when it has no doc.
export function rowTitles(rows: NonNullable<z.infer<typeof PackageTargets>["rows"]>): Map<string, string> {
  return byAddress(rows.filter(({ addr, title }) => title !== addr.slice(addr.indexOf(":") + 1)));
}

export function queryTitles(rows: z.infer<typeof QueryRows>): Map<string, string> {
  return byAddress(rows.map(({ addr, doc }) => ({ addr, title: doc?.title })));
}

export async function packageTitles(
  pkg: string,
  cwd: string,
  token: vscode.CancellationToken
): Promise<Map<string, string>> {
  // `-e //a/b` is that package alone, `//a/b/...` its subpackages too.
  const args = ["query", "-e", packageLabel(pkg), "--fields", "addr,doc", "--no-tui"];
  const { code, stdout, stderr } = await runHeph(args, cwd, token, TIMEOUT_MS);
  if (code !== 0) {
    throw new Error(`\`heph ${args.join(" ")}\` exited ${code}: ${stderr.trim() || "no output"}`);
  }
  return queryTitles(QueryRows.parse(JSON.parse(stdout)));
}
