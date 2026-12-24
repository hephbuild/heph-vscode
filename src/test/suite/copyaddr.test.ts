import * as assert from 'assert';
import * as vscode from 'vscode';

import { isInternal, searchAddresses, targetName } from '../../v1/addrsearch';
import { LABEL_PAD, addressesFromSymbols, lensSpecs, lensTitle, packageLabel, pickItem } from '../../v1/copyaddr';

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

	test('search: internal targets always last, but found', () => {
		assert.deepStrictEqual(search('', '//a:_x', '//a:z', '//a:b'), ['//a:z', '//a:b', '//a:_x']);
		assert.deepStrictEqual(search('gen', '//a:_gen', '//a:run_gen'), ['//a:run_gen', '//a:_gen']);
		assert.deepStrictEqual(search('_gen', '//a:_gen', '//a:run_gen'), ['//a:run_gen', '//a:_gen']);
		// Even behind a match of the package only, and best first among themselves.
		assert.deepStrictEqual(search('pay', '//pay:_x', '//pay:_pay', '//pay:bin'), ['//pay:bin', '//pay:_pay', '//pay:_x']);
	});

	test('picker rows: internal targets are drawn as a (dimmed) description', () => {
		const pub = pickItem({ addr: '//a:x', call: 'f()' });
		assert.deepStrictEqual([pub.label, pub.description, pub.alwaysShow], [`${LABEL_PAD}//a:x`, 'f()', true]);
		const internal = pickItem({ addr: '//a:_x', call: 'f()' });
		assert.deepStrictEqual([internal.label, internal.description, internal.addr], ['', '//a:_x  f()', '//a:_x']);
		assert.strictEqual(pickItem({ addr: '//a:_x' }).description, '//a:_x');
	});
});
