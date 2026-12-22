import { formatStats, getIndexStats } from './stats.js';
const USAGE = `
Usage: memory-bank stats

Display statistics about the indexed conversation archive.

Shows:
- Total conversations and exchanges
- Conversations with/without AI summaries
- Date range coverage
- Project breakdown
- Top projects by conversation count

EXAMPLES:
  # Show index statistics
  memory-bank stats
`;
if (process.argv.slice(2).some((arg) => arg === '--help' || arg === '-h'))
    console.log(USAGE);
else {
    try {
        console.log(formatStats(await getIndexStats()));
    }
    catch (error) {
        console.error('Error getting stats:', error);
        process.exit(1);
    }
}
