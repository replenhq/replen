export type CommitRow = {
  sha: string;
  isoDate: string;
  subject: string;
};
export type ChangedFile = {
  path: string;
  changes: number;
};
export type TodoCluster = {
  dir: string;
  count: number;
  examples: string[];
};
export type OpenPR = {
  number: number;
  title: string;
  bodyExcerpt: string | null;
  branchHead: string | null;
  updatedAt: string | null;
};

export type ProjectActivity = {
  isGitRepo: boolean;
  headSha: string | null;
  branch: string | null;
  commits: CommitRow[];
  topChangedFiles: ChangedFile[];
  todoClusters: TodoCluster[];
  openPRs: OpenPR[];
  daysSinceLastCommit: number | null;
};
