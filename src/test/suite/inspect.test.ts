import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const yaml: { load(text: string): unknown } = require('js-yaml');

import {
	answerText, elapsed, errorText, inspectLens, inspectUri, parseInspectUri, parseInspected, parseTargets, partialList,
} from '../../v1/inspect';
import { inspectLenses } from '../../v1/lsp';
import { addressLinks, renderValue, untag } from '../../v1/render';

suite('v1 rendering JSON', () => {
	const lines = (v: unknown) => renderValue(v).trimEnd().split('\n');

	test('type wrappers go, wrappers that say something stay', () => {
		assert.deepStrictEqual(
			untag({ run: { List: [{ String: 'a' }, { Uint: 4 }] }, env: { Map: { Map: { String: 'x' } } }, out: { FilePath: 'a/b' } }),
			{ run: ['a', 4], env: { Map: 'x' }, out: { FilePath: 'a/b' } }
		);
		// Not the type it names.
		assert.deepStrictEqual(untag({ String: 4 }), { String: 4 });
	});

	test('a spec as heph prints it', () => {
		assert.deepStrictEqual(
			lines({
				spec: {
					addr: '//app:bin', driver: 'bash',
					config: { deps: { Map: { in: { String: ':gen' } } }, run: { List: [{ String: 'cat $SRC_IN > $OUT' }] } },
					labels: [], transitive: { tools: [], env: {} }, approval: { required: false, notice: [] },
				},
				doc: { title: 'Build the app', body: '' }, params: {}, attach: [],
			}),
			[
				'spec:',
				'  addr: //app:bin',
				'  driver: bash',
				'  config:',
				'    deps: {in: ":gen"}',
				'    run:',
				'      - cat $SRC_IN > $OUT',
				'  approval: {required: false}  # empty: notice',
				'  # empty: labels, transitive',
				'doc: {title: Build the app}  # empty: body',
				'# empty: params, attach',
			]
		);
	});

	test('alike rows line up; scripts keep their lines', () => {
		assert.deepStrictEqual(lines([{ ref: '//a:b', n: 1, x: null }, { ref: '//a:long', n: 2, x: null }]), [
			'- {ref: //a:b,    n: 1}',
			'- {ref: //a:long, n: 2}',
			'# empty: x',
		]);
		assert.deepStrictEqual(lines({ run: 'set -e\n\nmake' }), ['run: |-', '  set -e', '', '  make']);
	});

	test('is YAML for the same value', () => {
		const strings = [
			'yes', 'null', '1.27.0', '0x10', '-', '- a', '? b', ':c', 'a: b', 'a #b', '#c', '*x', '&y', '!z', '@w', '`v`', '%u', 'a:', ' a', 'a ',
			'a\tb', '\u001b[0m', '\u007f', '\u2028', '---', '...', '<<', '=', '{a}', '[a', 'a,b', "it's", '"q"', '\\n', '2026-12-24', '.5', '.inf',
			'\n', 'a\n', 'a\n\n', '\n  a\n b', '  a\nb', 'a\r\nb', 'a\n  \nb', 'é…', 'dep|in|0', '//a:b@c=d,e=f', '//a:b',
		];
		const value = {
			strings,
			nested: strings.map((s) => ({ s, list: [s, { [s || 'k']: s, deep: [[s]] }] })),
			keys: Object.fromEntries(strings.map((s) => [s, 1])),
			rows: strings.filter(Boolean).map((s) => ({ s, n: 0, ok: false })),
			long: { a: 'x'.repeat(200), b: [`y`.repeat(200)] },
		};
		assert.deepStrictEqual(yaml.load(renderValue(value)), value);
		for (const v of ['', 'a\nb', 3, null, [], {}, [[]], [{}]]) {
			assert.deepStrictEqual(yaml.load(renderValue(v)), v, JSON.stringify(v));
		}
	});

	test('addresses in it', () => {
		const found = (t: string) => addressLinks(t).map((l) => l.addr);
		assert.deepStrictEqual(found('- {ref: //app:gen|out, x: 1}'), ['//app:gen']);
		assert.deepStrictEqual(found('dlv: //@heph/bin:dlv'), ['//@heph/bin:dlv']);
		assert.deepStrictEqual(found('"//a:b@c=d,e=f"'), ['//a:b@c=d,e=f']);
		assert.deepStrictEqual(found('"ref": "//a:b|out"'), ['//a:b']);
		assert.deepStrictEqual(found('run heph run //a:b, then'), ['//a:b']);
		assert.deepStrictEqual(found('https://example.com:80/x // note: this'), []);
	});
});

