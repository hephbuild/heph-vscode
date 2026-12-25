import * as fs from 'fs';
import * as http from 'http';
import { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { gunzipSync } from 'zlib';

import { downloadAndUnzipVSCode, runTests, runVSCodeCommand } from '@vscode/test-electron';

// A stand-in for heph1 that knows `tool config-schema`, `inspect file --json`
// (rows for pay/pay_test.go, none elsewhere; logs the path to inspects.log),
// `inspect spec|def|deps|revdeps` (logs its argv to asks.log; canned JSON, an
// error for an address saying MISSING, a second's wait for SLOW, a minute's for STUCK),
// `version` (what fake-version beside it says) and `run` (logs its argv to
// runs.log beside itself; exits 3 when an argument says FAIL; with
// `--prepare`, prints a `PrepareEntry` for the `--endpoint`s and
// `--invocation` it was given, every endpoint labelled `dap`; otherwise
// writes an entrypoint record to `--json-out`: `ran`, or for an argument
// saying INUSE a `failed` one with a `fresh_invocation_id` hint, an empty
// file and exit 1 for EARLY, and exit 2 without opening it for OLDHEPH). Anything else
// (e.g. the language server's `tool build-lsp`, logged to lsp-starts.log) fails, which the extension
// reports and otherwise ignores: rows then come from `inspect file`, and no
// lens is served.
const FAKE_SCHEMA = {
	$schema: 'https://json-schema.org/draft/2020-12/schema',
	type: 'object',
	additionalProperties: false,
	properties: {
		version: { type: 'string', description: 'The heph version this workspace pins.' },
		hephFixtureKey: { type: 'string', description: 'Only the fake heph knows this key.' },
	},
};

// `heph inspect file pay/pay_test.go --json` in the attached targets spec's
// shape (O19): a cached file row, two symbol rows and a debug row on TestA.
// Written to fake-targets.json, which the suite reads too.
function fakeTargets(bin: string, root: string) {
	const row = (addr: string, title: string, at: object, extra: object = {}) => ({
		addr, target: null, title, doc: '', at,
		argv: [bin, 'run', addr], cwd: root, entrypoint: true, cached: false, endpoints: [], ...extra,
	});
	const sym = (line: number, end: number, symbol: string) => ({ kind: 'symbol', line, end_line: end, symbol });
	return {
		file: 'pay/pay_test.go',
		line: null,
		rows: [
			row('//pay:test', 'Test package', { kind: 'file', line: null, end_line: null, symbol: null },
				{ argv: [bin, 'run', '--force', '//pay:test'], entrypoint: false, cached: true }),
			row('//pay:test_run@test=TestA', 'Run test', sym(3, 6, 'TestA')),
			row('//pay:test_debug@test=TestA', 'Debug test', sym(3, 6, 'TestA'), { endpoints: [{ name: 'debug', protocol: 'dap', port: 2345, dial: false }] }),
			row('//pay:test_run@test=TestFAIL', 'Run test', sym(7, 9, 'TestFAIL')),
		],
		skipped: [{ addr: '//pay:xtest_run', reason: 'value_unaddressable', line: 1 }],
	};
}

const FAKE_HEPH = `#!/bin/sh
if [ "$1" = "version" ]; then
	cat "$(dirname "$0")/fake-version"
	exit 0
fi
if [ "$1" = "tool" ] && [ "$2" = "build-lsp" ]; then
	echo start >> "$(dirname "$0")/lsp-starts.log"
fi
if [ "$1" = "inspect" ] && [ "$2" = "file" ]; then
	echo "$3" >> "$(dirname "$0")/inspects.log"
	case "$3" in
	*pay/pay_test.go)
		cat "$(dirname "$0")/fake-targets.json"
		;;
	*) echo '{"rows":[],"skipped":[]}' ;;
	esac
	exit 0
fi
if [ "$1" = "inspect" ]; then
	echo "$*" >> "$(dirname "$0")/asks.log"
	echo "heph: session fake (heph session attach fake)" >&2
	case "$3" in
	*MISSING*) echo "error: no target in package" >&2; exit 1 ;;
	*SLOW*) sleep 1 ;;
	*STUCK*) exec sleep 60 ;;
	esac
	case "$2" in
	spec) printf '{"spec":{"addr":"%s","config":{"deps":{"Map":{"in":{"String":"//pay:gen"}}}},"labels":[]}}\\n' "$3" ;;
	def) echo '{"inputs":[{"ref":"//pay:gen|out","hashed":true}]}' ;;
	*) echo '[]' ;;
	esac
	exit 0
fi
if [ "$1" = "run" ]; then
	echo "$*" >> "$(dirname "$0")/runs.log"
	case "$*" in *FAIL*) exit 3 ;; esac
	case " $* " in
	*" --prepare "*)
		inv=; eps=; prev=
		for a in "$@"; do
			if [ "$prev" = "--invocation" ]; then inv="$a"; fi
			if [ "$prev" = "--endpoint" ]; then
				eps="$eps\${eps:+,}{\\"name\\":\\"\${a%%=*}\\",\\"protocol\\":\\"dap\\",\\"address\\":\\"127.0.0.1:\${a#*=}\\",\\"dial\\":false,\\"source_map\\":[],\\"program\\":null}"
			fi
			prev="$a"
		done
		echo "fake heph: building" >&2
		printf '{"addr":"%s","invocation":"%s","sandbox":"/sandbox/id-%s","endpoints":[%s]}\\n' "$2" "$inv" "$inv" "$eps"
		;;
	*)
		out=; prev=
		for a in "$@"; do
			if [ "$prev" = "--json-out" ]; then out="$a"; fi
			prev="$a"
		done
		case "$*" in *OLDHEPH*) echo "error: unexpected argument '--json-out' found" >&2; exit 2 ;; esac
		if [ -n "$out" ]; then
			case "$*" in
			*EARLY*) : > "$out"; echo "fake heph: cannot load the config" >&2; exit 1 ;;
			*INUSE*)
				printf '[\\n{"addr":"%s","outcome":"failed","exit_code":null,"selected":true,"hints":[{"kind":"fresh_invocation_id","text":"pick another"}]}\\n]\\n' "$2" > "$out"
				exit 1
				;;
			esac
			printf '[\\n{"addr":"%s","outcome":"ran","exit_code":0,"selected":true,"hints":[]}\\n]\\n' "$2" > "$out"
		fi
		;;
	esac
	exit 0
fi
if [ "$1" = "tool" ] && [ "$2" = "config-schema" ]; then
	cat <<'EOF'
${JSON.stringify(FAKE_SCHEMA, null, 2)}
EOF
	exit 0
fi
echo "fake heph: unsupported command: $*" >&2
exit 2
`;

// A throwaway workspace whose settings point `heph.bin1` at the binary under
// test: the fake above, or a real heph1 named by $HEPH_TEST_BIN.
function makeWorkspace(): { dir: string; expectedKeys: string[]; fakeBin?: string } {
	// Resolved: heph takes its root from the resolved working directory and
	// refuses, or misnames, a document reached through a symlink (macOS's
	// /tmp is one), which this suite is not about.
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'heph-vscode-test-')));

	let bin = process.env.HEPH_TEST_BIN;
	let expectedKeys = ['version', 'caches'];
	let fakeBin: string | undefined;
	if (!bin) {
		bin = fakeBin = path.join(dir, 'fake-heph');
		fs.writeFileSync(bin, FAKE_HEPH, { mode: 0o755 });
		fs.writeFileSync(path.join(dir, 'fake-version'), 'v1.0.0\n');
		fs.writeFileSync(path.join(dir, 'fake-targets.json'), JSON.stringify(fakeTargets(bin, dir)));
		expectedKeys = ['version', 'hephFixtureKey'];
	}

	// A real heph also serves a BUILD package to the language server tests:
	// the buildfile and exec plugins, and calls declaring one target and
	// several. The fake cannot serve the language server, so it gets neither.
	if (fakeBin) {
		fs.writeFileSync(path.join(dir, '.hephconfig'), '');
		fs.mkdirSync(path.join(dir, 'pay'));
		fs.writeFileSync(
			path.join(dir, 'pay', 'pay_test.go'),
			['package pay', '', 'func TestA(t *testing.T) {', '}', '', '', 'func TestFAIL(t *testing.T) {', '}', ''].join('\n')
		);
	} else {
		fs.writeFileSync(path.join(dir, '.hephconfig'), 'plugins:\n  - builtin: buildfile\n  - builtin: exec\n');
		fs.mkdirSync(path.join(dir, 'app'));
		fs.writeFileSync(
			path.join(dir, 'app', 'BUILD'),
			[
				'target(name = "a", driver = "exec", cmd = "true")',
				'',
				'def many():',
				'    for n in ["x", "y", "z"]:',
				'        target(name = n, driver = "exec", cmd = "true")',
				'',
				'many()',
				'',
			].join('\n')
		);
	}
	// A real heph with attached targets (the O19 spec: `doc`, `params`,
	// `attach`) also gets `act/`: a file row for `act/x.sh` and a `Run test`
	// family bound per `t_<name>()` function. A package of its own, so an
	// older heph that refuses those keywords still evaluates `app/`.
	if (!fakeBin) {
		fs.mkdirSync(path.join(dir, 'act'));
		fs.writeFileSync(
			path.join(dir, 'act', 'BUILD'),
			[
				'target(',
				'    name = "t",',
				'    driver = "exec",',
				'    entrypoint = True,',
				'    args = True,',
				'    doc = "Test file",',
				'    run = ["sh", "-c", "echo file"],',
				'    attach = ["*.sh"],',
				')',
				'',
				'target(',
				'    name = "t_run",',
				'    driver = "exec",',
				'    entrypoint = True,',
				'    args = True,',
				'    doc = "Run test",',
				'    params = {"test": heph.core.param()},',
				'    run = ["sh", "-c", "echo test: ${param:test}"],',
				'    attach = [heph.core.attach(["*.sh"], pattern = r"^t_([a-z]+)\\(\\)", bind = {"test": "{symbol}"})],',
				')',
				'',
			].join('\n')
		);
		fs.writeFileSync(path.join(dir, 'act', 'x.sh'), ['# tests', 't_alpha() {', '}', 't_beta() {', '}', ''].join('\n'));

		// `js/`: a debug row (heph's endpoints) for `js/app.js`, a node
		// script run from the invocation sandbox under `--inspect-brk`, which
		// VS Code's built-in js-debug attaches to.
		fs.appendFileSync(path.join(dir, '.hephconfig'), '  - builtin: bash\n');
		fs.mkdirSync(path.join(dir, 'js'));
		fs.writeFileSync(
			path.join(dir, 'js', 'BUILD'),
			[
				'target(',
				'    name = "dbg",',
				'    driver = "bash",',
				'    entrypoint = True,',
				'    doc = "Debug script",',
				'    deps = [file("app.js")],',
				'    run = \'exec node --inspect-brk=${endpoint:debug} "$SRC"\',',
				'    endpoints = {"debug": heph.core.endpoint(protocol = "v8-inspector", port = 9229)},',
				'    attach = ["*.js"],',
				')',
				'',
			].join('\n')
		);
		fs.writeFileSync(path.join(dir, 'js', 'app.js'), ['const x = 1;', 'console.log("hello", x);', ''].join('\n'));

		// `gopay/`, with $HEPH_TEST_GO_PLUGIN (`<manifest url> <checksum>`, the
		// go plugin of the heph under test) and `go` on PATH: plugin-go's
		// `test_debug` row, delve, attached by the Go extension.
		const goPlugin = process.env.HEPH_TEST_GO_PLUGIN?.trim().split(/\s+/);
		if (goPlugin) {
			const [url, checksum] = goPlugin;
			fs.appendFileSync(
				path.join(dir, '.hephconfig'),
				`  - url: ${url}\n` + (checksum ? `    checksum: ${checksum}\n` : '') + '    options:\n      gotool: host\n      dlv: "//@heph/bin:dlv"\n'
			);
			const goarch = process.arch === 'x64' ? 'amd64' : process.arch;
			fs.writeFileSync(
				path.join(dir, 'BUILD'),
				`provider_state(provider = "go", variants = {"host": {"goos": "${process.platform}", "goarch": "${goarch}"}})\n`
			);
			fs.writeFileSync(path.join(dir, 'go.mod'), 'module example.com/hephtest\n\ngo 1.21\n');
			fs.mkdirSync(path.join(dir, 'gopay'));
			fs.writeFileSync(path.join(dir, 'gopay', 'pay.go'), 'package gopay\n\nfunc Add(a, b int) int {\n\treturn a + b\n}\n');
			fs.writeFileSync(
				path.join(dir, 'gopay', 'pay_test.go'),
				[
					'package gopay',
					'',
					'import "testing"',
					'',
					'func TestAdd(t *testing.T) {',
					'\tgot := Add(1, 2)',
					'\tif got != 3 {',
					'\t\tt.Fatalf("got %d", got)',
					'\t}',
					'}',
					'',
				].join('\n')
			);
		}
	}
	fs.writeFileSync(path.join(dir, 'ci.hephconfig'), '');
	fs.mkdirSync(path.join(dir, '.vscode'));
	fs.writeFileSync(
		path.join(dir, '.vscode', 'settings.json'),
		JSON.stringify({ 'heph.mode': 'v1', 'heph.bin1': path.resolve(bin) }, null, 2)
	);

	return { dir, expectedKeys, fakeBin };
}

