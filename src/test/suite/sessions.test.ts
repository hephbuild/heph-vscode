import * as assert from 'assert';

import { isLive, orderSessions, parseSessions, sessionDescription, sessionLabel, shellCommand } from '../../v1/sessions';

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

	test('a field that does not fit is unset, and takes no row with it', () => {
		const [s] = parseSessions([{ id: 'a', argv: ['heph'], state: 'new-state', exit_code: 'x', progress: { done: 1 }, later: {} }])!;
		assert.strictEqual(sessionDescription(s), 'new-state');
	});

	test('labels and descriptions', () => {
		const [live, ended] = parseSessions(rows)!;
		assert.strictEqual(sessionLabel(live), 'heph run //x:y');
		assert.strictEqual(sessionDescription(live), 'running · 34/120~ · 1 failed');
		assert.strictEqual(sessionDescription(ended), 'failed · exit 1');
	});

	test('quotes the attach command line for the shell', () => {
		assert.strictEqual(shellCommand(['/usr/bin/heph', 'session', 'attach', 'd1v9q02kf5']),
			'/usr/bin/heph session attach d1v9q02kf5');
		assert.strictEqual(shellCommand(["/Apps/My heph/it's", 'session', 'show', 'x']),
			"'/Apps/My heph/it'\\''s' session show x");
	});

	test('orders live sessions first, then newest first', () => {
		const at = (id: string, state: string) => ({ id, argv: ['heph'], state });
		const ordered = orderSessions([
			at('0001', 'ok'), at('0002', 'running'), at('0003', 'failed'),
			at('0004', 'waiting'), at('0005', 'ok'), at('0006', 'lost'),
		]);
		assert.deepStrictEqual(ordered.map((s) => s.id), ['0004', '0002', '0006', '0005', '0003', '0001']);
	});
});
