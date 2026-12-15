interface JobEntry {
  readonly repoKey: string;
  readonly run: () => Promise<void>;
}

/**
 * Bounded async job runner with per-repo mutual exclusion.
 * Keeps long-running /clone, /task, and /done operations from blocking other Telegram topics
 * while preventing concurrent git index/worktree lock collisions on the same repository.
 */
export class RepoJobQueue {
  private readonly maxConcurrency: number;
  private readonly pending: JobEntry[] = [];
  private readonly lockedRepos = new Set<string>();
  private running = 0;

  constructor(maxConcurrency = 2) {
    this.maxConcurrency = maxConcurrency;
  }

  enqueue(repoKey: string, run: () => Promise<void>): void {
    this.pending.push({ repoKey, run });
    this.drain();
  }

  private drain(): void {
    while (this.running < this.maxConcurrency) {
      const nextIdx = this.pending.findIndex(
        (job) => !this.lockedRepos.has(job.repoKey),
      );
      if (nextIdx === -1) return;

      const [job] = this.pending.splice(nextIdx, 1);
      if (!job) return;

      this.running += 1;
      this.lockedRepos.add(job.repoKey);

      void job
        .run()
        .catch((err) => {
          console.error(`[job-queue] unhandled job error (${job.repoKey}):`, err);
        })
        .finally(() => {
          this.running -= 1;
          this.lockedRepos.delete(job.repoKey);
          this.drain();
        });
    }
  }
}
