#!/usr/bin/env node
/** Preserve the executable name; direct commands are owned by AmbianceCLI. */
import { spawn } from 'child_process';
import * as path from 'path';

export async function main(args = process.argv.slice(2)): Promise<void> {
  if (args.length === 0 || ['mcp', '--mcp', 'serve', 'server'].includes(args[0])) {
    const { AmbianceMCPServer } = await import('./index');
    const server = new AmbianceMCPServer();
    const stop = () => {
      server.close().catch(error => process.stderr.write(`${String(error)}\n`));
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    await server.start();
    return;
  }
  const forwarded = [...args];
  // Compatibility with the previous MCP CLI's context --query and --format json options.
  const queryIndex = forwarded.indexOf('--query');
  if (forwarded[0] === 'context' && queryIndex >= 0 && forwarded[queryIndex + 1]) {
    const query = forwarded.splice(queryIndex, 2)[1];
    forwarded.splice(1, 0, query);
  }
  const formatIndex = forwarded.indexOf('--format');
  if (formatIndex >= 0 && forwarded[formatIndex + 1] === 'json')
    forwarded.splice(formatIndex, 2, '--json');
  const root = path.dirname(require.resolve('@jackjackstudios/ambiance-cli/package.json'));
  const child = spawn(process.execPath, [path.join(root, 'dist/src/cli.js'), ...forwarded], {
    stdio: 'inherit',
  });
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      process.exitCode = code ?? (signal ? 1 : 0);
      resolve();
    });
  });
}

if (require.main === module)
  main().catch(error => {
    process.stderr.write(`${String(error)}\n`);
    process.exitCode = 1;
  });
