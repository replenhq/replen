export type FetchedCandidate = {
  source: string;
  sourceItemId: string;
  title: string;
  url: string;
  githubUrl: string | null;
  author: string | null;
  score: number | null;
  postedAt: Date | null;
  createdAt?: Date | null;
  raw: unknown;
  primaryLanguage?: string | null;
  topics?: string[] | null;
  repoShape?: import("./repo-shape").RepoShape | null;
};

export type FetcherContext = {
  detectedLanguages?: string | null;
  userId?: number;
};

export type Fetcher = {
  name: string;
  run(ctx?: FetcherContext): Promise<FetchedCandidate[]>;
};
