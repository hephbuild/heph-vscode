import * as assert from 'assert';
import * as vscode from 'vscode';

import { addressesFromSymbols, lensSpecs, lensTitle, packageLabel } from '../../v1/copyaddr';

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
});
