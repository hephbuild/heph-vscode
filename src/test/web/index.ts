/// <reference types="mocha" />
// The web test suite's entry, run by @vscode/test-web in VS Code for the
// Web (runTest.mjs). Imports run in order: mocha's setup, then the suites.
import "./setup";
import "./heph.test";

export function run(): Promise<void> {
  return new Promise((resolve, reject) => {
    mocha.run((failures) =>
      failures > 0 ? reject(new Error(`${failures} tests failed.`)) : resolve()
    );
  });
}
