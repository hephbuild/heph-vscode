import * as assert from 'assert';

import {
	attachPlan,
	commandLine,
	debugArgv,
	debugCounterpart,
	lensTitle,
	parseFileTargets,
	parseRow,
	rowsAtLine,
	testTree,
} from '../../v1/rows';

// Example 6 of the attached targets spec (O19), `heph inspect file
// go/payments/refund_test.go --json` (lines 1-based), with the rows the spec
// elides spelled out, plus example 1's file row for `:test_file`.
const HEPH = '/nix/store/x-heph/bin/heph';
const CWD = '/home/me/repo';
const target = (name: string, args: Record<string, string>) => ({ package: 'go/payments', name, args });
const example = {
	file: 'go/payments/refund_test.go',
	line: null,
	rows: [
		{
			addr: '//go/payments:test@v=host', target: target('test', { v: 'host' }),
			title: 'Test package', doc: 'Every test in //go/payments, cached. …',
			at: { kind: 'file', line: null, end_line: null, symbol: null },
			argv: [HEPH, 'run', '--force', '//go/payments:test@v=host'],
			cwd: CWD, entrypoint: false, cached: true, debug: null,
		},
		{
			addr: '//go/payments:test_file@test="TestRefund|TestRefundPartial",v=host',
			target: target('test_file', { test: 'TestRefund|TestRefundPartial', v: 'host' }),
			title: "Run this file's tests", doc: '',
			at: { kind: 'file', line: null, end_line: null, symbol: null },
			argv: [HEPH, 'run', '//go/payments:test_file@test="TestRefund|TestRefundPartial",v=host'],
			cwd: CWD, entrypoint: true, cached: false, debug: null,
		},
		{
			addr: '//go/payments:test_run@test=TestRefund,v=host', target: target('test_run', { test: 'TestRefund', v: 'host' }),
			title: 'Run test', doc: 'One test function of //go/payments, uncached, …',
			at: { kind: 'symbol', line: 12, end_line: 36, symbol: 'TestRefund' },
			argv: [HEPH, 'run', '//go/payments:test_run@test=TestRefund,v=host'],
			cwd: CWD, entrypoint: true, cached: false, debug: null,
		},
		{
			addr: '//go/payments:test_debug@test=TestRefund,v=host', target: target('test_debug', { test: 'TestRefund', v: 'host' }),
			title: 'Debug test', doc: '',
			at: { kind: 'symbol', line: 12, end_line: 36, symbol: 'TestRefund' },
			argv: [HEPH, 'run', '//go/payments:test_debug@test=TestRefund,v=host'],
			cwd: CWD, entrypoint: true, cached: false, debug: { protocol: 'delve', port_param: 'port' },
		},
		{
			addr: '//go/payments:test_run@test=TestRefundPartial,v=host',
			target: target('test_run', { test: 'TestRefundPartial', v: 'host' }),
			title: 'Run test', doc: 'One test function of //go/payments, uncached, …',
			at: { kind: 'symbol', line: 37, end_line: 58, symbol: 'TestRefundPartial' },
			argv: [HEPH, 'run', '//go/payments:test_run@test=TestRefundPartial,v=host'],
			cwd: CWD, entrypoint: true, cached: false, debug: null,
		},
		{
			addr: '//go/payments:test_debug@test=TestRefundPartial,v=host',
			target: target('test_debug', { test: 'TestRefundPartial', v: 'host' }),
			title: 'Debug test', doc: '',
			at: { kind: 'symbol', line: 37, end_line: 58, symbol: 'TestRefundPartial' },
			argv: [HEPH, 'run', '//go/payments:test_debug@test=TestRefundPartial,v=host'],
			cwd: CWD, entrypoint: true, cached: false, debug: { protocol: 'delve', port_param: 'port' },
		},
	],
	skipped: [{ addr: '//web/x:tests_run', reason: 'value_unaddressable', line: 33 }],
};

suite('v1 rows (heph/fileTargets)', () => {
	test('parses the spec example, ignoring fields it does not know', () => {
		const withExtra = { ...example, future: 1, rows: example.rows.map((r) => ({ ...r, extra: true })) };
		const ft = parseFileTargets(withExtra)!;
		assert.strictEqual(ft.rows.length, 6);
		assert.deepStrictEqual(ft.rows[3].debug, { protocol: 'delve', port_param: 'port' });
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
			{ ...ok, debug: { protocol: 'delve' } },
			{ ...ok, debug: { protocol: 'delve', port_param: '--listen' } },
			{ ...ok, debug: { protocol: 'Delve!', port_param: 'port' } },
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

	test('a debug click adds --param <port_param>=N and nothing else', () => {
		const ft = parseFileTargets(example)!;
		const dbg = ft.rows[3];
		assert.deepStrictEqual(debugArgv(dbg, 41234), [
			HEPH, 'run', '//go/payments:test_debug@test=TestRefund,v=host', '--param', 'port=41234',
		]);
		assert.deepStrictEqual(dbg.argv, example.rows[3].argv, 'the row is not changed');
		// Trailing args go after `--`, so the param goes before it.
		const withArgs = { ...dbg, argv: [...dbg.argv, '--', '-test.v'] };
		assert.deepStrictEqual(debugArgv(withArgs, 7).slice(3), ['--param', 'port=7', '--', '-test.v']);
		// A run row's argv is run as is.
		assert.deepStrictEqual(debugArgv(ft.rows[2], 7), example.rows[2].argv);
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

	test('attach configurations by protocol; an unknown protocol has none', () => {
		assert.deepStrictEqual(attachPlan('delve', 1234), {
			config: { type: 'go', request: 'attach', mode: 'remote', host: '127.0.0.1', port: 1234 },
			extension: { id: 'golang.go', name: 'Go' },
		});
		assert.strictEqual(attachPlan('v8-inspector', 1)!.config.type, 'node');
		assert.deepStrictEqual(attachPlan('debugpy', 5)!.config.connect, { host: '127.0.0.1', port: 5 });
		assert.deepStrictEqual(attachPlan('gdbserver', 7)!.config.processCreateCommands, ['gdb-remote 127.0.0.1:7']);
		assert.deepStrictEqual(attachPlan('dap', 9)!.config.hephAdapter, { port: 9 });
		assert.strictEqual(attachPlan('jdwp', 9), undefined);
	});
});
