import { AppError } from "../../app/errors.js";
import type { SearchProvider, SearchResult } from "./provider.js";

/** Fail closed even if a caller forgets to check web availability. */
export class MockSearchProvider implements SearchProvider {
  readonly kind = "mock" as const;

  async search(_queries: string[], _maxResults: number): Promise<SearchResult[]> {
    throw new AppError(409, "Public web search is unavailable. Choose internal sources.", "deep_research_web_unavailable");
  }
}
