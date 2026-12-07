import * as assert from 'assert';
import { spawnSync } from 'child_process';

import {
	attachPlan,
	commandLine,
	earlyExit,
	entrypointRecord,
	debugCounterpart,
	endpointArgv,
	isDebugRow,
	lensTitle,
	parseFileTargets,
	parsePrepared,
	parseRow,
	rowsAtLine,
	testTree,
	withHeader,
} from '../../v1/rows';
import { procNetListens } from '../../v1/ports';
import { activateDebugger, notActiveMessage } from '../../v1/runner';

// Example 6 of the attached targets spec (O19), `heph inspect file
// go/payments/refund_test.go --json` (lines 1-based), with the rows the spec
// elides spelled out, plus example 1's file row for `:test_file`.
const HEPH = '/nix/store/x-heph/bin/heph';
const CWD = '/home/me/repo';
const target = (name: string, args: Record<string, string>) => ({ package: 'go/payments', name, args });
const DELVE = { name: 'debug', protocol: 'delve', port: 2345, dial: false };
const example = {
	file: 'go/payments/refund_test.go',
	line: null,
	rows: [
		{
			addr: '//go/payments:test@v=host', target: target('test', { v: 'host' }),
			title: 'Test package', doc: 'Every test in //go/payments, cached. …',
			at: { kind: 'file', line: null, end_line: null, symbol: null },
			argv: [HEPH, 'run', '--force', '//go/payments:test@v=host'],
			cwd: CWD, entrypoint: false, cached: true, endpoints: [],
		},
		{
			addr: '//go/payments:test_file@test="TestRefund|TestRefundPartial",v=host',
			target: target('test_file', { test: 'TestRefund|TestRefundPartial', v: 'host' }),
			title: "Run this file's tests", doc: '',
			at: { kind: 'file', line: null, end_line: null, symbol: null },
			argv: [HEPH, 'run', '//go/payments:test_file@test="TestRefund|TestRefundPartial",v=host'],
			cwd: CWD, entrypoint: true, cached: false, endpoints: [],
		},
		{
			addr: '//go/payments:test_run@test=TestRefund,v=host', target: target('test_run', { test: 'TestRefund', v: 'host' }),
			title: 'Run test', doc: 'One test function of //go/payments, uncached, …',
			at: { kind: 'symbol', line: 12, end_line: 36, symbol: 'TestRefund' },
			argv: [HEPH, 'run', '//go/payments:test_run@test=TestRefund,v=host'],
			cwd: CWD, entrypoint: true, cached: false, endpoints: [],
		},
		{
			addr: '//go/payments:test_debug@test=TestRefund,v=host', target: target('test_debug', { test: 'TestRefund', v: 'host' }),
			title: 'Debug test', doc: '',
			at: { kind: 'symbol', line: 12, end_line: 36, symbol: 'TestRefund' },
			argv: [HEPH, 'run', '//go/payments:test_debug@test=TestRefund,v=host'],
			cwd: CWD, entrypoint: true, cached: false, endpoints: [DELVE],
		},
		{
			addr: '//go/payments:test_run@test=TestRefundPartial,v=host',
			target: target('test_run', { test: 'TestRefundPartial', v: 'host' }),
			title: 'Run test', doc: 'One test function of //go/payments, uncached, …',
			at: { kind: 'symbol', line: 37, end_line: 58, symbol: 'TestRefundPartial' },
			argv: [HEPH, 'run', '//go/payments:test_run@test=TestRefundPartial,v=host'],
			cwd: CWD, entrypoint: true, cached: false, endpoints: [],
		},
		{
			addr: '//go/payments:test_debug@test=TestRefundPartial,v=host',
			target: target('test_debug', { test: 'TestRefundPartial', v: 'host' }),
			title: 'Debug test', doc: '',
			at: { kind: 'symbol', line: 37, end_line: 58, symbol: 'TestRefundPartial' },
			argv: [HEPH, 'run', '//go/payments:test_debug@test=TestRefundPartial,v=host'],
			cwd: CWD, entrypoint: true, cached: false, endpoints: [DELVE],
		},
	],
	skipped: [{ addr: '//web/x:tests_run', reason: 'value_unaddressable', line: 33 }],
};

