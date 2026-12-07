/// <reference types="mocha" />
// mocha's browser build, set up before the suites load: they register with
// the `suite`/`test` globals that setup() defines.
import "mocha/mocha.js";

mocha.setup({ ui: "tdd", reporter: undefined });
