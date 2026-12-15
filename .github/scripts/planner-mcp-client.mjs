import { spawn } from 'node:child_process';
import path from 'node:path';

// A minimal MCP client (newline-delimited JSON-RPC over stdio) that starts the
// trusted Playwright test MCP server from the repository's own config. Shared
// by the local integration tests and the cross-runner fixture check.

export function mcpClient({ root, env, config = 'e2e/planner/remote.playwright.config.ts', timeoutMs = 90_000 }) {
  const child = spawn(process.execPath, [path.join(root, 'node_modules/playwright/cli.js'), 'run-test-mcp-server', '--config', config], { cwd: root, env, stdio: ['pipe', 'pipe', 'ignore'] });
  const waiting = new Map();
  let buffer = '';
  let id = 0;
  child.stdout.on('data', chunk => {
    buffer += chunk;
    for (let end; (end = buffer.indexOf('\n')) >= 0;) {
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (!line) continue;
      try { const message = JSON.parse(line); waiting.get(message.id)?.(message); } catch { /* not a JSON-RPC line */ }
    }
  });
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const n = ++id;
    const timer = setTimeout(() => reject(new Error(`MCP ${method} timed out after ${timeoutMs} ms.`)), timeoutMs);
    waiting.set(n, message => { clearTimeout(timer); resolve(message); });
    child.once('exit', () => { clearTimeout(timer); reject(new Error('The MCP server exited.')); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: n, method, params })}\n`);
  });
  return {
    async start() {
      await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'planner-fixture', version: '0' } });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    },
    async tool(name, args = {}) {
      const { result, error } = await rpc('tools/call', { name, arguments: { intent: 'planner fixture check', ...args } });
      if (error || result?.isError) throw new Error(`MCP tool ${name} failed: ${JSON.stringify(error ?? result).slice(0, 500)}`);
      return result.content.map(part => part.text ?? '').join('\n');
    },
    stop: () => child.kill(),
  };
}