suite('v1 rows (heph/fileTargets)', () => {
	test('parses the spec example, ignoring fields it does not know', () => {
		const withExtra = { ...example, future: 1, rows: example.rows.map((r) => ({ ...r, extra: true })) };
		const ft = parseFileTargets(withExtra)!;
		assert.strictEqual(ft.rows.length, 6);
		assert.deepStrictEqual(ft.rows[3].endpoints, [DELVE]);
		assert.deepStrictEqual(ft.rows[2].at, { kind: 'symbol', line: 12, end_line: 36, symbol: 'TestRefund' });
		assert.strictEqual(ft.rows[0].cached, true);
		assert.deepStrictEqual(ft.rows[0].target, target('test', { v: 'host' }));
		assert.strictEqual(ft.skipped[0].reason, 'value_unaddressable');
		assert.strictEqual(parseFileTargets([]), undefined);
		assert.strictEqual(parseFileTargets({ skipped: [] }), undefined);
		// A parsed row is a row: what is stored for "rerun last" reads back.
		assert.deepStrictEqual(parseRow(ft.rows[3]), ft.rows[3]);
	});

	test('drops a row a click could not run', () => {
		const ok = example.rows[2];
		const bad = [
			{ ...ok, argv: [] },
			{ ...ok, argv: 'heph run //x' },
			{ ...ok, argv: [HEPH, ''] },
			{ ...ok, cwd: 'relative/dir' },
			{ ...ok, cwd: null },
			{ ...ok, addr: undefined },
			{ ...ok, at: null },
			{ ...ok, at: { kind: 'symbol', line: null, end_line: null, symbol: 'X' } },
			{ ...ok, at: { ...ok.at, line: 0 } },
			{ ...ok, endpoints: {} },
			{ ...ok, endpoints: [{ name: 'debug', protocol: 'delve' }] },
			{ ...ok, endpoints: [{ ...DELVE, name: '--listen' }] },
			{ ...ok, endpoints: [{ ...DELVE, protocol: 'Delve!' }] },
			{ ...ok, endpoints: [{ ...DELVE, port: 0 }] },
			{ ...ok, endpoints: [{ ...DELVE, port: 65536 }] },
			{ ...ok, endpoints: [{ ...DELVE, port: 1.5 }] },
			{ ...ok, endpoints: [{ ...DELVE, port: '2345' }] },
			{ ...ok, endpoints: [{ ...DELVE, dial: 'no' }] },
			{ ...ok, endpoints: [DELVE, { ...DELVE, port: 1 }] },
			// A heph from before endpoints: its debug row would hang as a run row.
			{ ...ok, debug: { protocol: 'delve', port_param: 'port' } },
		];
		const ft = parseFileTargets({ rows: [...bad, ok], skipped: [] })!;
		assert.deepStrictEqual(ft.rows.map((r) => r.addr), [ok.addr]);
	});

	test('an unknown at.kind is placed by its line; a missing title falls back to the address', () => {
		const r = parseRow({ ...example.rows[2], title: '', at: { kind: 'region', line: 4, end_line: 2, symbol: null } })!;
		assert.strictEqual(r.title, r.addr);
		assert.deepStrictEqual(r.at, { kind: 'region', line: 4, end_line: null, symbol: null });
		assert.deepStrictEqual(rowsAtLine([r], 3), [r]);
	});

	test('endpoints parse sorted by name; an unset dial is false', () => {
		const r = parseRow({ ...example.rows[3], endpoints: [{ name: 'web', protocol: 'http', port: 8080 }, DELVE] })!;
		assert.deepStrictEqual(r.endpoints, [DELVE, { name: 'web', protocol: 'http', port: 8080, dial: false }]);
		assert.deepStrictEqual(parseRow({ ...example.rows[3], endpoints: null })!.endpoints, []);
	});

	test('a debug row has an endpoint whose label the extension knows, served by the target', () => {
		const ft = parseFileTargets(example)!;
		assert.ok(isDebugRow(ft.rows[3]));
		assert.ok(!isDebugRow(ft.rows[2]));
		assert.ok(!isDebugRow({ ...ft.rows[3], endpoints: [{ ...DELVE, protocol: 'jdwp' }] }), 'unknown label');
		assert.ok(!isDebugRow({ ...ft.rows[3], endpoints: [{ ...DELVE, protocol: 'http' }] }), 'not a debugger');
		assert.ok(!isDebugRow({ ...ft.rows[3], endpoints: [{ ...DELVE, dial: true }] }), 'dials out');
		assert.strictEqual(lensTitle(ft.rows[3]), '$(debug-alt) Debug test');
		assert.strictEqual(lensTitle({ ...ft.rows[3], endpoints: [{ ...DELVE, protocol: 'jdwp' }] }), '$(play) Debug test');
	});

	test('a debug click adds --endpoint for every endpoint, --invocation, and --prepare --json for the prepare step, --json-out for the run', () => {
		const ft = parseFileTargets(example)!;
		const dbg = { ...ft.rows[3], endpoints: [DELVE, { name: 'web', protocol: 'http', port: 8080, dial: false }] };
		const addr = '//go/payments:test_debug@test=TestRefund,v=host';
		assert.deepStrictEqual(endpointArgv(dbg, { debug: 41234, web: 41235 }, 'vsc-1', true), [
			HEPH, 'run', addr, '--endpoint', 'debug=41234', '--endpoint', 'web=41235', '--invocation', 'vsc-1', '--prepare', '--json',
		]);
		assert.deepStrictEqual(endpointArgv(dbg, { debug: 41234, web: 41235 }, 'vsc-1', false, '/t/vsc-1.json'), [
			HEPH, 'run', addr, '--endpoint', 'debug=41234', '--endpoint', 'web=41235', '--invocation', 'vsc-1', '--json-out', '/t/vsc-1.json',
		]);
		assert.deepStrictEqual(ft.rows[3].argv, example.rows[3].argv, 'the row is not changed');
		// Trailing args go after `--`, so the flags go before it.
		const withArgs = { ...ft.rows[3], argv: [...ft.rows[3].argv, '--', '-test.v'] };
		assert.deepStrictEqual(endpointArgv(withArgs, { debug: 7 }, 'x', false).slice(3), [
			'--endpoint', 'debug=7', '--invocation', 'x', '--', '-test.v',
		]);
	});

	test('the prepare record', () => {
		const record = {
			addr: '//parser:parser_test_debug@test=parses_empty', invocation: 'vsc-7f3a', sandbox: '/s/id-vsc-7f3a/ws', future: 1,
			endpoints: [{
				name: 'debug', protocol: 'gdb-remote', address: '127.0.0.1:41234', dial: false,
				source_map: [{ origin: 'relative', from: '', to: CWD }, { origin: 'invocation', from: '/s/id-vsc-7f3a/ws', to: CWD }, { bad: 1 }],
				program: '/s/id-vsc-7f3a/ws/parser/test_bin',
			}],
		};
		assert.deepStrictEqual(parsePrepared(record), {
			addr: record.addr, invocation: 'vsc-7f3a', sandbox: '/s/id-vsc-7f3a/ws',
			endpoints: [{ ...record.endpoints[0], source_map: record.endpoints[0].source_map.slice(0, 2) }],
		});
		assert.strictEqual(parsePrepared({ ...record, endpoints: [{ name: 'debug' }] }), undefined);
		assert.strictEqual(parsePrepared({ rows: [] }), undefined);
		assert.strictEqual(parsePrepared({ ...record, endpoints: [{ ...record.endpoints[0], program: null }] })!.endpoints[0].program, null);
	});

	test('lens titles: the doc title with a run or debug affordance', () => {
		const ft = parseFileTargets(example)!;
		assert.deepStrictEqual(ft.rows.map(lensTitle), [
			'$(play) Test package',
			"$(play) Run this file's tests",
			'$(play) Run test',
			'$(debug-alt) Debug test',
			'$(play) Run test',
			'$(debug-alt) Debug test',
		]);
		assert.strictEqual(
			commandLine(ft.rows[1].argv),
			`${HEPH} run '//go/payments:test_file@test="TestRefund|TestRefundPartial",v=host'`
		);
	});

	test('the rows at a line: the symbol whose range holds it; file rows are at no line', () => {
		const ft = parseFileTargets(example)!;
		const at = (line1: number) => rowsAtLine(ft.rows, line1 - 1).map((r) => r.title + ' ' + r.at.symbol);
		assert.deepStrictEqual(at(5), []);
		assert.deepStrictEqual(at(12), ['Run test TestRefund', 'Debug test TestRefund']);
		assert.deepStrictEqual(at(36), ['Run test TestRefund', 'Debug test TestRefund']);
		assert.deepStrictEqual(at(40), ['Run test TestRefundPartial', 'Debug test TestRefundPartial']);
		assert.deepStrictEqual(at(59), []);
	});

	test('a run row finds the debug row at the same place', () => {
		const ft = parseFileTargets(example)!;
		assert.strictEqual(debugCounterpart(ft.rows, ft.rows[4])?.addr, '//go/payments:test_debug@test=TestRefundPartial,v=host');
		assert.strictEqual(debugCounterpart(ft.rows, ft.rows[0]), undefined, 'no file-level debug row');
		assert.strictEqual(debugCounterpart(ft.rows, ft.rows[3]), ft.rows[3]);
	});

	test('the Test Explorer tree: file rows, then symbol rows grouped by target, debug rows left out', () => {
		const tree = testTree(parseFileTargets(example)!);
		const shape = (n: ReturnType<typeof testTree>[number]): unknown => ({
			label: n.label,
			description: n.description,
			lines: n.lines ? [n.lines.start, n.lines.end] : undefined,
			addr: n.row?.addr,
			...(n.children.length ? { children: n.children.map(shape) } : {}),
		});
		assert.deepStrictEqual(tree.map(shape), [
			{ label: 'Test package', description: '//go/payments:test@v=host', lines: undefined, addr: '//go/payments:test@v=host' },
			{
				label: "Run this file's tests",
				description: '//go/payments:test_file@test="TestRefund|TestRefundPartial",v=host',
				lines: undefined,
				addr: '//go/payments:test_file@test="TestRefund|TestRefundPartial",v=host',
			},
			{
				label: 'Run test', description: '//go/payments:test_run', lines: undefined, addr: undefined,
				children: [
					{ label: 'TestRefund', description: '//go/payments:test_run@test=TestRefund,v=host', lines: [11, 35], addr: '//go/payments:test_run@test=TestRefund,v=host' },
					{ label: 'TestRefundPartial', description: '//go/payments:test_run@test=TestRefundPartial,v=host', lines: [36, 57], addr: '//go/payments:test_run@test=TestRefundPartial,v=host' },
				],
			},
		]);
		const ids = tree.map((n) => n.id);
		assert.strictEqual(new Set(ids).size, ids.length, 'sibling ids are unique');
	});

	test('a line row is its own item; two rows on one id stay apart', () => {
		const line = { ...example.rows[0], addr: '//db:seed', target: null, title: 'Seed the dev database', at: { kind: 'line', line: 1, end_line: null, symbol: null } };
		const tree = testTree(parseFileTargets({ rows: [line, line], skipped: [] })!);
		assert.deepStrictEqual(tree.map((n) => [n.label, n.lines]), [
			['Seed the dev database', { start: 0, end: 0 }],
			['Seed the dev database', { start: 0, end: 0 }],
		]);
		assert.notStrictEqual(tree[0].id, tree[1].id);
	});

	test('attach configurations by label; an unknown label has none', () => {
		assert.deepStrictEqual(attachPlan('delve', 1234), {
			config: { type: 'go', request: 'attach', mode: 'remote', host: '127.0.0.1', port: 1234 },
			extension: { id: 'golang.go', name: 'Go' },
			ready: 'connect',
		});
		assert.strictEqual(attachPlan('v8-inspector', 1)!.config.type, 'node');
		assert.deepStrictEqual(attachPlan('chrome-devtools', 2), {
			config: { type: 'chrome', request: 'attach', address: '127.0.0.1', port: 2 },
			ready: 'connect',
		});
		assert.strictEqual(attachPlan('bun-inspector', 3)!.config.url, 'ws://127.0.0.1:3/heph');
		assert.deepStrictEqual(attachPlan('debugpy', 5)!.config.connect, { host: '127.0.0.1', port: 5 });
		assert.deepStrictEqual(attachPlan('gdb-remote', 7)!.config.processCreateCommands, ['gdb-remote 127.0.0.1:7']);
		assert.strictEqual(attachPlan('gdb-remote', 7)!.ready, 'listen', 'one session: never probed');
		assert.deepStrictEqual(attachPlan('dap', 9)!.config.hephAdapter, { port: 9 });
		assert.strictEqual(attachPlan('gdbserver', 9), undefined, 'the label is gdb-remote');
		assert.strictEqual(attachPlan('jdwp', 9), undefined);
	});

	test('attach configurations carry the prepare step\'s source map and program', () => {
		const sb = '/home/me/.heph/sandbox/x/id-vsc-1/ws';
		const prep = (protocol: string, program: string | null = null) => ({
			name: 'debug', protocol, address: '127.0.0.1:7', dial: false, program,
			source_map: [{ origin: 'relative', from: '', to: CWD }, { origin: 'invocation', from: sb, to: CWD }],
		});
		assert.deepStrictEqual(attachPlan('delve', 7, prep('delve'))!.config.substitutePath, [
			{ from: `${CWD}/`, to: '' },
			{ from: `${CWD}/`, to: `${sb}/` },
		]);
		const node = attachPlan('v8-inspector', 7, prep('v8-inspector'))!.config;
		assert.deepStrictEqual([node.localRoot, node.remoteRoot], [CWD, sb]);
		assert.deepStrictEqual(attachPlan('chrome-devtools', 7, prep('chrome-devtools'))!.config.pathMapping, {
			[`${sb}/`]: `${CWD}/`,
			[`/@fs${sb}/`]: `${CWD}/`,
		});
		assert.deepStrictEqual(attachPlan('debugpy', 7, prep('debugpy'))!.config.pathMappings, [{ localRoot: CWD, remoteRoot: sb }]);
		const lldb = attachPlan('gdb-remote', 7, prep('gdb-remote', `${sb}/parser/test "bin"`))!.config;
		assert.deepStrictEqual(lldb.targetCreateCommands, [`target create "${sb}/parser/test \\"bin\\""`]);
		assert.strictEqual(lldb.relativePathBase, CWD);
		assert.deepStrictEqual(lldb.sourceMap, { [sb]: CWD });
	});

	test('the listening state from /proc/net/tcp, without connecting', () => {
		const table = [
			'  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
			'   0: 0100007F:A0E2 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1 1',
			'   1: 0100007F:1F90 0100007F:D3F2 01 00000000:00000000 00:00000000 00000000  1000        0 2 1',
		].join('\n');
		assert.ok(procNetListens(table, 41186));
		assert.ok(!procNetListens(table, 8080), 'established, not listening');
		assert.ok(!procNetListens(table, 2345));
		assert.ok(!procNetListens('', 41186));
	});
});

