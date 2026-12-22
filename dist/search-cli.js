import { closestToConcepts, formatMultiConceptResults, formatResults, searchConversationsDetailed, searchMultipleConcepts } from './search.js';
import { parseSearchArgs, SEARCH_USAGE } from './search-cli-args.js';
import { messageOf } from './text.js';
try {
    const args = parseSearchArgs(process.argv.slice(2));
    if (args.kind === 'help') {
        console.log(SEARCH_USAGE);
    }
    else {
        const { queries, mode, limit, after, before, includeNoise } = args;
        const options = { limit, after, before, include_noise: includeNoise };
        if (queries.length > 1) {
            const results = await searchMultipleConcepts(queries, options);
            console.log(await formatMultiConceptResults(results, queries, await closestToConcepts(queries, options, results)));
        }
        else {
            const { results, meta } = await searchConversationsDetailed(queries[0], { ...options, mode });
            console.log(await formatResults(results, meta));
        }
    }
}
catch (error) {
    console.error(`Error: ${messageOf(error)}\nUsage: memory-bank search [OPTIONS] <query> [query2] [query3]...\nTry: memory-bank search --help`);
    process.exit(1);
}
