import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

import { Heph, VersionTracker, isConfigFile } from '../../v1/version';

suite('heph version tracking', () => {
	const tracker = (answers: (string | Error)[]) => {
		const changes: string[] = [];
		const errors: unknown[] = [];
		let asked = 0;
		const t = new VersionTracker(
			async (): Promise<Heph> => {
				const a = answers[Math.min(asked++, answers.length - 1)];
				if (a instanceof Error) {
					throw a;
				}
				const [bin, version] = a.split('@');
				return { bin, version };
			},
			(now, before) => changes.push(`${before?.version} ${now.version}`),
			(err) => errors.push(err)
		);
		return { t, changes, errors, asked: () => asked };
	};

	test('the first answer is no change; another version or binary is', async () => {
		const { t, changes } = tracker(['heph@v1', 'heph@v1', 'heph@v2', 'other@v2']);
		for (let i = 0; i < 4; i++) {
			await t.check();
		}
		assert.deepStrictEqual(changes, ['v1 v2', 'v2 v2']);
	});

	test('a failure keeps what is known; the first answer after one at the start is a change', async () => {
		const later = tracker(['heph@v1', new Error('offline'), 'heph@v1']);
		const start = tracker([new Error('bad pin'), 'heph@v1']);
		for (let i = 0; i < 3; i++) {
			await later.t.check();
			await start.t.check();
		}
		assert.deepStrictEqual([later.changes, later.errors.length], [[], 1]);
		assert.deepStrictEqual([start.changes, start.errors.length], [['undefined v1'], 1]);
	});

	test('checks asked for during a check make one more', async () => {
		const { t, changes, asked } = tracker(['heph@v1', 'heph@v2']);
		await Promise.all([t.check(), t.check(), t.check()]);
		assert.strictEqual(asked(), 2);
		assert.deepStrictEqual(changes, ['v1 v2']);
	});

	test('config files', () => {
		for (const f of ['/a/.hephconfig', '/a/.hephconfig2', '/a/ci.hephconfig', '/a/ci.hephconfig2']) {
			assert.ok(isConfigFile(f), f);
		}
		assert.ok(!isConfigFile('/a/hephconfig.yaml'));
	});
});

// The fake heph logs each `tool build-lsp` and `inspect file`, and answers
// `version` from a file.
suite('a new heph version (fake heph)', function () {
	this.timeout(60_000);
	const dir = process.env.HEPH_TEST_WORKSPACE!;
	const lines = (name: string) => {
		const f = path.join(dir, name);
		return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').length : 0;
	};
	const starts = () => lines('lsp-starts.log');
	const inspects = () => lines('inspects.log');
	const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

	async function waitFor(ok: () => boolean): Promise<void> {
		const deadline = Date.now() + 20_000;
		while (!ok() && Date.now() < deadline) {
			await sleep(100);
		}
	}

	async function saveConfig(): Promise<void> {
		const doc = await vscode.workspace.openTextDocument(path.join(dir, '.hephconfig'));
		const edit = new vscode.WorkspaceEdit();
		edit.insert(doc.uri, new vscode.Position(0, 0), '\n');
		await vscode.workspace.applyEdit(edit);
		assert.ok(await doc.save());
	}

	suiteSetup(async function () {
		if (!process.env.HEPH_TEST_FAKE_BIN) {
			this.skip();
		}
		await vscode.extensions.getExtension('hephbuild.heph')!.activate();
		await waitFor(() => starts() > 0);
		const doc = await vscode.workspace.openTextDocument(path.join(dir, 'pay', 'pay_test.go'));
		await vscode.window.showTextDocument(doc);
		await waitFor(() => inspects() > 0);
		await sleep(2000);
	});

	test('restarts the language server once and asks for the rows again; a save without one does not restart', async () => {
		const before = starts();
		await saveConfig();
		await sleep(3000);
		assert.strictEqual(starts(), before, 'same version');

		const inspected = inspects();
		fs.writeFileSync(path.join(dir, 'fake-version'), 'v2.0.0\n');
		await saveConfig();
		await waitFor(() => starts() > before && inspects() > inspected);
		await sleep(3000);
		assert.strictEqual(starts(), before + 1);
		assert.ok(inspects() > inspected);
	});
});