suite('v1 debugger extensions', () => {
	test('a debugger extension that did not activate is named, with its Output channel', () => {
		assert.strictEqual(
			notActiveMessage(attachPlan('delve', 1)!.extension!),
			"VS Code's Go extension (golang.go) is not active; see Output → Go."
		);
		assert.strictEqual(
			notActiveMessage(attachPlan('gdb-remote', 1)!.extension!, 'boom'),
			"VS Code's CodeLLDB extension (vadimcn.vscode-lldb) is not active (boom); see Output → LLDB."
		);
	});

	test('activating: an installed extension activates, a missing one is said to be missing', async () => {
		// The test profile always has the YAML extension.
		assert.strictEqual(await activateDebugger({ id: 'redhat.vscode-yaml', name: 'YAML' }), undefined);
		assert.match((await activateDebugger({ id: 'nobody.nothing', name: 'Nothing' }))!, /not installed/);
	});
});

suite('v1 run header', () => {
	test('the header names the row and the command, then the argv runs unchanged with its exit code', function () {
		if (process.platform === 'win32') {
			this.skip();
		}
		const row = { title: 'Run test', addr: '//pay:t@test=A' } as Parameters<typeof withHeader>[0];
		const argv = ['/bin/sh', '-c', 'printf "<%s>" "$@"; exit 3', 'sh', "it's", '$HOME', 'a b', ''];
		const [cmd, ...args] = withHeader(row, argv);
		const r = spawnSync(cmd, args, { encoding: 'utf8' });
		assert.strictEqual(r.status, 3);
		assert.strictEqual(
			r.stdout,
			`\x1b[1m▶ Run test\x1b[22m  //pay:t@test=A\n\x1b[2m$ /bin/sh -c 'printf "<%s>" "$@"; exit 3' sh 'it'\\''s' '$HOME' 'a b' ''\x1b[22m\n\n` +
				"<it's><$HOME><a b><>"
		);
	});
});

