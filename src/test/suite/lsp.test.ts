import * as assert from 'assert';
import * as path from 'path';
import * as vscode from 'vscode';

// Against a real heph only ($HEPH_TEST_BIN): runTest.ts then gives the
// workspace an `app/BUILD` declaring `//app:a` and, through `many()`,
// `//app:x`, `//app:y` and `//app:z`.
const workspaceDir = process.env.HEPH_TEST_WORKSPACE;
const fakeBin = process.env.HEPH_TEST_FAKE_BIN;

async function lensTitles(uri: vscode.Uri): Promise<string[]> {
	const lenses = await vscode.commands.executeCommand<vscode.CodeLens[]>(
		'vscode.executeCodeLensProvider',
		uri
	);
	return lenses.map((l) => l.command?.title ?? '').sort();
}

// The language server starts and evaluates the document asynchronously.
async function waitForLenses(uri: vscode.Uri, want: (titles: string[]) => boolean, timeoutMs: number): Promise<string[]> {
	const deadline = Date.now() + timeoutMs;
	let titles: string[] = [];
	while (Date.now() < deadline) {
		titles = await lensTitles(uri);
		if (want(titles)) {
			return titles;
		}
		await new Promise((resolve) => setTimeout(resolve, 500));
	}
	return titles;
}

suite('v1 language server (real heph)', function () {
	this.timeout(90_000);

	suiteSetup(function () {
		if (!workspaceDir || fakeBin) {
			this.skip();
		}
	});

	test('copy-address lenses on each declaring call, one on-demand lens while paused', async () => {
		const uri = vscode.Uri.file(path.join(workspaceDir!, 'app', 'BUILD'));
		const doc = await vscode.workspace.openTextDocument(uri);
		assert.strictEqual(doc.languageId, 'hephbuild');
		await vscode.window.showTextDocument(doc);

		const titles = await waitForLenses(uri, (t) => t.includes('copy //app:a'), 60_000);
		assert.ok(titles.includes('copy //app:a'), `got [${titles.join(', ')}]`);
		assert.ok(titles.includes('copy address (3 targets)'), `got [${titles.join(', ')}]`);

		// One beside each.
		const count = (start: string) => titles.filter((t) => t.startsWith(start)).length;
		assert.strictEqual(count('$(info) inspect'), count('copy '), `got [${titles.join(', ')}]`);

		await vscode.commands.executeCommand('heph.v1.autoFetch.toggle');
		try {
			const paused = await waitForLenses(uri, (t) => t.length === 1, 10_000);
			assert.deepStrictEqual(paused, ['copy target address… (automatic listing paused)']);
			// The outline and breadcrumbs get nothing from heph either. VS Code
			// caches symbols per document version, so a new version makes it ask.
			const edit = new vscode.WorkspaceEdit();
			edit.insert(uri, new vscode.Position(doc.lineCount, 0), '\n');
			assert.ok(await vscode.workspace.applyEdit(edit));
			const symbols = await vscode.commands.executeCommand<vscode.DocumentSymbol[]>(
				'vscode.executeDocumentSymbolProvider',
				uri
			);
			assert.deepStrictEqual(symbols ?? [], []);
		} finally {
			await vscode.commands.executeCommand('heph.v1.autoFetch.toggle');
		}

		const resumed = await waitForLenses(uri, (t) => t.includes('copy //app:a'), 30_000);
		assert.ok(resumed.includes('copy //app:a'), `got [${resumed.join(', ')}]`);
	});
});
