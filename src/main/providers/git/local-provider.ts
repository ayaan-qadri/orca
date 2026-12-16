import type { GitRuntimeOptions } from '../../git/command-runner/git-runtime-options'
import { awaitWindowsHostGitEnvironmentReady } from '../../git/command-runner/host-routing/windows-host-git-environment'
import { gitExecFileAsync } from '../../git/command-runner/git-exec-file'
import {
  bulkStageFiles,
  bulkUnstageFiles,
  resolveConflict,
  stageFile,
  stageWorktreeChanges,
  unstageFile
} from '../../git/source-control/mutations/staging'
import { getUpstreamStatus } from '../../git/source-control/upstream/upstream'
import { listWorktrees } from '../../git/worktrees/catalog/worktree-scan-cache'
import type { IGitProvider } from './provider-contract'
import type { GitDiffEncodingOptions } from '../../../shared/git/diff/git-diff-encoding'

/** Per-worktree execution options; build one provider per call and never cache it (WSL routing). */
export type LocalGitProviderOptions = GitRuntimeOptions & {
  diffEncoding?: GitDiffEncodingOptions
  /** Shared symlinks Git cannot ignore. Lazy: only status and stage-all read the repo config. */
  getSharedLinkPaths?: () => readonly string[]
}

/** Methods needing extra local inputs, such as repo paths or pinned diffs, retain their existing call sites. */
export type LocalGitProvider = Omit<
  IGitProvider,
  | 'getBranchDiff'
  | 'addWorktree'
  | 'removeWorktree'
  | 'isGitRepoAsync'
  | 'worktreeIsClean'
  | 'renameCurrentBranch'
  | 'forceDeletePreservedBranch'
>

// Git commands load on first use so desktop idle boot never parses them.
const git = {
  createBranch: () => import('../../git/worktrees/checkout/create-branch'),
  commitActions: () => import('../../git/worktrees/checkout/commit-actions'),
  forkSync: () => import('../../git/remotes/fork-sync'),
  ignores: () => import('../../git/source-control/ignores/check-ignored-paths'),
  checkout: () => import('../../git/worktrees/checkout/checkout'),
  history: () => import('../../git/source-control/history'),
  remote: () => import('../../git/remotes/remote'),
  remoteRebase: () => import('../../git/remotes/remote-rebase'),
  remoteQueries: () => import('../../git/remotes/repo-remote-queries'),
  conflict: () => import('../../git/source-control/mutations/git-conflict-operation'),
  rebaseContinue: () => import('../../git/source-control/mutations/rebase-continue'),
  discard: () => import('../../git/source-control/mutations/discard-changes'),
  discardStaged: () => import('../../git/source-control/mutations/discard-staged-changes'),
  commit: () => import('../../git/source-control/mutations/commit-changes'),
  branchCompare: () => import('../../git/source-control/comparisons/branch-compare'),
  commitCompare: () => import('../../git/source-control/comparisons/commit-compare'),
  commitDiff: () => import('../../git/source-control/comparisons/commit-diff'),
  fileDiff: () => import('../../git/source-control/diffs/file-diff'),
  blame: () => import('../../git/source-control/blame/git-blame-read'),
  stagedContext: () => import('../../git/source-control/mutations/staged-commit-context'),
  status: () => import('../../git/source-control/status/status-read'),
  submodules: () => import('../../git/source-control/submodules/submodule-status')
}

