import * as assert from 'assert';
import * as vscode from 'vscode';

import { isInternal, packageLabel, searchAddresses, targetName } from '../../v1/addrsearch';
import {
	PICK_COMMAND, addressesFromSymbols, compactCall, isCallLabel, lensSpecs, lensTitle,
} from '../../v1/copyaddr';
import { parts } from '../../webview/text';
import { MAX_ROWS, PickerView, pickerRows } from '../../v1/pickerview';
import { PackageTargets, QueryRows, queryTitles, rowTitles } from '../../v1/titles';

function sym(
	name: string,
	kind: vscode.SymbolKind,
	line: number,
	detail = '',
	children: vscode.DocumentSymbol[] = []
): vscode.DocumentSymbol {
	const range = new vscode.Range(line, 0, line, 1);
	const s = new vscode.DocumentSymbol(name, detail, kind, range, range);
	s.children = children;
	return s;
}

// The layout heph serves (docs/LSP.md, "Document symbols"): the package's
// targets no call in the file placed, in a `Namespace` at (0,0); a call that
// declared one target as the `Object`; a call that declared several as a
// `Function` over the `Object`s.
const symbols = [
	sym('Listed targets', vscode.SymbolKind.Namespace, 0, '1 targets', [
		sym('//pkg:generated', vscode.SymbolKind.Object, 0),
	]),
	sym('//pkg:bin', vscode.SymbolKind.Object, 2, 'tool("go")'),
	sym('go_library(name = "lib")', vscode.SymbolKind.Function, 4, '2 targets', [
		sym('//pkg:lib', vscode.SymbolKind.Object, 4),
		sym('//pkg:lib_test', vscode.SymbolKind.Object, 4),
	]),
	// A call with no address under it.
	sym('helper()', vscode.SymbolKind.Function, 9),
];

