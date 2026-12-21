import type Database from 'better-sqlite3';
import { searchFactsFiltered, type FilteredFactSearch } from './fact-db.js';
export declare function searchFactsForQuery(db: Database.Database, query: string, embedding: number[], opts: Omit<FilteredFactSearch, 'pool'>): ReturnType<typeof searchFactsFiltered>;
