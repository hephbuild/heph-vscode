import * as assert from 'assert';
import * as vscode from 'vscode';

import { MAINLINE_ID, mustStandDown, NIGHTLY_ID } from '../../nightly';

suite('nightly beside mainline', () => {
	test('only the nightly stands down, and only for an enabled mainline', () => {
		const both = () => true;
		const none = () => false;
		assert.strictEqual(mustStandDown(NIGHTLY_ID, both), true);
		assert.strictEqual(mustStandDown('HephBuild.heph-nightly', both), true);
		assert.strictEqual(mustStandDown(NIGHTLY_ID, none), false);
		assert.strictEqual(mustStandDown(MAINLINE_ID, both), false);
	});

	// runTest.ts loads a copy of the extension under the nightly's name. If it
	// did not stand down, one of the two would fail to activate: "command
	// already exists".
	test('both activate when both are enabled', async () => {
		const mainline = vscode.extensions.getExtension(MAINLINE_ID);
		const nightly = vscode.extensions.getExtension(NIGHTLY_ID);
		assert.ok(mainline && nightly, 'both extensions are loaded');
		await Promise.all([mainline.activate(), nightly.activate()]);
		assert.ok(mainline.isActive && nightly.isActive);
	});
});
