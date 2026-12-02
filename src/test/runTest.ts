import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { downloadAndUnzipVSCode, runTests, runVSCodeCommand } from '@vscode/test-electron';

// A stand-in for heph1 that knows `tool config-schema`, `inspect file --json`
// (rows for pay/pay_test.go, none elsewhere) and `run` (logs its argv to
// runs.log beside itself; exits 3 when an argument says FAIL). Anything else
// (e.g. the language server's `tool build-lsp`) fails, which the extension
// reports and otherwise ignores: file actions then come from `inspect file`.
const FAKE_SCHEMA = {
	$schema: 'https://json-schema.org/draft/2020-12/schema',
	type: 'object',
	additionalProperties: false,
	properties: {
		version: { type: 'string', description: 'The heph version this workspace pins.' },
		hephFixtureKey: { type: 'string', description: 'Only the fake heph knows this key.' },
	},
};

const run = (...args: string[]) => ['heph', 'run', '--force', ...args];
const FAKE_ACTIONS = {
	rows: [
		{
			addr: '//pay:test', action: 'test', label: 'test package', scope: 'file', source: 'disk',
			command: run('//pay:test'), port_slots: [], command_text: 'heph run --force //pay:test',
			env: {}, debug: null, truncated: false, symbols: [],
		},
		{
			addr: '//pay:test_run', action: 'test', label: 'test file', scope: 'both', source: 'disk',
			command: run('//pay:test_run', '--', '-test.run', '^(?:TestA|TestB)$'), port_slots: [],
			env: {}, debug: null, truncated: false,
			symbols: [
				{ name: 'TestA', line: 2, label: 'run test', command: run('//pay:test_run', '--', '-test.run', '^TestA$'), port_slots: [] },
				{ name: 'TestB', line: 6, label: 'run test', command: run('//pay:test_run', '--', '-test.run', 'FAIL'), port_slots: [] },
			],
		},
	],
	skipped: [{ addr: '//pay:xtest', reason: 'glob_miss', path: 'pay_test.go', files: ['x_test.go'] }],
};

const FAKE_HEPH = `#!/bin/sh
if [ "$1" = "inspect" ] && [ "$2" = "file" ]; then
	case "$3" in
	*/pay/pay_test.go)
		cat <<'EOF'
${JSON.stringify(FAKE_ACTIONS)}
EOF
		;;
	*) echo '{"rows":[],"skipped":[]}' ;;
	esac
	exit 0
fi
if [ "$1" = "run" ]; then
	echo "$*" >> "$(dirname "$0")/runs.log"
	case "$*" in *FAIL*) exit 3 ;; esac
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
			['package pay', '', 'func TestA(t *testing.T) {', '}', '', '', 'func TestB(t *testing.T) {', '}', ''].join('\n')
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
	// A real heph with target annotations (heph PR #726 and its stack) also
	// gets `act/`, a test entrypoint whose `heph.source` gives `act/x.sh` a
	// file button and one per `t_<name>()` function. A package of its own,
	// so an older heph that refuses `annotations` still evaluates `app/`.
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
				'    run = ["sh", "-c", "echo args: \\"$@\\"", "sh"],',
				'    annotations = {"heph.source": {',
				'        "action": "test",',
				'        "files": ["*.sh"],',
				'        "label": "test file",',
				'        "symbols": {"pattern": "^t_([a-z]+)\\\\(\\\\)", "args": ["{symbol}"], "label": "run test"},',
				'    }},',
				')',
				'',
			].join('\n')
		);
		fs.writeFileSync(path.join(dir, 'act', 'x.sh'), ['# tests', 't_alpha() {', '}', 't_beta() {', '}', ''].join('\n'));
	}
	fs.writeFileSync(path.join(dir, 'ci.hephconfig'), '');
	fs.mkdirSync(path.join(dir, '.vscode'));
	fs.writeFileSync(
		path.join(dir, '.vscode', 'settings.json'),
		JSON.stringify({ 'heph.mode': 'v1', 'heph.bin1': path.resolve(bin) }, null, 2)
	);

	return { dir, expectedKeys, fakeBin };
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

		const workspace = makeWorkspace();

		await runTests({
			vscodeExecutablePath,
			extensionDevelopmentPath,
			extensionTestsPath,
			launchArgs: [workspace.dir],
			extensionTestsEnv: {
				HEPH_TEST_WORKSPACE: workspace.dir,
				HEPH_TEST_EXPECTED_KEYS: workspace.expectedKeys.join(','),
				...(workspace.fakeBin ? { HEPH_TEST_FAKE_BIN: workspace.fakeBin } : {}),
			},
		});
	} catch (err) {
		console.error('Failed to run tests', err);
		process.exit(1);
	}
}

main();