suite('v1 inspect documents', function () {
	this.timeout(60_000);

	const ws = process.env.HEPH_TEST_WORKSPACE!;
	const fake = process.env.HEPH_TEST_FAKE_BIN;
	const what = (addr: string, section = 'spec', raw = false) => ({ addr, section, raw, cwd: vscode.workspace.workspaceFolders![0].uri.fsPath });
	const open = async (args: object) => {
		await vscode.commands.executeCommand('heph.v1.inspect.open', args);
		return answered();
	};
	// The active document, once heph has answered.
	const answered = async () => {
		const doc = vscode.window.activeTextEditor!.document;
		const deadline = Date.now() + 30_000;
		while (doc.getText().startsWith('# Running') && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		return doc;
	};
	const asks = () => fs.readFileSync(path.join(ws, 'asks.log'), 'utf8').trim().split('\n');

	suiteSetup(() => vscode.extensions.getExtension('hephbuild.heph')!.activate());
	teardown(() => vscode.commands.executeCommand('workbench.action.closeAllEditors'));

	test('their URIs, and what is refused', () => {
		const w = what('//a/b:c@f=//d:e', 'def', true);
		assert.deepStrictEqual(parseInspectUri(vscode.Uri.parse(inspectUri(w).toString())), w);
		assert.strictEqual(inspectUri(w).path, '/a/b/c@f=__d:e.def.json');
		assert.strictEqual(inspectUri(what('//:c')).path, '/c.spec.yaml');
		const quoted = what('//a:t@test="adds \\"two\\" numbers",x=1');
		assert.deepStrictEqual(parseInspectUri(vscode.Uri.parse(inspectUri(quoted).toString())), quoted);
		for (const bad of [what('--help'), what('//a:b c'), what('//a:t@test="a b'), what('//a:b', 'outputs'), { ...what('//a:b'), cwd: '/' }, null]) {
			assert.strictEqual(parseInspected(bad), undefined, JSON.stringify(bad));
		}
	});

	test('what is shown for an error, for no JSON and for nothing', () => {
		assert.strictEqual(errorText('heph x', 'exited 1', 'heph: session a (b)\nerror: no\n'), '# heph x exited 1\n#\n# error: no\n');
		assert.match(answerText('heph x', 'hello\n', new Date()).readable, /did not print JSON:\nhello\n$/);
		assert.match(answerText('heph x', '[]', new Date()).readable, /\n\[\] {2}# none\n$/);
	});

	test('a list heph could not complete', () => {
		assert.deepStrictEqual(partialList('[\n{"addr":"//p:a"},\n{"addr":"//p:b"}'), [{ addr: '//p:a' }, { addr: '//p:b' }]);
		for (const none of ['', '[', '[]', 'null', '{"a":1}', 'oops']) {
			assert.strictEqual(partialList(none), undefined, none);
		}
	});

	test('a section, its lenses, links and raw JSON', async function () {
		if (!fake) {
			this.skip();
		}
		const doc = await open(what('//pay:bin'));
		assert.strictEqual(doc.languageId, 'yaml');
		assert.match(doc.getText(), /^# heph inspect spec \/\/pay:bin · .*\nspec:\n {2}addr: \/\/pay:bin\n {2}config:\n {4}deps: \{in: \/\/pay:gen\}\n/);

		const lenses = await vscode.commands.executeCommand<vscode.CodeLens[]>('vscode.executeCodeLensProvider', doc.uri);
		assert.deepStrictEqual(lenses.map((l) => l.command?.title), ['[spec]', 'def', 'deps', 'revdeps', '$(refresh) refresh', 'raw JSON']);
		const links = await vscode.commands.executeCommand<vscode.DocumentLink[]>('vscode.executeLinkProvider', doc.uri);
		assert.deepStrictEqual(links.map((l) => doc.getText(l.range)), ['//pay:gen']);

		const before = asks().length;
		const raw = lenses[5].command!;
		await vscode.commands.executeCommand(raw.command, ...raw.arguments!);
		const json = vscode.window.activeTextEditor!.document;
		assert.strictEqual(json.languageId, 'json');
		assert.strictEqual(JSON.parse(json.getText()).spec.addr, '//pay:bin');
		assert.strictEqual(asks().length, before, 'the raw JSON is the answer already there');

		const def = lenses[1].command!;
		await vscode.commands.executeCommand(def.command, ...def.arguments!);
		assert.match((await answered()).getText(), /inputs:\n {2}- \{ref: \/\/pay:gen\|out, hashed: true\}/);
		assert.strictEqual(asks().at(-1), 'inspect def //pay:bin --no-tui');
	});

	test('a failure is what the document says; a slow answer follows', async function () {
		if (!fake) {
			this.skip();
		}
		assert.strictEqual(
			(await open(what('//pay:MISSING', 'deps'))).getText(),
			'# heph inspect deps //pay:MISSING --json exited 1\n#\n# error: no target in package\n'
		);
		await vscode.commands.executeCommand('heph.v1.inspect.open', what('//pay:SLOW'));
		assert.match(vscode.window.activeTextEditor!.document.getText(), /^# Running heph inspect spec \/\/pay:SLOW/);
		assert.match((await answered()).getText(), /addr: \/\/pay:SLOW/);
	});

	test('a running command shows, and can be cancelled', async function () {
		if (!fake) {
			this.skip();
		}
		await vscode.commands.executeCommand('heph.v1.inspect.open', what('//pay:STUCK', 'revdeps'));
		const doc = vscode.window.activeTextEditor!.document;
		const lenses = async () =>
			(await vscode.commands.executeCommand<vscode.CodeLens[]>('vscode.executeCodeLensProvider', doc.uri)).map((l) => l.command!);
		const running = await lenses();
		assert.deepStrictEqual(running.map((c) => c.title).slice(4), ['$(sync~spin) running', '$(circle-slash) cancel']);
		// Past the notification's delay, so that one is up and has to go.
		await new Promise((resolve) => setTimeout(resolve, 1500));
		await vscode.commands.executeCommand(running[5].command, ...running[5].arguments!);
		assert.strictEqual((await answered()).getText(), '# heph inspect revdeps //pay:STUCK --json was cancelled\n');
		assert.deepStrictEqual((await lenses()).map((c) => c.title).slice(4), ['$(refresh) refresh', 'raw JSON']);
	});

	const lensesOf = (args: [number, object][]) =>
		args.map(([line, row]) => new vscode.CodeLens(new vscode.Range(line, 0, line, 1), { title: '', command: 'heph.run', arguments: [row] }));

	test('beside the run lenses: one inspect lens per line, for what they run', () => {
		const row = (addr: string, title: string) => ({ addr, title, at: { kind: 'line', line: 1, end_line: null, symbol: null }, argv: ['heph', 'run', addr], cwd: '/' });
		const uri = vscode.Uri.file('/w/x_test.go');
		const other = new vscode.CodeLens(new vscode.Range(5, 0, 5, 1), { title: 'x', command: 'other' });
		const run = lensesOf([[2, row('//a:run', 'Run test')], [2, row('//a:debug', 'Debug test')], [4, row('//a:run', 'Run test')]]);
		const got = inspectLenses([...run, other], uri);
		assert.deepStrictEqual(got.map((l) => [l.range.start.line, l.command!.arguments![0]]), [
			[2, { uri: uri.toString(), items: [{ addr: '//a:run', title: 'Run test' }, { addr: '//a:debug', title: 'Debug test' }] }],
			[4, { uri: uri.toString(), items: [{ addr: '//a:run', title: 'Run test' }] }],
		]);
		assert.strictEqual(parseTargets({ uri: 'x', items: [] }), undefined);
	});

	test('from a lens and from the code at the cursor: one target opens, several are picked from', async function () {
		if (!fake) {
			this.skip();
		}
		const uri = vscode.Uri.file(path.join(ws, 'pay', 'pay_test.go'));
		const lens = inspectLens(new vscode.Range(0, 0, 0, 0), [{ addr: '//pay:one' }], uri).command!;
		await vscode.commands.executeCommand(lens.command, ...lens.arguments!);
		assert.match((await answered()).getText(), /addr: \/\/pay:one/);

		const editor = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri));
		editor.selection = new vscode.Selection(6, 0, 6, 0);
		await vscode.commands.executeCommand('heph.v1.actions.inspect');
		assert.match((await answered()).getText(), /addr: .*\/\/pay:test_run@test=TestFAIL/);

		// TestA has a run and a debug target.
		const back = await vscode.window.showTextDocument(editor.document);
		back.selection = new vscode.Selection(2, 0, 2, 0);
		const picking = vscode.commands.executeCommand('heph.v1.actions.inspect');
		const tab = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs).find((t) => t.input instanceof vscode.TabInputWebview);
		for (let i = 0; i < 100 && !tab(); i++) {
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		assert.strictEqual(tab()?.label, 'heph: inspect target');
		await vscode.window.tabGroups.close(tab()!);
		await picking;
	});

	test('elapsed time', () => {
		assert.deepStrictEqual([1999, 60_000, 125_000].map(elapsed), ['1 s', '1 min 0 s', '2 min 5 s']);
	});

	test('a real heph answers every section', async function () {
		if (fake) {
			this.skip();
		}
		for (const section of ['spec', 'def', 'deps', 'revdeps']) {
			const doc = await open(what('//act:t', section));
			// The workspace has targets that do not resolve, so heph cannot
			// tell all that depends on this one, and nothing it can does.
			if (section === 'revdeps') {
				assert.match(doc.getText(), /exited 1\n#\n# .*incomplete/);
			} else {
				assert.doesNotMatch(doc.getText(), /exited|failed|did not print/, doc.getText());
			}
		}
	});
});
