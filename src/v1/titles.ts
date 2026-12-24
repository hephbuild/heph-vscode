import * as vscode from "vscode";
import { runHeph } from "./cli";
import { packageLabel } from "./addrsearch";

// The doc titles of a package's targets, for the picker: `heph/packageTargets`
// lists addresses only. Best effort: a heph whose `query` knows no `--fields`
// or `doc` fails, and the picker goes without.

const TIMEOUT_MS = 20_000;

// By address, from `heph query --fields addr,doc`; undefined for another shape.
export function parseTitles(json: unknown): Map<string, string> | undefined {
  if (!Array.isArray(json)) {
    return undefined;
  }
  const out = new Map<string, string>();
  for (const row of json) {
    const title = row?.doc?.title;
    if (typeof row?.addr === "string" && typeof title === "string" && title.trim()) {
      out.set(row.addr, title.trim());
    }
  }
  return out;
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
  const titles = parseTitles(JSON.parse(stdout));
  if (!titles) {
    throw new Error(`\`heph ${args.join(" ")}\`: unexpected output: ${stdout.slice(0, 200)}`);
  }
  return titles;
}
