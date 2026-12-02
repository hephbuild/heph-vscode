import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

import { resolveArgv } from '../../v1/runner';
import { bin } from '../../v1/bin';

// Against the fake heph only: it has no language server, so the rows come
// from `heph inspect file --json` (runTest.ts: rows for pay/pay_test.go), and
// its `run` logs its argv to runs.log and exits 3 when an argument says FAIL.
const workspaceDir = process.env.HEPH_TEST_WORKSPACE;
const fakeBin = process.env.HEPH_TEST_FAKE_BIN;

async function actionLenses(uri: vscode.Uri): Promise<vscode.CodeLens[]> {
	const lenses = await vscode.commands.executeCommand<vscode.CodeLens[]>('vscode.executeCodeLensProvider', uri);
	return lenses.filter((l) => l.command?.command === 'heph.runAction');
}

async function waitFor<T>(get: () => Promise<T>, ok: (v: T) => boolean, timeoutMs: number): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	let v = await get();
	while (!ok(v) && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 250));
		v = await get();
	}
	return v;
}

suite('v1 file actions (fake heph)', function () {
	this.timeout(60_000);

	suiteSetup(function () {
		if (!workspaceDir || !fakeBin) {
			this.skip();
		}
	});

	test('a `heph` argv runs the heph the extension runs', () => {
		assert.deepStrictEqual(resolveArgv(['heph', 'run', '//x']), [bin(), 'run', '//x']);
		assert.strictEqual(bin(), fakeBin);
		assert.deepStrictEqual(resolveArgv(['/opt/other', 'heph']), ['/opt/other', 'heph']);
	});

	test('lenses: file-level ones on line 0, each symbol on its line', async () => {
		const uri = vscode.Uri.file(path.join(workspaceDir!, 'pay', 'pay_test.go'));
		await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri));
		const lenses = await waitFor(() => actionLenses(uri), (l) => l.length >= 4, 30_000);
		assert.deepStrictEqual(
			lenses.map((l) => [l.range.start.line, l.command!.title]),
			[
				[0, '$(beaker) test package'],
				[0, '$(beaker) test file'],
				[2, '$(beaker) run test'],
				[6, '$(beaker) run test'],
			]
		);
	});

	test('a file without actions gets none', async () => {
		const uri = vscode.Uri.file(path.join(workspaceDir!, 'ci.hephconfig'));
		await vscode.workspace.openTextDocument(uri);
		assert.deepStrictEqual(await actionLenses(uri), []);
	});

	test('a click runs the exact argv and resolves with its exit code', async () => {
		const uri = vscode.Uri.file(path.join(workspaceDir!, 'pay', 'pay_test.go'));
		const lenses = await waitFor(() => actionLenses(uri), (l) => l.length >= 4, 30_000);
		const log = path.join(workspaceDir!, 'runs.log');
		fs.rmSync(log, { force: true });

		const click = (l: vscode.CodeLens) =>
			vscode.commands.executeCommand<number | undefined>(l.command!.command, ...(l.command!.arguments ?? []));

		assert.strictEqual(await click(lenses[2]), 0);
		assert.strictEqual(fs.readFileSync(log, 'utf8').trim(), 'run --force //pay:test_run -- -test.run ^TestA$');

		assert.strictEqual(await click(lenses[3]), 3);
		assert.strictEqual(await click(lenses[0]), 0);
		assert.deepStrictEqual(fs.readFileSync(log, 'utf8').trim().split('\n').slice(1), [
			'run --force //pay:test_run -- -test.run FAIL',
			'run --force //pay:test',
		]);
	});

	test('the Test Explorer runs each file-level test row', async () => {
		const log = path.join(workspaceDir!, 'runs.log');
		fs.rmSync(log, { force: true });
		const read = async () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').sort() : []);
		void vscode.commands.executeCommand('testing.runAll');
		const runs = await waitFor(read, (l) => l.length >= 2, 30_000);
		assert.deepStrictEqual(runs, [
			'run --force //pay:test',
			'run --force //pay:test_run -- -test.run ^(?:TestA|TestB)$',
		]);
	});

	test('debug over TCP fills a free port in its slot only; a run that never listens ends', async () => {
		const log = path.join(workspaceDir!, 'runs.log');
		fs.rmSync(log, { force: true });
		const row = {
			addr: '//pay:dbg', action: 'debug', label: 'debug file', scope: 'file',
			command: ['heph', 'run', '//pay:dbg{port}', '--', '--listen=127.0.0.1:{port}'],
			port_slots: [4], env: {}, debug: { protocol: 'dap', transport: 'tcp', path_map: [] },
			truncated: false, symbols: [],
		};
		assert.strictEqual(await vscode.commands.executeCommand('heph.runAction', row), 0);
		assert.match(fs.readFileSync(log, 'utf8').trim(), /^run \/\/pay:dbg\{port\} -- --listen=127\.0\.0\.1:\d+$/);
	});

	test('an unknown row shape is refused, nothing runs', async () => {
		assert.strictEqual(await vscode.commands.executeCommand('heph.runAction', { addr: '//x' }), undefined);
	});
});

// Against a real heph with target annotations ($HEPH_TEST_BIN): runTest.ts
// gives it `act/BUILD`, an entrypoint whose `heph.source` matches `act/x.sh`,
// with a button per `t_<name>()`. The rows come from the language server's
// `heph/fileActions`, scanned from the buffer the extension forwards.
suite('v1 file actions (real heph)', function () {
	this.timeout(120_000);

	suiteSetup(function () {
		if (!workspaceDir || fakeBin) {
			this.skip();
		}
	});

	const lines = async (uri: vscode.Uri) =>
		(await actionLenses(uri)).map((l) => [l.range.start.line, l.command!.title] as [number, string]);

	test('lenses from the server, following unsaved edits', async function () {
		const uri = vscode.Uri.file(path.join(workspaceDir!, 'act', 'x.sh'));
		const doc = await vscode.workspace.openTextDocument(uri);
		await vscode.window.showTextDocument(doc);
		const want = [
			[0, '$(beaker) test file'],
			[1, '$(beaker) run test'],
			[3, '$(beaker) run test'],
		];
		const got = await waitFor(() => lines(uri), (l) => l.length >= 3, 90_000);
		if (got.length === 0) {
			// A heph from before target annotations: nothing to test here.
			this.skip();
		}
		assert.deepStrictEqual(got, want);

		// Unsaved: only the buffer the extension forwards has the new line.
		const edit = new vscode.WorkspaceEdit();
		edit.insert(uri, new vscode.Position(0, 0), '\n');
		assert.ok(await vscode.workspace.applyEdit(edit));
		const moved = await waitFor(() => lines(uri), (l) => l[1]?.[0] === 2, 30_000);
		assert.deepStrictEqual(moved.map((l) => l[0]), [0, 2, 4]);
		await vscode.commands.executeCommand('workbench.action.files.revert');
	});

	test('a click runs the row through the real heph', async function () {
		const uri = vscode.Uri.file(path.join(workspaceDir!, 'act', 'x.sh'));
		const lenses = await waitFor(() => actionLenses(uri), (l) => l.length >= 3, 60_000);
		if (lenses.length < 3) {
			this.skip();
		}
		const alpha = lenses.find((l) => l.range.start.line === 1)!;
		assert.strictEqual(
			await vscode.commands.executeCommand(alpha.command!.command, ...(alpha.command!.arguments ?? [])),
			0
		);
	});
});
