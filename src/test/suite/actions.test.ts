import * as assert from 'assert';

import {
	attachPlan,
	debugCounterpart,
	entries,
	entriesAtLine,
	entryTitle,
	fillPort,
	layoutLenses,
	parseFileActions,
	runnableFromArgs,
	stdioSpeaksDap,
} from '../../v1/actions';
import { isLive, parseSessions, sessionDescription, sessionLabel } from '../../v1/sessions';

// Example 6 of the target annotations spec, as `heph inspect file --json`
// prints it (lines 0-based).
const example = {
	rows: [
		{
			addr: '//go/payments:test', action: 'test', label: 'test package', scope: 'file', source: 'disk',
			command: ['heph', 'run', '--force', '//go/payments:test'], port_slots: [],
			command_text: 'heph run --force //go/payments:test', env: {}, debug: null, truncated: false, symbols: [],
		},
		{
			addr: '//go/payments:test_run', action: 'test', label: 'test file', scope: 'both', source: 'disk',
			command: ['heph', 'run', '--force', '//go/payments:test_run', '--', '-test.run', '^(?:TestCharge|TestChargeDeclined)$'],
			port_slots: [], env: {}, debug: null, truncated: false,
			symbols: [
				{ name: 'TestCharge', line: 12, label: 'run test', command: ['heph', 'run', '--force', '//go/payments:test_run', '--', '-test.run', '^TestCharge$'], port_slots: [] },
				{ name: 'TestChargeDeclined', line: 41, label: 'run test', command: ['heph', 'run', '--force', '//go/payments:test_run', '--', '-test.run', '^TestChargeDeclined$'], port_slots: [] },
			],
		},
		{
			addr: '//go/payments:test_debug', action: 'debug', label: 'debug file', scope: 'both', source: 'disk',
			command: ['heph', 'run', '//go/payments:test_debug', '--', '--listen=127.0.0.1:{port}', '--', '-test.v'],
			port_slots: [4], env: {}, debug: { protocol: 'delve', transport: 'tcp', path_map: [] }, truncated: false,
			symbols: [
				{ name: 'TestCharge', line: 12, label: 'debug test', command: ['heph', 'run', '//go/payments:test_debug', '--', '--listen=127.0.0.1:{port}', '--', '-test.run', '^TestCharge$'], port_slots: [4] },
			],
		},
	],
	skipped: [{ addr: '//go/payments:xtest', reason: 'glob_miss', path: 'charge_test.go', files: ['payments_x_test.go'] }],
};

