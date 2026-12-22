import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { analyzeHistory, formatAnalysisMarkdown } from './analyze.js';
import { messageOf } from './text.js';
const USAGE = `
Usage: memory-bank analyze [options]

Analyze the ENTIRE indexed conversation history and print an organized
report: coverage (extraction/summaries), fact breakdowns, knowledge
domains, per-project rollups, monthly activity, and backfill
recommendations. Read-only — never modifies the database.

OPTIONS:
  --json            Output the raw report as JSON instead of Markdown
  --out <file>      Write the report to a file instead of stdout
  --top <n>         Number of projects in the rollup (default: 15)
  --months <n>      Number of months in the activity timeline (default: 12)

EXAMPLES:
  # Markdown report to stdout
  memory-bank analyze

  # JSON for scripting
  memory-bank analyze --json

  # Save full report with top 30 projects
  memory-bank analyze --top 30 --out ~/conversation-report.md
`;
function countOf(name, value) {
    if (!/^[1-9]\d{0,8}$/.test(value))
        throw new Error(`${name} must be a positive integer (got ${JSON.stringify(value)})`);
    return Number(value);
}
try {
    const { json, out, top, months, help } = parseArgs({
        options: {
            json: { type: 'boolean' }, out: { type: 'string' }, help: { type: 'boolean', short: 'h' },
            top: { type: 'string', default: '15' }, months: { type: 'string', default: '12' },
        },
    }).values;
    if (help) {
        console.log(USAGE);
    }
    else {
        const report = await analyzeHistory({ topProjects: countOf('--top', top), timelineMonths: countOf('--months', months) });
        const text = json ? JSON.stringify(report, null, 2) : formatAnalysisMarkdown(report);
        if (out)
            fs.writeFileSync(out, text);
        console.log(out ? `Report written to ${out}` : text);
    }
}
catch (error) {
    console.error('Error analyzing history:', messageOf(error));
    process.exit(1);
}