suite('v1 copy target address', () => {
	test('reads addresses from document symbols, as heph lays them out', () => {
		assert.deepStrictEqual(addressesFromSymbols(symbols), [
			{ addr: '//pkg:generated', call: 'Listed targets' },
			{ addr: '//pkg:bin', call: 'tool("go")' },
			{ addr: '//pkg:lib', call: 'go_library(name = "lib")' },
			{ addr: '//pkg:lib_test', call: 'go_library(name = "lib")' },
		]);
	});

	test('a call as heph labels it', () => {
		assert.strictEqual(compactCall('target(\n    name = "a",\n    deps = [\n        ":b",\n    ],\n)'), 'target(name = "a", deps = [":b"])');
		const long = compactCall(`target(name = "${'x'.repeat(80)}")`);
		assert.strictEqual([...long].length, 60);
		assert.ok(long.endsWith('…'));
	});

	test('a symbol detail is the call or the doc title', () => {
		const src = 'target(\n    name = "a",\n    driver = "exec",\n)';
		assert.ok(isCallLabel('target(name = "a", driver = "exec")', src));
		assert.ok(isCallLabel('target(name = "a", dri…', src));
		for (const title of ['Build the app', 'target', 'target(name) explained', 'More…']) {
			assert.ok(!isCallLabel(title, src), title);
		}
		const read = (detail: string, textAt?: () => string) =>
			addressesFromSymbols([sym('//a:a', vscode.SymbolKind.Object, 0, detail)], textAt);
		const call = 'target(name = "a", driver = "exec")';
		assert.deepStrictEqual(read('Build the app', () => src), [{ addr: '//a:a', title: 'Build the app', call }]);
		assert.deepStrictEqual(read(call, () => src), [{ addr: '//a:a', call }]);
		// Without the text (the buffer moved on), by its looks.
		assert.deepStrictEqual(read('Build the app'), [{ addr: '//a:a', title: 'Build the app', call: undefined }]);
		assert.deepStrictEqual(read(call), [{ addr: '//a:a', call }]);
	});

	test('titles of targets that share a call, or that no call placed', () => {
		const child = sym('//a:x', vscode.SymbolKind.Object, 0, 'Run x');
		assert.deepStrictEqual(addressesFromSymbols([sym('many()', vscode.SymbolKind.Function, 0, '1 targets', [child])]), [
			{ addr: '//a:x', title: 'Run x', call: 'many()' },
		]);
	});

	test('titles from heph/packageTargets', () => {
		const answer = PackageTargets.parse({
			package: 'gen/x',
			targets: ['//gen/x:seed', '//gen/x:plain'],
			rows: [
				{ addr: '//gen/x:seed', title: 'Seed the db', doc: 'Takes a minute.', later: 1 },
				// No doc: the title is the name.
				{ addr: '//gen/x:plain', title: 'plain', doc: null },
			],
		});
		assert.deepStrictEqual([...rowTitles(answer.rows!)], [['//gen/x:seed', 'Seed the db']]);
		// An older heph, and rows that cannot be read: the addresses still list.
		const old = { package: 'a', targets: ['//a:x'] };
		assert.strictEqual(PackageTargets.parse(old).rows, undefined);
		assert.deepStrictEqual(PackageTargets.parse({ ...old, rows: [{ addr: 1 }] }).targets, ['//a:x']);
		assert.ok(!PackageTargets.safeParse({ package: 'a', targets: [1] }).success);
	});

	test('titles from heph query', () => {
		const rows = QueryRows.parse([
			{ addr: '//a:x', doc: { title: 'Run x', body: '' } },
			{ addr: '//a:y', doc: null },
			{ addr: '//a:z', doc: { title: '', body: 'b' } },
		]);
		assert.deepStrictEqual([...queryTitles(rows)], [['//a:x', 'Run x']]);
		assert.ok(!QueryRows.safeParse({ error: 1 }).success);
	});

	test('an empty or missing answer lists nothing', () => {
		assert.deepStrictEqual(addressesFromSymbols([]), []);
		assert.deepStrictEqual(addressesFromSymbols(undefined), []);
	});

	test('one lens per top-level symbol holding addresses', () => {
		const specs = lensSpecs(symbols);
		assert.deepStrictEqual(
			specs.map((s) => [s.range.start.line, lensTitle(s.items)]),
			[
				[0, 'copy //pkg:generated'],
				[2, 'copy //pkg:bin'],
				[4, 'copy address (2 targets)'],
			]
		);
	});

	test('package labels', () => {
		assert.strictEqual(packageLabel('a/b'), '//a/b');
		assert.strictEqual(packageLabel(''), '//');
		assert.strictEqual(packageLabel('//a/b'), '//a/b');
	});

	const search = (query: string, ...addrs: string[]) =>
		searchAddresses(addrs.map((addr) => ({ addr })), query).map((i) => i.addr);

	test('target names, and which are internal', () => {
		assert.strictEqual(targetName('//a/b:name@k=v:w'), 'name');
		assert.strictEqual(targetName('//@heph/bin:dlv'), 'dlv');
		assert.ok(isInternal('//a:_gen@os=linux'));
		assert.ok(!isInternal('//_a:gen_'));
	});

	test('search: every term, in any order, pieces of words', () => {
		const all = ['//go/pay:go_lib_test', '//go/pay:goLibrary', '//go/pay:bin'];
		assert.deepStrictEqual(search('test lib', ...all), ['//go/pay:go_lib_test']);
		assert.deepStrictEqual(search('GOLIB', ...all), ['//go/pay:goLibrary', '//go/pay:go_lib_test']);
		assert.deepStrictEqual(search('glt', ...all), ['//go/pay:go_lib_test']);
		assert.deepStrictEqual(search('//go/pay:bin', ...all), ['//go/pay:bin']);
		assert.deepStrictEqual(search('olt', ...all), []);
		assert.deepStrictEqual(search('lib nope', ...all), []);
	});

	test('search: words run together or apart, the longest pieces first', () => {
		const pkg = '//services/payments';
		const all = [
			`${pkg}:deploy_dev_dev-us-east5_dev1`,
			`${pkg}:deploy_dev_dev-us-central1_dev15`,
			`${pkg}:deploy_dev_dev-us-central1_dev5`,
		];
		assert.deepStrictEqual(search('deploydev5', ...all), [all[2], all[0]]);
		assert.deepStrictEqual(search('deploy dev5', ...all), [all[2], all[0]]);
		assert.deepStrictEqual(search('dev5 deploy', ...all), [all[2], all[0]]);
	});

	test('search: the name counts more than the package, which all share', () => {
		assert.deepStrictEqual(
			search('pay', '//pay:bin', '//pay:repay', '//pay:run_pay', '//pay:pay_test', '//pay:pay'),
			['//pay:pay', '//pay:pay_test', '//pay:run_pay', '//pay:repay', '//pay:bin']
		);
	});

	test('search: package segments in order, words within a segment in any', () => {
		const addr = '//mgmt/go/cmd/stock-api:deploy_us_dev5';
		for (const q of [
			'mgmt cmd deploy', 'mgmt dev5 deploy', 'api stock dev5', 'go stock', 'cmd/stock', 'mgmt/stock:dev5',
			':dev5 deploy', 'deploydev5', 'dev5deploy', 'stock:', 'stock/', 'cmd/ stock', 'mgmt/deploy', addr, '//mgmt/go/cmd/stock-api:dep',
		]) {
			assert.deepStrictEqual(search(q, addr), [addr], q);
		}
		for (const q of ['deploy mgmt', 'cmd go', 'stock mgmt', 'stock/api', 'deploy:dev5', ':stock', 'cmd:go', 'deploy/', 'dev5:', 'cmd / go', 'stock/mgmt']) {
			assert.deepStrictEqual(search(q, addr), [], q);
		}
		// The call repeats the name: it is no way around the order.
		assert.deepStrictEqual(searchAddresses([{ addr: '//a/b:x', call: 't(name = "x")' }], 'x a'), []);
	});

	test('search: root package and arguments', () => {
		assert.deepStrictEqual(search('bin', '//:bin'), ['//:bin']);
		assert.deepStrictEqual(search('bin linux', '//a:bin@os=linux', '//a:bin@os=mac'), ['//a:bin@os=linux']);
		assert.deepStrictEqual(search('//a:b@f=//c:d', '//a:b@f=//c:d'), ['//a:b@f=//c:d']);
	});

	test('search: the declaring call matches too', () => {
		const items = [{ addr: '//a:x', call: 'go_library(name = "x")' }, { addr: '//a:y', call: 'tool("y")' }];
		assert.deepStrictEqual(searchAddresses(items, 'go_library'), [items[0]]);
	});

	test('search: the doc title matches, behind the address and before the call', () => {
		const items = [
			{ addr: '//a:x', call: 'greet()' },
			{ addr: '//a:y', title: 'Greet the user' },
			{ addr: '//greet:z' },
			{ addr: '//a:greet' },
		];
		assert.deepStrictEqual(searchAddresses(items, 'greet').map((i) => i.addr), ['//a:greet', '//greet:z', '//a:y', '//a:x']);
		assert.deepStrictEqual(searchAddresses(items, 'user y').map((i) => i.addr), ['//a:y']);
		assert.deepStrictEqual(searchAddresses(items, ':user'), []);
	});

	test('search: internal targets always last, but found', () => {
		assert.deepStrictEqual(search('', '//a:_x', '//a:z', '//a:b'), ['//a:z', '//a:b', '//a:_x']);
		assert.deepStrictEqual(search('gen', '//a:_gen', '//a:run_gen'), ['//a:run_gen', '//a:_gen']);
		assert.deepStrictEqual(search('_gen', '//a:_gen', '//a:run_gen'), ['//a:run_gen', '//a:_gen']);
		// Even behind a match of the package only, and best first among themselves.
		assert.deepStrictEqual(search('pay', '//pay:_x', '//pay:_pay', '//pay:bin'), ['//pay:bin', '//pay:_pay', '//pay:_x']);
	});

	test('picker rows: where targets come from, in short, once per run of the same', () => {
		const call = 'gen_std_deploy_helm(image_name = "x", image_bu…';
		const rows = pickerRows([
			{ addr: '//a:v' }, { addr: '//a:w', call }, { addr: '//a:_x', title: 'Gen', call }, { addr: '//a:y', call: 'other targets' }, { addr: '//a:z' },
		]);
		assert.deepStrictEqual(rows.map((r) => r.source?.label), [undefined, 'gen_std_deploy_helm', undefined, 'other targets', undefined]);
		assert.strictEqual(rows[1].source?.full, call);
		assert.deepStrictEqual(rows.map((r) => r.internal), [false, false, true, false, false]);
		assert.strictEqual(rows[2].title, 'Gen');
	});

	test('page text: marks what the search matched, breaks after punctuation', () => {
		const show = (text: string, query: string) =>
			parts(text, query).map((p) => (p.marked ? `[${p.text}]` : p.text) + (p.breaks ? '|' : '')).join('');
		assert.strictEqual(show('//a/b:deploy_dev5', 'DEP dev5'), '//|a/|b:|[dep]loy_|[dev5]');
		assert.strictEqual(show('Run it: now', ''), 'Run it:| now');
		assert.strictEqual(show('', 'x'), '');
	});

	// The page's side of the messages, without a page.
	function fakePanel() {
		const received = new vscode.EventEmitter<unknown>();
		const viewState = new vscode.EventEmitter<void>();
		const disposed = new vscode.EventEmitter<void>();
		const posted: { query: string; rows: { addr: string }[]; hidden: number; busy: boolean }[] = [];
		const panel = {
			title: '',
			visible: true,
			webview: { onDidReceiveMessage: received.event, postMessage: async (m: never) => posted.push(m) },
			onDidChangeViewState: viewState.event,
			onDidDispose: disposed.event,
			dispose: () => disposed.fire(),
		};
		const view = new PickerView(panel as unknown as vscode.WebviewPanel, { title: 't', placeholder: 'p', busy: true, items: [] });
		const picked: { addr: string; inspect: boolean }[] = [];
		let closed = 0;
		view.onDidPick((p) => picked.push(p));
		view.onDidClose(() => closed++);
		return { view, panel, posted, picked, viewState, send: (m: unknown) => received.fire(m), closed: () => closed };
	}

	test('picker: sends nothing before the page listens, then the matches of each query', () => {
		const p = fakePanel();
		p.view.update({ items: [{ addr: '//a:x' }, { addr: '//a:y' }], busy: false });
		assert.strictEqual(p.posted.length, 0);
		p.send({ type: 'ready' });
		assert.deepStrictEqual(p.posted.at(-1)?.rows.map((r) => r.addr), ['//a:x', '//a:y']);
		p.send({ type: 'query', query: ':y' });
		assert.deepStrictEqual(p.posted.at(-1)?.rows.map((r) => r.addr), ['//a:y']);
		// Titles that come later keep the search.
		p.view.update({ items: [{ addr: '//a:x' }, { addr: '//a:y', title: 'Y' }] });
		assert.deepStrictEqual([p.posted.at(-1)?.query, p.posted.at(-1)?.rows.length], [':y', 1]);
	});

	test('picker: sends a long list in part, and says how much is left', () => {
		const p = fakePanel();
		p.view.update({ items: Array.from({ length: MAX_ROWS + 7 }, (_, i) => ({ addr: `//a:t${i}` })) });
		p.send({ type: 'ready' });
		assert.deepStrictEqual([p.posted[0].rows.length, p.posted[0].hidden], [MAX_ROWS, 7]);
	});

	test('picker: picks the selected row, or the best match when the query excludes it', () => {
		const p = fakePanel();
		p.view.update({ items: [{ addr: '//a:x' }, { addr: '//a:y' }] });
		p.send({ type: 'pick', query: '', addr: '//a:y', inspect: true });
		p.send({ type: 'pick', query: ':y', addr: '//a:x', inspect: false });
		p.send({ type: 'pick', query: 'nothing', addr: '//a:x', inspect: false });
		p.send({ type: 'pick' });
		assert.deepStrictEqual(p.picked, [{ addr: '//a:y', inspect: true }, { addr: '//a:y', inspect: false }]);
	});

	test('picker: closes on Escape and when another tab covers it, once', () => {
		const p = fakePanel();
		p.send({ type: 'close' });
		p.view.dispose();
		p.view.update({ busy: false });
		assert.strictEqual(p.closed(), 1);

		const q = fakePanel();
		q.panel.visible = false;
		q.viewState.fire();
		assert.strictEqual(q.closed(), 1);
	});

	test('picker: one tab at a time, gone when closed', async function () {
		this.timeout(20_000);
		const tabs = () =>
			vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((t) => t.input instanceof vscode.TabInputWebview);
		// The tabs lag behind the panels: a replaced one is listed for a while.
		const until = async (what: string, done: () => boolean) => {
			for (let i = 0; i < 100 && !done(); i++) {
				await new Promise((r) => setTimeout(r, 50));
			}
			assert.ok(done(), what);
		};
		await until('no tab at first', () => tabs().length === 0);
		const items = [{ addr: '//a:x' }, { addr: '//a:y' }];
		const first = vscode.commands.executeCommand(PICK_COMMAND, items);
		await until('a first tab', () => tabs().length === 1);
		const [old] = tabs();
		const second = vscode.commands.executeCommand(PICK_COMMAND, items);
		await first;
		await until('a second tab instead', () => tabs().length === 1 && tabs()[0] !== old);
		await vscode.window.tabGroups.close(tabs());
		await second;
		await until('no tab left', () => tabs().length === 0);
	});
});