suite('v1 file actions', () => {
	test('parses the rows, keeping unknown fields out of the way', () => {
		const fa = parseFileActions({ ...example, future: 1, rows: [...example.rows, { ...example.rows[0], extra: true }] })!;
		assert.strictEqual(fa.rows.length, 4);
		assert.strictEqual(fa.rows[2].debug?.protocol, 'delve');
		assert.strictEqual(fa.rows[0].debug, null);
		assert.strictEqual(fa.skipped[0].reason, 'glob_miss');
	});

	test('drops a row a click could not run', () => {
		const bad = [
			{ ...example.rows[0], command: [] },
			{ ...example.rows[0], command: 'heph run //x' },
			{ ...example.rows[0], port_slots: [9] },
			{ ...example.rows[0], addr: undefined },
		];
		const fa = parseFileActions({ rows: [...bad, example.rows[0]], skipped: [] })!;
		assert.deepStrictEqual(fa.rows.map((r) => r.addr), ['//go/payments:test']);
		assert.strictEqual(parseFileActions([]), undefined);
		assert.strictEqual(parseFileActions({ skipped: [] }), undefined);
	});

	test('{port} is filled in the listed slots only', () => {
		const cmd = ['heph', 'run', '//x:{port}', '--', '--listen=127.0.0.1:{port}', '{port}'];
		assert.deepStrictEqual(fillPort(cmd, [4], 4242), ['heph', 'run', '//x:{port}', '--', '--listen=127.0.0.1:4242', '{port}']);
		assert.strictEqual(cmd[4], '--listen=127.0.0.1:{port}', 'the row is not changed');
	});

	test('buttons: file-level on line 0, then each symbol on its line', () => {
		const fa = parseFileActions(example)!;
		const list = entries(fa);
		assert.deepStrictEqual(
			list.map((e) => [e.line, entryTitle(e)]),
			[
				[0, '$(beaker) test package'],
				[0, '$(beaker) test file'],
				[0, '$(debug-alt) debug file'],
				[12, '$(beaker) run test'],
				[12, '$(debug-alt) debug test'],
				[41, '$(beaker) run test'],
			]
		);
		assert.deepStrictEqual(entries(fa, new Set(['debug'])).map((e) => e.line), [0, 12]);
	});

	test('scope decides which buttons a row gets; an unknown scope gets both', () => {
		const row = example.rows[1];
		const only = (scope: string) => entries(parseFileActions({ rows: [{ ...row, scope }], skipped: [] })!).map((e) => e.line);
		assert.deepStrictEqual(only('file'), [0]);
		assert.deepStrictEqual(only('symbols'), [12, 41]);
		assert.deepStrictEqual(only('everywhere'), [0, 12, 41]);
	});

	test('a crowded line collapses into "⋯ N more"', () => {
		const fa = parseFileActions(example)!;
		const four = [...entries(fa).filter((e) => e.line === 0), entries(fa)[0]];
		const items = layoutLenses(four, 3);
		assert.deepStrictEqual(items.map((i) => i.kind), ['one', 'one', 'more']);
		const more = items[2];
		assert.ok(more.kind === 'more' && more.entries.length === 2);
		assert.strictEqual(layoutLenses(entries(fa), 3).length, 6, 'three on a line stay');
	});

	test('the symbol at the cursor is the nearest one starting above it', () => {
		const list = entries(parseFileActions(example)!);
		assert.deepStrictEqual(entriesAtLine(list, 5), []);
		assert.deepStrictEqual(entriesAtLine(list, 12).map(entryTitle), ['$(beaker) run test', '$(debug-alt) debug test']);
		assert.deepStrictEqual(entriesAtLine(list, 40).map((e) => e.symbol?.name), ['TestCharge', 'TestCharge']);
		assert.deepStrictEqual(entriesAtLine(list, 100).map((e) => e.symbol?.name), ['TestChargeDeclined']);
	});

	test('heph.runAction takes the row, and the symbol as object, index or name', () => {
		const row = example.rows[1];
		assert.deepStrictEqual(runnableFromArgs(row)?.command, row.command);
		for (const s of [row.symbols[1], 1, 'TestChargeDeclined']) {
			const r = runnableFromArgs(row, s)!;
			assert.strictEqual(r.symbol, 'TestChargeDeclined');
			assert.deepStrictEqual(r.command, row.symbols[1].command);
		}
		assert.strictEqual(runnableFromArgs(row, 'Nope'), undefined);
		assert.strictEqual(runnableFromArgs({ addr: '//x' }), undefined);
	});

	test('a test button finds its debug counterpart by symbol', () => {
		const fa = parseFileActions(example)!;
		assert.strictEqual(debugCounterpart(fa)?.label, 'debug file');
		assert.deepStrictEqual(debugCounterpart(fa, 'TestCharge')?.port_slots, [4]);
		assert.strictEqual(debugCounterpart(fa, 'TestChargeDeclined'), undefined);
	});

	test('attach configurations by protocol, with the path map', () => {
		const pm = [{ from: '/sandbox/src', to: '/ws/src' }];
		const go = attachPlan({ protocol: 'delve', transport: 'tcp', path_map: pm }, 1234)!;
		assert.deepStrictEqual(go.config, {
			type: 'go', request: 'attach', mode: 'remote', host: '127.0.0.1', port: 1234,
			substitutePath: [{ from: '/ws/src', to: '/sandbox/src' }],
		});
		assert.strictEqual(go.extension?.id, 'golang.go');
		const node = attachPlan({ protocol: 'v8-inspector', transport: 'tcp', path_map: pm }, 1)!;
		assert.strictEqual(node.config.type, 'node');
		assert.strictEqual(node.config.remoteRoot, '/sandbox/src');
		assert.strictEqual(node.extension, undefined);
		const py = attachPlan({ protocol: 'debugpy', transport: 'tcp', path_map: pm }, 1)!;
		assert.deepStrictEqual(py.config.pathMappings, [{ localRoot: '/ws/src', remoteRoot: '/sandbox/src' }]);
		const gdb = attachPlan({ protocol: 'gdbserver', transport: 'tcp', path_map: [] }, 7)!;
		assert.deepStrictEqual(gdb.config.processCreateCommands, ['gdb-remote 127.0.0.1:7']);
		assert.deepStrictEqual(attachPlan({ protocol: 'dap', transport: 'tcp', path_map: [] }, 9)!.config.hephAdapter, { port: 9 });
		assert.strictEqual(attachPlan({ protocol: 'jdwp', transport: 'tcp', path_map: [] }, 9), undefined);
		assert.ok(stdioSpeaksDap('dap'));
		assert.ok(!stdioSpeaksDap('v8-inspector'));
	});
});

suite('v1 sessions', () => {
	const rows = [
		{ id: 'a1', argv: ['/usr/bin/heph', 'run', '//x:y'], state: 'running', exit_code: null,
			progress: { done: 34, total: 120, total_complete: false, running_ops: 2, failed: 1 } },
		{ id: 'b2', argv: ['heph', 'run', '//x:z'], state: 'failed', exit_code: 1, progress: null },
		{ id: 3, argv: [], state: 'ok' },
	];

	test('reads the rows of heph session list --json', () => {
		const parsed = parseSessions(rows)!;
		assert.deepStrictEqual(parsed.map((s) => s.id), ['a1', 'b2']);
		assert.strictEqual(parseSessions({}), undefined);
		assert.ok(isLive(parsed[0]));
		assert.ok(!isLive(parsed[1]));
	});

	test('labels and descriptions', () => {
		const [live, ended] = parseSessions(rows)!;
		assert.strictEqual(sessionLabel(live), 'heph run //x:y');
		assert.strictEqual(sessionDescription(live), 'running · 34/120~ · 1 failed');
		assert.strictEqual(sessionDescription(ended), 'failed · exit 1');
	});
});
