import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

import { configOptsOut, endpoint, isEnabled, userId, versionProps } from '../../telemetry';

suite('telemetry switches', () => {
	const on = { setting: true, editor: true, env: {}, configs: ['version: v1\n'] };

	test('on by default; any one switch turns it off', () => {
		assert.strictEqual(isEnabled(on), true);
		assert.strictEqual(isEnabled({ ...on, setting: false }), false);
		assert.strictEqual(isEnabled({ ...on, editor: false }), false);
		// Set to anything, as in the CLI.
		assert.strictEqual(isEnabled({ ...on, env: { HEPH_DISABLE_TELEMETRY: '' } }), false);
		assert.strictEqual(isEnabled({ ...on, configs: ['', 'telemetry:\n  enabled: false\n'] }), false);
	});

	test('the .hephconfig opt-out, in block and flow style', () => {
		for (const off of [
			'telemetry:\n  enabled: false\n',
			'version: v1\r\ntelemetry:\r\n\r\n  # no thanks\r\n  enabled: false # really\r\n',
			'telemetry: { enabled: false }',
			'telemetry: {\n  enabled: false\n}\n',
		]) {
			assert.strictEqual(configOptsOut(off), true, off);
		}
		for (const stillOn of [
			'',
			'telemetry:\n  enabled: true\n',
			'telemetry:\n  # enabled: false\n',
			'telemetry:\nother:\n  enabled: false\n',
			'other:\n  telemetry:\n    enabled: false\n',
		]) {
			assert.strictEqual(configOptsOut(stillOn), false, stillOn);
		}
	});

	test('the endpoint override is loopback only', () => {
		assert.strictEqual(endpoint(undefined), 'https://eu.i.posthog.com');
		assert.strictEqual(endpoint('http://127.0.0.1:123/'), 'http://127.0.0.1:123');
		assert.strictEqual(endpoint('http://[::1]:1/x'), 'http://[::1]:1/x');
		for (const bad of ['', 'nope', 'https://example.com', 'http://127.0.0.1.example.com', 'ftp://localhost']) {
			assert.strictEqual(endpoint(bad), undefined, bad);
		}
	});

	test('the version, whole and in parts', () => {
		assert.deepStrictEqual(versionProps('1.2.1766566000'), {
			version: '1.2.1766566000', version_major: 1, version_minor: 2, version_patch: 1766566000,
		});
		assert.deepStrictEqual(versionProps('dev'), { version: 'dev' });
	});

	test("the user ID is the CLI's, minted when missing", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heph-vscode-id-'));
		try {
			const file = path.join(dir, '.config', 'heph', 'telemetry-id');
			const id = userId({}, dir);
			assert.match(id, /^[0-9a-f-]{36}$/);
			assert.strictEqual(fs.readFileSync(file, 'utf8'), id);
			assert.strictEqual(userId({}, dir), id);
			fs.writeFileSync(file, 'from-the-cli\n');
			assert.strictEqual(userId({}, dir), 'from-the-cli');
			assert.notStrictEqual(userId({ XDG_CONFIG_HOME: path.join(dir, 'xdg') }, dir), 'from-the-cli');
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

// The bundled extension, posting to the sink runTest.ts serves.
suite('telemetry events', function () {
	this.timeout(60_000);

	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	type Event = any;
	const log = process.env.HEPH_TEST_TELEMETRY_LOG!;
	const events = (): Event[] =>
		fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
	const toggles = () => events().filter((e) => /_listing$/.test(e.properties.feature ?? ''));
	const toggle = () => vscode.commands.executeCommand('heph.v1.autoFetch.toggle');
	const setEnabled = (v: boolean | undefined) =>
		vscode.workspace.getConfiguration('heph').update('telemetry.enabled', v, vscode.ConfigurationTarget.Global);

	async function waitFor(ok: () => boolean): Promise<void> {
		const deadline = Date.now() + 30_000;
		while (!ok() && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 250));
		}
	}

	suiteSetup(async function () {
		if (!log || !vscode.env.isTelemetryEnabled) {
			this.skip();
		}
		await vscode.extensions.getExtension('hephbuild.heph')!.activate();
	});

	test('installation, activation and a feature, with no paths or addresses', async () => {
		const before = toggles().length;
		await toggle();
		await toggle();
		await waitFor(() => toggles().length >= before + 2);

		const all = events();
		assert.ok(all.some((e) => e.event === 'vscode_activated'));
		assert.deepStrictEqual(
			toggles().slice(before).map((e) => [e.event, e.properties.feature, e.properties.source]),
			[
				['vscode_feature_used', 'pause_listing', 'command'],
				['vscode_feature_used', 'resume_listing', 'command'],
			]
		);
		assert.strictEqual(new Set(all.map((e) => e.distinct_id)).size, 1);
		for (const e of all) {
			assert.strictEqual(e.options.process_person_profile, false);
			assert.strictEqual(e.properties.$geoip_disable, true);
			assert.ok(e.properties.installation_id);
			assert.strictEqual(e.properties.version, vscode.extensions.getExtension('hephbuild.heph')!.packageJSON.version);
		}
		const text = fs.readFileSync(log, 'utf8');
		assert.ok(!text.includes(process.env.HEPH_TEST_WORKSPACE!), text);
		assert.ok(!text.includes('//'), text);
	});

	test('turned off: what was queued is dropped, and what happens then is never sent', async () => {
		const before = toggles().length;
		await toggle();
		await setEnabled(false);
		try {
			await toggle();
			// Past the flush of the first toggle.
			await new Promise((resolve) => setTimeout(resolve, 12_000));
			assert.strictEqual(toggles().length, before);
			await toggle();
		} finally {
			await setEnabled(undefined);
		}
		await toggle();
		await waitFor(() => toggles().length > before);
		assert.deepStrictEqual(toggles().slice(before).map((e) => e.properties.feature), ['resume_listing']);
	});
});
