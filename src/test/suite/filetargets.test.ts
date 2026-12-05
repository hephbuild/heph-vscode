import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

import { declinesRunAll } from '../../v1/testing';

// Against the fake heph only: it has no language server, so there are no
// lenses, and the rows come from `heph inspect file --json` (runTest.ts writes
// them to fake-targets.json for pay/pay_test.go). Its `run` logs its argv to
// runs.log and exits 3 when an argument says FAIL.
const workspaceDir = process.env.HEPH_TEST_WORKSPACE;
const fakeBin = process.env.HEPH_TEST_FAKE_BIN;

async function waitFor<T>(get: () => Promise<T>, ok: (v: T) => boolean, timeoutMs: number): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	let v = await get();
	while (!ok(v) && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 250));
		v = await get();
	}
	return v;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JsonRow = any;

suite('v1 heph.run and the Test Explorer (fake heph)', function () {
	this.timeout(60_000);

	let rows: JsonRow[] = [];
	const log = () => path.join(workspaceDir!, 'runs.log');
	const runs = () => (fs.existsSync(log()) ? fs.readFileSync(log(), 'utf8').trim().split('\n') : []);
	const run = (row: unknown) => vscode.commands.executeCommand<number | undefined>('heph.run', row);

	suiteSetup(function () {
		if (!workspaceDir || !fakeBin) {
			this.skip();
		}
		rows = JSON.parse(fs.readFileSync(path.join(workspaceDir!, 'fake-targets.json'), 'utf8')).rows;
	});

	test('heph.run runs the row argv exactly and resolves with its exit code', async () => {
		fs.rmSync(log(), { force: true });
		assert.strictEqual(await run(rows[1]), 0);
		assert.strictEqual(await run(rows[3]), 3);
		assert.strictEqual(await run(rows[0]), 0);
		assert.deepStrictEqual(runs(), [
			'run //pay:test_run@test=TestA',
			'run //pay:test_run@test=TestFAIL',
			'run --force //pay:test',
		]);
	});

	test('a debug row: the prepare step, then the same ports and invocation in the run; a run that never listens ends', async () => {
		fs.rmSync(log(), { force: true });
		assert.strictEqual(await run(rows[2]), 0);
		const [prepare, started, ...rest] = runs();
		assert.deepStrictEqual(rest, []);
		const m = /^run \/\/pay:test_debug@test=TestA (--endpoint debug=\d+ --invocation vsc-[0-9a-f]{16})( --prepare --json)?$/;
		assert.strictEqual(m.exec(prepare)?.[2], ' --prepare --json', prepare);
		assert.strictEqual(m.exec(started)?.[2], undefined, started);
		assert.strictEqual(m.exec(started)?.[1], m.exec(prepare)?.[1], 'the run reuses the prepared ports and invocation');
	});

	test('a debug row whose prepare step fails runs nothing more', async () => {
		fs.rmSync(log(), { force: true });
		const addr = '//pay:test_debug@test=TestFAIL';
		assert.strictEqual(await run({ ...rows[2], addr, argv: [fakeBin, 'run', addr] }), undefined);
		assert.strictEqual(runs().length, 1);
		assert.match(runs()[0], / --prepare --json$/);
	});

	test('a row of another shape is refused, nothing runs', async () => {
		fs.rmSync(log(), { force: true });
		assert.strictEqual(await run({ addr: '//x' }), undefined);
		assert.strictEqual(await run({ ...rows[1], endpoints: [{ name: '--evil', protocol: 'dap', port: 1 }] }), undefined);
		// A heph from before endpoints.
		assert.strictEqual(await run({ ...rows[1], debug: { protocol: 'dap', port_param: 'port' } }), undefined);
		assert.deepStrictEqual(runs(), []);
	});

	test('Run All is declined; a request naming items is not', () => {
		assert.ok(declinesRunAll({}));
		assert.ok(declinesRunAll({ include: undefined }));
		assert.ok(!declinesRunAll({ include: [] }));
		assert.ok(!declinesRunAll({ include: [{ id: 'file' }] }));
	});

	test('the Test Explorer: Run All starts nothing, a file runs its non-debug rows', async () => {
		const uri = vscode.Uri.file(path.join(workspaceDir!, 'pay', 'pay_test.go'));
		await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri));
		fs.rmSync(log(), { force: true });
		// The tree fills in once the file's rows are back: until then "Run
		// Tests in Current File" runs nothing, so ask again (never while
		// something ran). Run All, asked alongside, must never start one.
		for (let i = 0; i < 20 && runs().length === 0; i++) {
			await vscode.commands.executeCommand('testing.runAll');
			await new Promise((resolve) => setTimeout(resolve, 500));
			assert.deepStrictEqual(runs(), [], 'Run All started a row');
			await vscode.commands.executeCommand('testing.runCurrentFile');
			await new Promise((resolve) => setTimeout(resolve, 500));
		}
		const got = await waitFor(async () => runs().sort(), (l) => l.length >= 3, 30_000);
		assert.deepStrictEqual(got, [
			'run --force //pay:test',
			'run //pay:test_run@test=TestA',
			'run //pay:test_run@test=TestFAIL',
		]);
	});
});

// Against a real heph with attached targets ($HEPH_TEST_BIN, heph's O19 LSP):
// runTest.ts gives it `act/BUILD`, a file row for `act/x.sh` and a `Run test`
// row per `t_<name>()`. The lenses come from the server, scanned from the
// buffer the client syncs; they skip on a heph without them.
suite('v1 lenses (real heph)', function () {
	this.timeout(120_000);

	suiteSetup(function () {
		if (!workspaceDir || fakeBin) {
			this.skip();
		}
	});

	const runLenses = async (uri: vscode.Uri) =>
		((await vscode.commands.executeCommand<vscode.CodeLens[]>('vscode.executeCodeLensProvider', uri)) ?? []).filter(
			(l) => l.command?.command === 'heph.run'
		);
	const lines = async (uri: vscode.Uri) =>
		(await runLenses(uri)).map((l) => [l.range.start.line, l.command!.title] as [number, string]);

	test('lenses from the server, following unsaved edits', async function () {
		const uri = vscode.Uri.file(path.join(workspaceDir!, 'act', 'x.sh'));
		const doc = await vscode.workspace.openTextDocument(uri);
		await vscode.window.showTextDocument(doc);
		const got = await waitFor(() => lines(uri), (l) => l.length >= 3, 90_000);
		if (got.length === 0) {
			// A heph from before attached targets: nothing to test here.
			this.skip();
		}
		assert.deepStrictEqual(got, [
			[0, '$(play) Test file'],
			[1, '$(play) Run test'],
			[3, '$(play) Run test'],
		]);

		// Unsaved: only the buffer the client syncs has the new line.
		const edit = new vscode.WorkspaceEdit();
		edit.insert(uri, new vscode.Position(0, 0), '\n');
		assert.ok(await vscode.workspace.applyEdit(edit));
		const moved = await waitFor(() => lines(uri), (l) => l[1]?.[0] === 2, 30_000);
		assert.deepStrictEqual(moved.map((l) => l[0]), [0, 2, 4]);
		await vscode.commands.executeCommand('workbench.action.files.revert');
	});

	test('a click runs the row through the real heph', async function () {
		const uri = vscode.Uri.file(path.join(workspaceDir!, 'act', 'x.sh'));
		const lenses = await waitFor(() => runLenses(uri), (l) => l.length >= 3, 60_000);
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
