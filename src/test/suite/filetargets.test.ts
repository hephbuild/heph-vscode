import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

import { HephActivity } from '../../v1/activity';
import { FileTargetsStore } from '../../v1/filetargets';
import { HephLanguageClient } from '../../v1/lsp';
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

suite('v1 rows while the language server starts', () => {
	// The server is there only once `start` is called; the CLI, asked too
	// early, would log the path to inspects.log.
	const setup = () => {
		const none = new vscode.EventEmitter<never>().event;
		let start!: () => void;
		let client: object | undefined;
		const settled = new Promise<void>((resolve) => {
			start = () => {
				client = {
					code2ProtocolConverter: { asUri: String },
					sendRequest: async () => ({ rows: [], skipped: [] }),
				};
				resolve();
			};
		});
		const lsp = {
			onDidStart: none,
			onDidRefreshLenses: none,
			settled: () => settled,
			runningClient: () => client,
			requestClient: () => {
				if (!client) {
					throw new Error('not running');
				}
				return client;
			},
		} as unknown as HephLanguageClient;
		const activity = {
			paused: false,
			track: (_: string, opts: { token: vscode.CancellationToken }, run: (t: vscode.CancellationToken) => unknown) => run(opts.token),
		} as unknown as HephActivity;
		const output = { appendLine: () => undefined } as unknown as vscode.OutputChannel;
		return { store: new FileTargetsStore(lsp, activity, output), start };
	};
	const open = () => vscode.workspace.openTextDocument(path.join(workspaceDir!, '.hephconfig'));
	const inspects = () => {
		const log = path.join(workspaceDir!, 'inspects.log');
		return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter((l) => l === '.hephconfig').length : 0;
	};

	test('are asked of the server once it runs, not of the CLI', async () => {
		const doc = await open();
		// The extension's own store may ask the fake's CLI about the file.
		await new Promise((resolve) => setTimeout(resolve, 500));
		const before = inspects();
		const { store, start } = setup();
		let done = false;
		const rows = store.get(doc, { auto: true }).then((r) => {
			done = true;
			return r;
		});
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.strictEqual(done, false, 'waits for the start');
		start();
		assert.deepStrictEqual((await rows)?.rows, []);
		assert.strictEqual(inspects(), before);
		store.dispose();
	});

	test('are not asked for at all when dropped before it runs', async () => {
		const doc = await open();
		const { store, start } = setup();
		const rows = store.get(doc, { auto: true });
		store.invalidate();
		start();
		assert.strictEqual(await rows, undefined);
		store.dispose();
	});
});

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

	test('a reused run terminal shows which row runs, the clear before it notwithstanding', async function () {
		if (process.platform === 'win32') {
			this.skip();
		}
		await run(rows[1]);
		assert.strictEqual(await run(rows[0]), 0);
		await vscode.commands.executeCommand('workbench.action.terminal.focus');
		await vscode.commands.executeCommand('workbench.action.terminal.selectAll');
		await vscode.commands.executeCommand('workbench.action.terminal.copySelection');
		const text = await vscode.env.clipboard.readText();
		assert.ok(text.includes(`▶ ${rows[0].title}  ${rows[0].addr}`), text);
		assert.ok(text.includes(`$ ${fakeBin} run --force //pay:test`), text);
		assert.ok(!text.includes(rows[1].addr), 'the previous run was cleared');
	});

	test('a debug row: the prepare step, then the same ports and invocation in the run; a run that never listens is retried, then ends', async () => {
		fs.rmSync(log(), { force: true });
		assert.strictEqual(await run(rows[2]), 0);
		const lines = runs();
		assert.strictEqual(lines.length, 6, lines.join('\n'));
		const m = /^run \/\/pay:test_debug@test=TestA (--endpoint debug=\d+ --invocation vsc-[0-9a-f]{16})( --prepare --json| --json-out \S+)$/;
		const flags = new Set<string | undefined>();
		for (let i = 0; i < lines.length; i += 2) {
			const [prepare, started] = [lines[i], lines[i + 1]];
			assert.strictEqual(m.exec(prepare)?.[2], ' --prepare --json', prepare);
			assert.match(m.exec(started)?.[2] ?? '', /^ --json-out \S+vsc-[0-9a-f]{16}\.json$/, started);
			assert.strictEqual(m.exec(started)?.[1], m.exec(prepare)?.[1], 'the run reuses the prepared ports and invocation');
			flags.add(m.exec(started)?.[1]);
		}
		assert.strictEqual(flags.size, 3, 'each try has its own invocation ID');
	});

	// What the run's `--json-out` file says decides a retry (the endpoints
	// spec's client rules).
	const debugRow = (addr: string) => ({ ...rows[2], addr, argv: [fakeBin, 'run', addr] });
	test('a debug run whose ID is in use is retried with a fresh one', async () => {
		fs.rmSync(log(), { force: true });
		assert.strictEqual(await run(debugRow('//pay:test_debug@test=INUSE')), 1);
		const ids = runs().filter((l) => !l.endsWith('--prepare --json')).map((l) => /--invocation (\S+)/.exec(l)?.[1]);
		assert.strictEqual(runs().length, 6, runs().join('\n'));
		assert.strictEqual(new Set(ids).size, 3);
	});

	test('a debug run where heph fails before the entrypoint, or refuses the command line, is not retried', async () => {
		for (const addr of ['//pay:test_debug@test=EARLY', '//pay:test_debug@test=OLDHEPH']) {
			fs.rmSync(log(), { force: true });
			assert.notStrictEqual(await run(debugRow(addr)), 0);
			assert.strictEqual(runs().length, 2, runs().join('\n'));
		}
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
		const all = await vscode.commands.executeCommand<vscode.CodeLens[]>('vscode.executeCodeLensProvider', uri);
		assert.deepStrictEqual(
			all.map((l) => [l.range.start.line, l.command!.title]),
			got.flatMap(([line, title]) => [[line, title], [line, '$(info) inspect']]),
			'an inspect lens after each'
		);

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

	// Each lens family has its own switch, read live.
	test('the lens settings hide the run lenses and the copy-address lenses, and bring them back', async function () {
		const allLenses = async (uri: vscode.Uri) =>
			(await vscode.commands.executeCommand<vscode.CodeLens[]>('vscode.executeCodeLensProvider', uri)) ?? [];
		const copyLenses = async (uri: vscode.Uri) =>
			(await allLenses(uri)).filter((l) => /^heph\.v1\.(copyAddress|pickAddress)$/.test(l.command?.command ?? ''));
		const sh = vscode.Uri.file(path.join(workspaceDir!, 'act', 'x.sh'));
		const build = vscode.Uri.file(path.join(workspaceDir!, 'act', 'BUILD'));
		await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(sh));
		if ((await waitFor(() => runLenses(sh), (l) => l.length >= 3, 60_000)).length < 3) {
			this.skip();
		}
		await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(build));
		assert.ok((await waitFor(() => copyLenses(build), (l) => l.length >= 1, 60_000)).length >= 1, 'copy-address lenses');

		const config = vscode.workspace.getConfiguration('heph.v1');
		try {
			await config.update('actions.codelens', false, vscode.ConfigurationTarget.Global);
			assert.deepStrictEqual(await waitFor(() => runLenses(sh), (l) => l.length === 0, 30_000), []);
			assert.ok((await copyLenses(build)).length >= 1, 'only the run lenses are hidden');
			await config.update('copyAddr.codelens', false, vscode.ConfigurationTarget.Global);
			assert.deepStrictEqual(await waitFor(() => copyLenses(build), (l) => l.length === 0, 30_000), []);
		} finally {
			await config.update('actions.codelens', undefined, vscode.ConfigurationTarget.Global);
			await config.update('copyAddr.codelens', undefined, vscode.ConfigurationTarget.Global);
		}
		assert.ok((await waitFor(() => runLenses(sh), (l) => l.length >= 3, 30_000)).length >= 3, 'run lenses back');
		assert.ok((await waitFor(() => copyLenses(build), (l) => l.length >= 1, 30_000)).length >= 1, 'copy lenses back');
	});

	// The whole endpoints flow on `js/app.js` (runTest.ts): the prepare step,
	// the run in the invocation sandbox, the wait, js-debug's attach. The
	// breakpoint is set on the workspace file and node runs the sandbox's copy,
	// so stopping at it, reported at the workspace path, proves the prepared
	// source map reached the attach.
	test('a Debug click attaches to the real run and stops at a breakpoint in the workspace file', async function () {
		const uri = vscode.Uri.file(path.join(workspaceDir!, 'js', 'app.js'));
		await debugStops(this, uri, 0, '$(debug-alt) Debug script', 2);
	});

	// The same through plugin-go's `test_debug` and delve, with the Go
	// extension: the binary names its files relative to the workspace
	// (`-trimpath`), so this checks the `relative` source map entry.
	test('a Go test: Debug test attaches delve and stops at a breakpoint in the test', async function () {
		if (!process.env.HEPH_TEST_GO) {
			this.skip();
		}
		this.timeout(300_000);
		const uri = vscode.Uri.file(path.join(workspaceDir!, 'gopay', 'pay_test.go'));
		await debugStops(this, uri, 4, '$(debug-alt) Debug test', 6);
	});

	// Opens `uri`, clicks the lens titled `title` on 0-based `lensLine`, and
	// expects the debugger to stop at the breakpoint set on 1-based `bpLine`
	// of `uri`, reported at that path, then the run to exit 0.
	async function debugStops(ctx: Mocha.Context, uri: vscode.Uri, lensLine: number, title: string, bpLine: number) {
		await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri));
		const find = async () => (await runLenses(uri)).filter((l) => l.range.start.line === lensLine && l.command!.title === title);
		const lenses = await waitFor(find, (l) => l.length >= 1, 120_000);
		if (lenses.length < 1) {
			ctx.skip();
		}
		const lens = lenses[0];

		const bp = new vscode.SourceBreakpoint(new vscode.Location(uri, new vscode.Position(bpLine - 1, 0)));
		vscode.debug.addBreakpoints([bp]);
		const stops: { reason?: string; path?: string; line?: number }[] = [];
		let reason: string | undefined;
		const tracker = vscode.debug.registerDebugAdapterTrackerFactory('*', {
			createDebugAdapterTracker: (session) => ({
				onError: (e) => console.log(`debug adapter error (${session.type}): ${e.message}`),
				onDidSendMessage: (m) => {
					if (process.env.HEPH_TEST_DAP_LOG && (m.type === 'event' || !m.success)) {
						console.log(`dap ${session.type}: ${JSON.stringify(m).slice(0, 400)}`);
					}
					if (m.type === 'response' && m.command === 'stackTrace' && m.success) {
						const top = m.body?.stackFrames?.[0];
						stops.push({ reason, path: top?.source?.path, line: top?.line });
					}
					if (m.type === 'event' && m.event === 'stopped') {
						reason = m.body?.reason;
						// Ask for the stack, then let it finish.
						void session
							.customRequest('stackTrace', { threadId: m.body.threadId })
							.then(() => session.customRequest('continue', { threadId: m.body.threadId }));
					}
				},
			}),
		});
		try {
			const code = await vscode.commands.executeCommand(lens.command!.command, ...(lens.command!.arguments ?? []));
			assert.ok(
				stops.some((s) => s.reason === 'breakpoint' && s.path === uri.fsPath && s.line === bpLine),
				`stopped at ${JSON.stringify(stops)}, not ${uri.fsPath}:${bpLine}`
			);
			assert.strictEqual(code, 0);
		} finally {
			tracker.dispose();
			vscode.debug.removeBreakpoints([bp]);
		}
	}
});