suite('v1 run --json-out', () => {
	const rec = (o: object) => JSON.stringify({ addr: '//a:b', outcome: 'ran', exit_code: 0, selected: true, hints: [], ...o });
	test('the entrypoint record is the last selected one, in a closed list or one cut short', () => {
		const dep = rec({ addr: '//dep:x', outcome: 'failed', selected: false, exit_code: 2 });
		const own = rec({ outcome: 'skipped', exit_code: null });
		assert.deepStrictEqual(entrypointRecord(`[\n${dep},\n${own}\n]\n`), { outcome: 'skipped', exit_code: null, hints: [] });
		assert.deepStrictEqual(entrypointRecord(`[\n${dep},\n${own}\n`)?.outcome, 'skipped', 'no ]');
		assert.strictEqual(entrypointRecord(`[\n${dep}\n]`), undefined, 'a dependency only');
		assert.strictEqual(entrypointRecord(''), undefined);
		assert.strictEqual(entrypointRecord('['), undefined);
		assert.strictEqual(entrypointRecord(`[\n${own.slice(0, 20)}`), undefined, 'a torn line');
	});

	test('why a debug run exited early, by the client rules', () => {
		assert.strictEqual(earlyExit(undefined), 'refused');
		assert.strictEqual(earlyExit(''), 'heph_failed');
		assert.strictEqual(earlyExit('['), 'heph_failed');
		const inUse = rec({ outcome: 'failed', exit_code: null, hints: [{ kind: 'fresh_invocation_id', text: 'x' }] });
		assert.strictEqual(earlyExit(`[\n${inUse}\n]`), 'invocation_in_use');
		// The kind is the contract, never the text.
		const other = rec({ outcome: 'failed', exit_code: null, hints: [{ kind: 'other', text: 'is in use by a live invocation' }] });
		assert.strictEqual(earlyExit(`[\n${other}\n]`), 'exited');
		assert.strictEqual(earlyExit(`[\n${rec({})}\n]`), 'exited');
	});
});
