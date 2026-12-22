import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { type SessionContext } from './session-context.js';
/** One MCP server for one session: the project, LLM settings and locale its tools use are the session's, never this process's. */
export declare function createMemoryBankServer(ctx: SessionContext): Server;
