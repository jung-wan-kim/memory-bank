import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { type SessionContext } from './session-context.js';
/** The longest answer of a tool, except for JSON, which is made of a limited number of clipped texts. */
export declare const ANSWER_MAX_CHARS = 100000;
/** One MCP server for one session: the project, LLM settings and locale its tools use are the session's, never this process's. */
export declare function createMemoryBankServer(ctx: SessionContext): Server;