// Stands in for PostHog: appends the events the extension posts to `file`, one
// JSON object per line. A real heph under test inherits the endpoint too; its
// events are ignored.
async function telemetrySink(file: string): Promise<{ url: string; close: () => void }> {
	const server = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on('data', (d: Buffer) => chunks.push(d));
		req.on('end', () => {
			if (req.url === '/i/v1/analytics/events') {
				const body = Buffer.concat(chunks);
				const json = req.headers['content-encoding'] === 'gzip' ? gunzipSync(body) : body;
				for (const event of JSON.parse(json.toString('utf8')).batch) {
					if (event.event.startsWith('vscode_')) {
						fs.appendFileSync(file, JSON.stringify(event) + '\n');
					}
				}
			}
			// An event with no result counts as delivered.
			res.setHeader('content-type', 'application/json');
			res.end('{"results":{}}');
		});
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() };
}

// The extension under the name `nightly.yml` gives it, to load beside the
// mainline one: everything but package.json is a link to the original.
function makeNightly(extension: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heph-vscode-nightly-'));
	for (const name of ['dist', 'icons', 'media', 'syntaxes', 'node_modules']) {
		fs.symlinkSync(path.join(extension, name), path.join(dir, name), 'junction');
	}
	const pkg = JSON.parse(fs.readFileSync(path.join(extension, 'package.json'), 'utf8'));
	fs.writeFileSync(
		path.join(dir, 'package.json'),
		JSON.stringify({ ...pkg, name: 'heph-nightly', displayName: 'heph (Nightly)' })
	);
	return dir;
}

