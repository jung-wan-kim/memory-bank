import { parseArgs } from 'node:util';
import { readArchiveFile } from './archive-io.js';
import { formatConversationAsHTML, formatConversationAsMarkdown } from './show.js';
import { messageOf } from './text.js';
const USAGE = `
Usage: memory-bank show [OPTIONS] <file>

Display a conversation from a JSONL file in a human-readable format.

OPTIONS:
  --format, -f FORMAT    Output format: markdown or html (default: markdown)
  --help, -h             Show this help

EXAMPLES:
  # Show conversation as markdown
  memory-bank show conversation.jsonl

  # Generate HTML for browser viewing
  memory-bank show --format html conversation.jsonl > output.html

  # View with pipe
  memory-bank show conversation.jsonl | less
`;
const FORMATS = { markdown: formatConversationAsMarkdown, html: formatConversationAsHTML };
try {
    const { values: { format, help }, positionals: [file] } = parseArgs({
        allowPositionals: true,
        options: { format: { type: 'string', short: 'f', default: 'markdown' }, help: { type: 'boolean', short: 'h' } },
    });
    if (help) {
        console.log(USAGE);
    }
    else {
        if (!file)
            throw new Error('No file specified');
        if (!Object.hasOwn(FORMATS, format))
            throw new Error(`--format must be markdown or html (got ${JSON.stringify(format)})`);
        console.log(FORMATS[format](readArchiveFile(file)));
    }
}
catch (error) {
    console.error(`Error: ${messageOf(error)}\nUsage: memory-bank show [OPTIONS] <file>\nTry: memory-bank show --help`);
    process.exit(1);
}
