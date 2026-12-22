/** The MCP server of a session that does not share one: database, embedding model and tools in this process. */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { startInjectDaemon } from './inject-daemon.js';
import { ownCwd } from './own-cwd.js';
import { createMemoryBankServer } from './server-core.js';

export async function runStdioServer(): Promise<void> {
  console.error('Episodic Memory MCP server running via stdio');
  startInjectDaemon(); // first: the prompt hook can use the model of this process whatever becomes of the connection
  await createMemoryBankServer({ cwd: ownCwd() }).connect(new StdioServerTransport());
}
