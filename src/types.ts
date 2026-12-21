export interface ToolCall {
  id: string;
  exchangeId: string;
  toolName: string;
  toolInput?: any;
  toolResult?: string;
  isError: boolean;
  timestamp: string;
}

export interface ConversationExchange {
  id: string;
  project: string;
  timestamp: string;
  userMessage: string;
  assistantMessage: string;
  archivePath: string;
  lineStart: number;
  lineEnd: number;

  // Conversation structure
  parentUuid?: string;
  isSidechain?: boolean;

  // Session context
  sessionId?: string;
  cwd?: string;
  gitBranch?: string;
  claudeVersion?: string;

  // Thinking metadata
  thinkingLevel?: string;
  thinkingDisabled?: boolean;
  thinkingTriggers?: string; // JSON array

  // Coding agent that generated this exchange
  codingAgent?: string; // e.g., 'claude-code', 'codex', 'opencode', 'custom-agent'

  // Tool calls (populated separately)
  toolCalls?: ToolCall[];

  /**
   * Set by the parser only (not stored on the row): where each assistant message starts inside
   * `assistantMessage`, and the physical line of the transcript it came from, in order.
   */
  assistantLines?: Array<{ start: number; line: number }>;
}

/** The part of a turn that matched a search: what a result shows, and where to read around it. */
export interface MatchedPassage {
  role: 'user' | 'assistant';
  /** Character range in the turn's stored message of that role. */
  start: number;
  end: number;
  /** Physical line of the transcript message that holds it — null when it was never recorded. */
  line: number | null;
  text: string;
}

export interface SearchResult {
  exchange: ConversationExchange;
  /** The passages of the turn an answer shows, in reading order - none for a hit far weaker than the first. */
  passages?: MatchedPassage[];
  /** Line of the message to read first (passage-search.ts lineToRead) - null when no line is known. */
  readLine?: number | null;
  /** Cosine similarity to the query — absent for a hit only the keyword pass found. */
  similarity?: number;
  /** Which pass found the hit ('both' = the vector and the keyword pass agree). */
  matchedBy?: 'vector' | 'text' | 'both';
  snippet: string;
}

export interface MultiConceptResult {
  exchange: ConversationExchange;
  snippet: string;
  /** Similarity of the conversation to each concept (NaN when unknown: a keyword match with no stored vector). */
  conceptSimilarities: number[];
  averageSimilarity: number;
  /**
   * 'keyword': one exchange contains every word of every concept (listed first).
   * 'conversation': the conversation has every word, spread over its exchanges or in its project's name.
   * 'semantic': every concept has a semantically near exchange in the conversation.
   */
  matchedBy?: 'keyword' | 'conversation' | 'semantic';
  /** As in SearchResult. */
  passages?: MatchedPassage[];
  readLine?: number | null;
}

// === Fact Types ===

export type FactCategory = 'decision' | 'preference' | 'pattern' | 'knowledge' | 'constraint';
export type FactScopeType = 'global' | 'project';
export type FactRelation = 'DUPLICATE' | 'CONTRADICTION' | 'EVOLUTION' | 'INDEPENDENT';

export interface Fact {
  id: string;
  fact: string;
  category: FactCategory;
  scope_type: FactScopeType;
  scope_project: string | null;
  source_exchange_ids: string[];
  embedding: Float32Array | null;
  created_at: string;
  /** Effective date of the current statement, when known after consolidation. */
  content_at?: string | null;
  /** ISO start/end of the current statement's source evidence, excluding prior revisions. */
  statement_window?: string;
  updated_at: string;
  consolidated_count: number;
  is_active: boolean;
  ontology_category_id?: string | null;
  coding_agent?: string | null; // e.g., 'claude-code', 'codex', 'opencode'
  /** User labels. The verified marker belongs to the reviewed sentence. */
  tags?: string[];
}

export interface FactRevision {
  id: string;
  fact_id: string;
  previous_fact: string;
  new_fact: string;
  reason: string | null;
  source_exchange_id: string | null;
  created_at: string;
}

export interface FactSearchResult {
  fact: Fact;
  similarity: number;
}

export interface ExtractedFact {
  fact: string;
  fact_kr?: string;
  category: FactCategory;
  scope_type: FactScopeType;
  confidence: number;
}

export interface ConsolidationResult {
  relation: FactRelation;
  merged_fact: string;
  reason: string;
}

// === Ontology Types ===

export interface OntologyDomain {
  id: string;
  name: string;
  description: string | null;
  created_at: string;
}

export interface OntologyCategory {
  id: string;
  domain_id: string;
  name: string;
  description: string | null;
  created_at: string;
}

export type RelationType = 'INFLUENCES' | 'SUPERSEDES' | 'SUPPORTS' | 'CONTRADICTS';

export interface OntologyRelation {
  id: string;
  source_fact_id: string;
  relation_type: RelationType;
  target_fact_id: string;
  reasoning: string | null;
  created_at: string;
}

export interface AvatarResponse {
  answer: string;
  sources: Array<{
    fact: Fact;
    domain: string;
    category: string;
    relevance: number;
  }>;
  confidence: number;
  relatedDecisions: Array<{
    fact: Fact;
    relation: RelationType;
  }>;
}

export interface DomainTree {
  domain: OntologyDomain;
  categories: Array<{
    category: OntologyCategory;
    /** Active facts of the category, most confirmed first — at most the caller's per-category cap. */
    facts: Fact[];
    /** Active facts in the category, whatever was loaded into `facts`. */
    factCount: number;
  }>;
}
