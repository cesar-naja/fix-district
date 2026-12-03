// Forward standard root Playwright commands to the E2E workspace.
// All browser-test configuration remains in e2e/.
// eslint-disable-next-line @typescript-eslint/no-require-imports -- Keep the root config shim in CommonJS.
module.exports = require("./e2e/playwright.config").default;