async function main() {
	try {
		// The folder containing the Extension Manifest package.json
		// Passed to `--extensionDevelopmentPath`
		const extensionDevelopmentPath = path.resolve(__dirname, '../../');

		// The path to test runner
		// Passed to --extensionTestsPath
		const extensionTestsPath = path.resolve(__dirname, './suite/index');

		const vscodeExecutablePath = await downloadAndUnzipVSCode();

		// .hephconfig completion goes through the Red Hat YAML extension.
		await runVSCodeCommand(['--install-extension', 'redhat.vscode-yaml'], { reuseMachineInstall: false });
		// Go debugging attaches through the Go extension. It stays in the
		// shared test profile, where it would claim `_test.go` files from the
		// Test Explorer tests, so other runs remove it.
		if (process.env.HEPH_TEST_GO_PLUGIN) {
			await runVSCodeCommand(['--install-extension', 'golang.go'], { reuseMachineInstall: false });
		} else {
			await runVSCodeCommand(['--uninstall-extension', 'golang.go'], { reuseMachineInstall: false }).catch(
				() => undefined
			);
		}

		const workspace = makeWorkspace();

		// Outside the workspace, whose files the suite is about. The install ID
		// goes there too, not to the developer's ~/.config.
		const telemetryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'heph-vscode-telemetry-'));
		const telemetryLog = path.join(telemetryDir, 'events.jsonl');
		const sink = await telemetrySink(telemetryLog);

		await runTests({
			vscodeExecutablePath,
			extensionDevelopmentPath: [extensionDevelopmentPath, makeNightly(extensionDevelopmentPath)],
			extensionTestsPath,
			launchArgs: [workspace.dir],
			extensionTestsEnv: {
				HEPH_TEST_WORKSPACE: workspace.dir,
				HEPH_TEST_TELEMETRY_LOG: telemetryLog,
				HEPH_TELEMETRY_ENDPOINT: sink.url,
				HEPH_DISABLE_TELEMETRY: undefined,
				XDG_CONFIG_HOME: telemetryDir,
				HEPH_TEST_EXPECTED_KEYS: workspace.expectedKeys.join(','),
				...(workspace.fakeBin ? { HEPH_TEST_FAKE_BIN: workspace.fakeBin } : {}),
				...(process.env.HEPH_TEST_GO_PLUGIN && !workspace.fakeBin ? { HEPH_TEST_GO: '1' } : {}),
			},
		});
		sink.close();
	} catch (err) {
		console.error('Failed to run tests', err);
		process.exit(1);
	}
}

main();