export function createLocalGitProvider(options: LocalGitProviderOptions = {}): LocalGitProvider {
  const { getSharedLinkPaths = () => [], diffEncoding, ...base } = options
  const interactive = { ...base, admissionTier: 'interactive' as const }
  return {
    getStatus: (worktreePath, statusOptions) => {
      // Shared directory symlinks do not match Git directory-only ignore rules.
      const sharedLinkPaths = getSharedLinkPaths()
      const readOptions = {
        ...statusOptions,
        ...base,
        admissionTier: statusOptions?.admissionTier ?? 'status',
        ...(sharedLinkPaths.length > 0 ? { sharedLinkPaths } : {})
      }
      return git.status().then(({ getStatus }) => getStatus(worktreePath, readOptions))
    },
    getSubmoduleStatus: (worktreePath, submodulePath, area = 'unstaged') =>
      git.submodules().then(({ getSubmoduleStatus }) =>
        getSubmoduleStatus(worktreePath, submodulePath, {
          ...interactive,
          ...(area === 'staged' ? { staged: true } : {})
        })
      ),
    checkIgnoredPaths: (worktreePath, relativePaths) =>
      git
        .ignores()
        .then(({ checkIgnoredPaths }) =>
          checkIgnoredPaths(worktreePath, relativePaths, interactive)
        ),
    getHistoryRefs: (worktreePath, query) =>
      git.history().then(({ getHistoryRefs }) => getHistoryRefs(worktreePath, query, interactive)),
    getHistory: (worktreePath, historyOptions = {}) =>
      git
        .history()
        .then(({ getHistory }) => getHistory(worktreePath, { ...historyOptions, ...interactive })),
    commit: (worktreePath, message) =>
      git.commit().then(({ commitChanges }) => commitChanges(worktreePath, message, interactive)),
    createBranch: (worktreePath, name, startPoint) =>
      git
        .createBranch()
        .then(({ createBranch }) => createBranch(worktreePath, name, startPoint, interactive)),
    applyCommit: (worktreePath, operation, commitId) =>
      git
        .commitActions()
        .then(({ applyCommit }) => applyCommit(worktreePath, operation, commitId, interactive)),
    recoverSequencer: (worktreePath, operation, action, request) =>
      git
        .commitActions()
        .then(({ recoverSequencer }) =>
          recoverSequencer(worktreePath, operation, action, interactive, request)
        ),
    completeMerge: (worktreePath) =>
      git.commit().then(({ completeMerge }) => completeMerge(worktreePath, interactive)),
    getStagedCommitContext: (worktreePath) =>
      git
        .stagedContext()
        .then(({ getStagedCommitContext }) => getStagedCommitContext(worktreePath, interactive)),
    getDiff: (worktreePath, filePath, staged, compareAgainstHead, oldPath) =>
      git.fileDiff().then(({ getDiff }) =>
        getDiff(worktreePath, filePath, staged, compareAgainstHead, {
          ...interactive,
          ...diffEncoding,
          ...(oldPath ? { oldPath } : {})
        })
      ),
    getBlame: (worktreePath, filePath, knownHeadOid) =>
      git.blame().then(({ getBlame }) => getBlame(worktreePath, filePath, base, knownHeadOid)),
    stageFile: (worktreePath, filePath) => stageFile(worktreePath, filePath, interactive),
    resolveConflict: (worktreePath, filePath, resolution) =>
      resolveConflict(worktreePath, filePath, resolution, interactive),
    unstageFile: (worktreePath, filePath) => unstageFile(worktreePath, filePath, interactive),
    bulkStageFiles: async (worktreePath, filePaths, scope) => {
      if (scope) {
        await stageWorktreeChanges(worktreePath, scope, {
          ...interactive,
          sharedLinkPaths: getSharedLinkPaths()
        })
        return
      }
      await bulkStageFiles(worktreePath, filePaths, interactive)
    },
    bulkUnstageFiles: (worktreePath, filePaths) =>
      bulkUnstageFiles(worktreePath, filePaths, interactive),
    discardChanges: (worktreePath, filePath) =>
      git
        .discard()
        .then(({ discardChanges }) => discardChanges(worktreePath, filePath, interactive)),
    bulkDiscardChanges: (worktreePath, filePaths) =>
      git
        .discard()
        .then(({ bulkDiscardChanges }) => bulkDiscardChanges(worktreePath, filePaths, interactive)),
    discardStagedChanges: (worktreePath, filePaths) =>
      git
        .discardStaged()
        .then(({ discardStagedChanges }) =>
          discardStagedChanges(worktreePath, filePaths, interactive)
        ),
    detectConflictOperation: (worktreePath) =>
      git
        .conflict()
        .then(({ detectConflictOperation }) => detectConflictOperation(worktreePath, base)),
    abortMerge: (worktreePath, request) =>
      git.conflict().then(({ abortMerge }) => abortMerge(worktreePath, interactive, request)),
    abortRebase: (worktreePath, request) =>
      git.conflict().then(({ abortRebase }) => abortRebase(worktreePath, interactive, request)),
    continueRebase: (worktreePath, action, request) =>
      git
        .rebaseContinue()
        .then(({ continueRebase }) =>
          continueRebase(worktreePath, action, { ...interactive, ...request })
        ),
    readRebaseAutoStash: (worktreePath) =>
      git.conflict().then(({ readRebaseAutoStash }) => readRebaseAutoStash(worktreePath, base)),
    checkoutBranch: (worktreePath, branch, creation, detached) =>
      git
        .checkout()
        .then(({ checkoutBranch }) =>
          checkoutBranch(
            worktreePath,
            branch,
            { ...interactive, ...(detached ? { detached } : {}) },
            creation
          )
        ),
    listLocalBranches: (worktreePath) =>
      git.checkout().then(({ listLocalBranches }) => listLocalBranches(worktreePath, base)),
    getBranchCompare: (worktreePath, baseRef, compareOptions) =>
      git.branchCompare().then(({ getBranchCompare }) =>
        getBranchCompare(worktreePath, baseRef, {
          ...base,
          admissionTier: compareOptions?.admissionTier ?? 'interactive'
        })
      ),
    getCommitCompare: (worktreePath, commitId) =>
      git
        .commitCompare()
        .then(({ getCommitCompare }) => getCommitCompare(worktreePath, commitId, interactive)),
    getUpstreamStatus: (worktreePath, pushTarget, upstreamOptions) =>
      getUpstreamStatus(worktreePath, pushTarget, {
        ...base,
        ...(upstreamOptions?.divergedProbeMode
          ? { divergedProbeMode: upstreamOptions.divergedProbeMode }
          : {})
      }),
    pushBranch: (worktreePath, publish, pushTarget, pushOptions) =>
      git.remote().then(({ gitPush }) =>
        gitPush(worktreePath, publish === true, pushTarget, {
          forceWithLease: pushOptions?.forceWithLease === true,
          ...interactive
        })
      ),
    pullBranch: (worktreePath, pushTarget, afterFetch) =>
      git
        .remote()
        .then(({ gitPull }) => gitPull(worktreePath, pushTarget, interactive, afterFetch)),
    fastForwardBranch: (worktreePath, pushTarget) =>
      git
        .remote()
        .then(({ gitFastForward }) => gitFastForward(worktreePath, pushTarget, interactive)),
    rebaseFromBase: (worktreePath, baseRef) =>
      git
        .remoteRebase()
        .then(({ gitPullRebaseFromBase }) =>
          gitPullRebaseFromBase(worktreePath, baseRef, interactive)
        ),
    fetchRemote: (worktreePath, pushTarget, forSync) =>
      git.remote().then(({ gitFetch }) => gitFetch(worktreePath, pushTarget, interactive, forSync)),
    syncForkDefaultBranch: (worktreePath, expectedUpstream, resolveForkParent) =>
      git.forkSync().then(({ gitSyncForkDefaultBranch }) =>
        gitSyncForkDefaultBranch(worktreePath, expectedUpstream, {
          ...interactive,
          ...(resolveForkParent ? { resolveForkParent } : {})
        })
      ),
    getCommitDiff: (worktreePath, args) =>
      git
        .commitDiff()
        .then(({ getCommitDiff }) =>
          getCommitDiff(worktreePath, args, { ...interactive, ...diffEncoding })
        ),
    listWorktrees: (repoPath, listOptions) =>
      listWorktrees(repoPath, listOptions?.signal ? { ...base, signal: listOptions.signal } : base),
    exec: (args, cwd, execOptions) =>
      gitExecFileAsync(args, {
        ...base,
        cwd,
        ...(execOptions?.signal ? { signal: execOptions.signal } : {}),
        ...(execOptions?.timeoutMs === undefined ? {} : { timeout: execOptions.timeoutMs })
      }),
    getRemoteFileUrl: async (worktreePath, relativePath, line, endLine) => {
      await awaitWindowsHostGitEnvironmentReady({ ...base, cwd: worktreePath })
      const { getRemoteFileUrl } = await git.remoteQueries()
      return getRemoteFileUrl(worktreePath, relativePath, line, endLine, base)
    },
    getRemoteCommitUrl: async (worktreePath, sha) => {
      await awaitWindowsHostGitEnvironmentReady({ cwd: worktreePath })
      const { getRemoteCommitUrl } = await git.remoteQueries()
      return getRemoteCommitUrl(worktreePath, sha)
    }
  }
}
