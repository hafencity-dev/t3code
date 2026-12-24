import { profileStorageKey } from "./lib/localProfileStorage"; // fork: local profiles
import type { ThreadStructureVisibleTurnItem } from "@t3tools/client-runtime/state/shell";
import { turnItemDetailRevision } from "@t3tools/client-runtime/work-log/item-detail";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  trimAsciiWhitespace,
  type RunId,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { withNewFilesFolded } from "./lib/diffCollapse";
import { resolveStorage } from "./lib/storage";

export interface ToolCallDiffTarget {
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId;
  readonly revision: string;
}

export type DiffPanelSelection =
  | ({ kind: "tool-call" } & ToolCallDiffTarget)
  | { kind: "branch"; baseRef: string | null }
  | { kind: "unstaged" }
  // fork: f4 hunk staging — one file, one side of the index. Staged and
  // unstaged are distinct selections on purpose: that is what makes staging a
  // hunk flip the file to the other side instead of mutating the view in place.
  | {
      kind: "working-copy";
      side: "staged" | "unstaged";
      filePath: string;
      oldPath: string | null;
      revealRequestId: number;
    }
  // fork: f4 source-control panel - one file inside one commit, read-only.
  // The third file-scoped kind the hunk-staging step anticipated: it reuses the
  // same diff surface as `working-copy` but reads `workingCopy.commitFileDiff`
  // and offers no hunk actions (a landed commit has no index side to stage to).
  | {
      kind: "commit-file";
      hash: string;
      shortHash: string;
      filePath: string;
      oldPath: string | null;
      revealRequestId: number;
    }
  /** Follows the thread's newest turn, falling back to the branch while it has none. */
  | { kind: "latest-turn" }
  | { kind: "commit"; sha: string; baseRef: string | null }
  | {
      kind: "turn";
      turnId: RunId;
      /** From the thread's folder, so a tracked repository's file carries that repository's folder. */
      filePath: string | null;
      revealRequestId: number;
      /** A turn diff section key to narrow to; absent shows every repository. */
      repository?: string;
    };

/** The scope picked last in the panel's menu; threads without their own pick open on it. */
export type DiffPanelDefaultScope = "branch" | "unstaged" | "latest-turn";

const DEFAULT_SELECTIONS: Record<DiffPanelDefaultScope, DiffPanelSelection> = {
  branch: { kind: "branch", baseRef: null },
  unstaged: { kind: "unstaged" },
  "latest-turn": { kind: "latest-turn" },
};

interface DiffPanelStoreState {
  byThreadKey: Record<string, DiffPanelSelection>;
  defaultScope: DiffPanelDefaultScope;
  branchBaseRefByThreadKey: Record<string, string | null>;
  /** A tracked repository the Git scopes read instead of the thread's folder. */
  gitRepositoryPathByThreadKey: Record<string, string>;
  selectGitScope: (ref: ScopedThreadRef, scope: "branch" | "unstaged") => void;
  selectDefaultScope: (ref: ScopedThreadRef) => void;
  setDefaultScope: (scope: DiffPanelDefaultScope) => void;
  selectBranchBaseRef: (ref: ScopedThreadRef, baseRef: string | null) => void;
  selectToolCall: (ref: ScopedThreadRef, target: ToolCallDiffTarget) => void;
  selectTurn: (ref: ScopedThreadRef, turnId: RunId, filePath?: string) => void;
  // fork: f4 hunk staging
  selectWorkingCopyFile: (
    ref: ScopedThreadRef,
    file: { side: "staged" | "unstaged"; filePath: string; oldPath?: string | undefined },
  ) => void;
  // fork: f4 source-control panel
  selectCommitFile: (
    ref: ScopedThreadRef,
    file: {
      hash: string;
      shortHash: string;
      filePath: string;
      oldPath?: string | undefined;
    },
  ) => void;
  selectTurnRepository: (ref: ScopedThreadRef, turnId: RunId, repository: string | null) => void;
  /** Records the checkout the commit came from; null is the thread's folder. */
  selectCommit: (ref: ScopedThreadRef, sha: string, repositoryPath: string | null) => void;
  selectGitRepository: (ref: ScopedThreadRef, repositoryPath: string | null) => void;
  reconcileTurnSelection: (ref: ScopedThreadRef, availableTurnIds: ReadonlyArray<RunId>) => void;
  removeThread: (ref: ScopedThreadRef) => void;
}

// fork: the upstream whole-commit scope replaced the old single-file discriminator.
export function migrateDiffPanelState(persisted: unknown) {
  type LegacyCommitFile = Omit<Extract<DiffPanelSelection, { kind: "commit-file" }>, "kind"> & {
    kind: "commit";
  };
  const state = persisted as {
    byThreadKey?: Record<string, DiffPanelSelection | LegacyCommitFile>;
    branchBaseRefByThreadKey?: Record<string, string | null>;
  } | null;
  return {
    byThreadKey: Object.fromEntries(
      Object.entries(state?.byThreadKey ?? {}).map(([key, selection]) => [
        key,
        selection.kind === "commit" && "hash" in selection
          ? { ...selection, kind: "commit-file" as const }
          : selection,
      ]),
    ),
    branchBaseRefByThreadKey: state?.branchBaseRefByThreadKey ?? {},
  };
}

function normalizeBaseRef(baseRef: string | null): string | null {
  const normalized = baseRef === null ? null : trimAsciiWhitespace(baseRef);
  return normalized ? normalized : null;
}

function branchBaseRef(
  state: Pick<DiffPanelStoreState, "byThreadKey" | "branchBaseRefByThreadKey">,
  threadKey: string,
): string | null {
  const previous = state.byThreadKey[threadKey];
  return previous?.kind === "branch" || previous?.kind === "commit"
    ? previous.baseRef
    : (state.branchBaseRefByThreadKey[threadKey] ?? null);
}

function withGitRepositoryPath(
  byThreadKey: Record<string, string>,
  threadKey: string,
  repositoryPath: string | null,
): Record<string, string> {
  const { [threadKey]: _previous, ...rest } = byThreadKey;
  return repositoryPath === null ? rest : { ...rest, [threadKey]: repositoryPath };
}

function withScope(
  state: Pick<DiffPanelStoreState, "byThreadKey" | "branchBaseRefByThreadKey">,
  ref: ScopedThreadRef,
  scope: DiffPanelDefaultScope,
): Pick<DiffPanelStoreState, "byThreadKey" | "branchBaseRefByThreadKey"> {
  const threadKey = scopedThreadKey(ref);
  const previous = state.byThreadKey[threadKey];
  return {
    byThreadKey: {
      ...state.byThreadKey,
      [threadKey]:
        scope === "branch"
          ? { kind: "branch", baseRef: branchBaseRef(state, threadKey) }
          : { ...DEFAULT_SELECTIONS[scope] },
    },
    branchBaseRefByThreadKey:
      previous?.kind === "branch" || previous?.kind === "commit"
        ? { ...state.branchBaseRefByThreadKey, [threadKey]: previous.baseRef }
        : state.branchBaseRefByThreadKey,
  };
}

export const useDiffPanelStore = create<DiffPanelStoreState>()(
  persist(
    (set, get) => ({
      byThreadKey: {},
      defaultScope: "branch",
      branchBaseRefByThreadKey: {},
      gitRepositoryPathByThreadKey: {},
      selectGitScope: (ref, scope) => set((state) => withScope(state, ref, scope)),
      selectDefaultScope: (ref) => set((state) => withScope(state, ref, state.defaultScope)),
      setDefaultScope: (defaultScope) => set({ defaultScope }),
      selectBranchBaseRef: (ref, baseRef) =>
        set((state) => {
          const threadKey = scopedThreadKey(ref);
          const normalizedBaseRef = normalizeBaseRef(baseRef);
          return {
            byThreadKey: {
              ...state.byThreadKey,
              [threadKey]: { kind: "branch", baseRef: normalizedBaseRef },
            },
            branchBaseRefByThreadKey: {
              ...state.branchBaseRefByThreadKey,
              [threadKey]: normalizedBaseRef,
            },
          };
        }),
      selectToolCall: (ref, target) =>
        set((state) => ({
          byThreadKey: {
            ...state.byThreadKey,
            [scopedThreadKey(ref)]: { kind: "tool-call", ...target },
          },
        })),
      selectTurn: (ref, turnId, filePath) =>
        set((state) => {
          const threadKey = scopedThreadKey(ref);
          const previous = state.byThreadKey[threadKey];
          // Git reports paths with their edge whitespace; only a blank one means no file.
          const requestedPath = filePath !== undefined && filePath.trim() !== "" ? filePath : null;
          return {
            byThreadKey: {
              ...state.byThreadKey,
              [threadKey]: {
                kind: "turn",
                turnId,
                filePath: requestedPath,
                revealRequestId: previous?.kind === "turn" ? previous.revealRequestId + 1 : 1,
                // A requested file may sit outside the repository the view was narrowed to.
                ...(requestedPath === null &&
                previous?.kind === "turn" &&
                previous.repository !== undefined
                  ? { repository: previous.repository }
                  : {}),
              },
            },
          };
        }),
      selectTurnRepository: (ref, turnId, repository) =>
        set((state) => {
          const threadKey = scopedThreadKey(ref);
          const previous = state.byThreadKey[threadKey];
          return {
            byThreadKey: {
              ...state.byThreadKey,
              [threadKey]: {
                kind: "turn",
                turnId,
                filePath: null,
                revealRequestId: previous?.kind === "turn" ? previous.revealRequestId : 0,
                ...(repository === null ? {} : { repository }),
              },
            },
          };
        }),
      // fork: f4 hunk staging
      selectWorkingCopyFile: (ref, file) =>
        set((state) => {
          const threadKey = scopedThreadKey(ref);
          const previous = state.byThreadKey[threadKey];
          return {
            byThreadKey: {
              ...state.byThreadKey,
              [threadKey]: {
                kind: "working-copy",
                side: file.side,
                filePath: file.filePath,
                oldPath: file.oldPath?.trim() || null,
                // Re-picking the same row must still scroll the viewer back to
                // it, so the reveal token advances on every selection.
                revealRequestId:
                  previous?.kind === "working-copy" ? previous.revealRequestId + 1 : 1,
              },
            },
          };
        }),
      // fork: f4 source-control panel
      selectCommitFile: (ref, file) =>
        set((state) => {
          const threadKey = scopedThreadKey(ref);
          const previous = state.byThreadKey[threadKey];
          return {
            byThreadKey: {
              ...state.byThreadKey,
              [threadKey]: {
                kind: "commit-file",
                hash: file.hash,
                shortHash: file.shortHash,
                filePath: file.filePath,
                oldPath: file.oldPath?.trim() || null,
                // Same reveal-token rule as `working-copy`: re-picking the same
                // row must still scroll the viewer back to it.
                revealRequestId:
                  previous?.kind === "commit-file" ? previous.revealRequestId + 1 : 1,
              },
            },
          };
        }),
      selectCommit: (ref, sha, repositoryPath) =>
        set((state) => {
          const threadKey = scopedThreadKey(ref);
          const baseRef = branchBaseRef(state, threadKey);
          return {
            byThreadKey: {
              ...state.byThreadKey,
              [threadKey]: { kind: "commit", sha, baseRef },
            },
            branchBaseRefByThreadKey: { ...state.branchBaseRefByThreadKey, [threadKey]: baseRef },
            gitRepositoryPathByThreadKey: withGitRepositoryPath(
              state.gitRepositoryPathByThreadKey,
              threadKey,
              repositoryPath,
            ),
          };
        }),
      selectGitRepository: (ref, repositoryPath) =>
        set((state) => ({
          gitRepositoryPathByThreadKey: withGitRepositoryPath(
            state.gitRepositoryPathByThreadKey,
            scopedThreadKey(ref),
            repositoryPath,
          ),
        })),
      reconcileTurnSelection: (ref, availableTurnIds) => {
        const state = get();
        const threadKey = scopedThreadKey(ref);
        const previous = state.byThreadKey[threadKey];
        const latestTurnId = availableTurnIds[0];
        if (previous?.kind !== "turn" || availableTurnIds.includes(previous.turnId)) return;
        if (latestTurnId === undefined) {
          set(withScope(state, ref, state.defaultScope));
          return;
        }
        set({
          byThreadKey: {
            ...state.byThreadKey,
            [threadKey]: { ...previous, turnId: latestTurnId },
          },
        });
      },
      removeThread: (ref) =>
        set((state) => {
          const threadKey = scopedThreadKey(ref);
          if (
            !(threadKey in state.byThreadKey) &&
            !(threadKey in state.branchBaseRefByThreadKey) &&
            !(threadKey in state.gitRepositoryPathByThreadKey)
          ) {
            return state;
          }
          const { [threadKey]: _removed, ...byThreadKey } = state.byThreadKey;
          const { [threadKey]: _removedBaseRef, ...branchBaseRefByThreadKey } =
            state.branchBaseRefByThreadKey;
          const { [threadKey]: _removedRepository, ...gitRepositoryPathByThreadKey } =
            state.gitRepositoryPathByThreadKey;
          return { byThreadKey, branchBaseRefByThreadKey, gitRepositoryPathByThreadKey };
        }),
    }),
    {
      name: profileStorageKey("t3code:diff-panel-state:v1"),
      version: 3,
      migrate: migrateDiffPanelState,
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
      partialize: (state) => ({
        byThreadKey: state.byThreadKey,
        defaultScope: state.defaultScope,
        branchBaseRefByThreadKey: state.branchBaseRefByThreadKey,
        gitRepositoryPathByThreadKey: state.gitRepositoryPathByThreadKey,
      }),
    },
  ),
);

interface DiffPanelSessionStoreState {
  collapsedFileKeysByScopeKey: Record<string, ReadonlySet<string>>;
  // Every file present at a fold change; a file outside it starts folded as the default says.
  knownFileKeysByScopeKey: Record<string, ReadonlySet<string>>;
  updateCollapsedFileKeys: (
    scopeKey: string,
    fileKeys: ReadonlyArray<string>,
    defaults: ReadonlySet<string>,
    update: (current: ReadonlySet<string>) => ReadonlySet<string>,
  ) => void;
  // Null follows the diffIgnoreWhitespace setting until the panel toggle is used.
  ignoreWhitespace: boolean | null;
  setIgnoreWhitespace: (ignoreWhitespace: boolean) => void;
}

// Session-only so folds and the whitespace toggle survive right-panel switches without
// changing reload defaults.
export const useDiffPanelSessionStore = create<DiffPanelSessionStoreState>()((set) => ({
  collapsedFileKeysByScopeKey: {},
  knownFileKeysByScopeKey: {},
  updateCollapsedFileKeys: (scopeKey, fileKeys, defaults, update) =>
    set((state) => {
      const current = withNewFilesFolded(
        state.collapsedFileKeysByScopeKey[scopeKey],
        state.knownFileKeysByScopeKey[scopeKey],
        defaults,
      );
      const next = update(current);
      if (next === current) return state;
      const known = state.knownFileKeysByScopeKey[scopeKey] ?? [];
      return {
        collapsedFileKeysByScopeKey: { ...state.collapsedFileKeysByScopeKey, [scopeKey]: next },
        knownFileKeysByScopeKey: {
          ...state.knownFileKeysByScopeKey,
          [scopeKey]: new Set([...known, ...fileKeys]),
        },
      };
    }),
  ignoreWhitespace: null,
  setIgnoreWhitespace: (ignoreWhitespace) => set({ ignoreWhitespace }),
}));

export function selectThreadDiffPanelSelection(
  state: Pick<DiffPanelStoreState, "byThreadKey" | "defaultScope">,
  ref: ScopedThreadRef | null | undefined,
): DiffPanelSelection {
  const fallback = DEFAULT_SELECTIONS[state.defaultScope] ?? DEFAULT_SELECTIONS.branch;
  if (!ref) return fallback;
  return state.byThreadKey[scopedThreadKey(ref)] ?? fallback;
}

export function selectThreadBranchBaseRef(
  state: Pick<DiffPanelStoreState, "byThreadKey" | "branchBaseRefByThreadKey">,
  ref: ScopedThreadRef | null | undefined,
): string | null {
  return ref ? branchBaseRef(state, scopedThreadKey(ref)) : null;
}

export function selectThreadGitRepositoryPath(
  state: Pick<DiffPanelStoreState, "gitRepositoryPathByThreadKey">,
  ref: ScopedThreadRef | null | undefined,
): string | null {
  return ref ? (state.gitRepositoryPathByThreadKey[scopedThreadKey(ref)] ?? null) : null;
}

export function resolveToolCallDiffTarget(
  target: ToolCallDiffTarget,
  items: ReadonlyArray<ThreadStructureVisibleTurnItem>,
): ToolCallDiffTarget {
  const row = items.find(
    (row) => row.sourceThreadId === target.threadId && row.sourceItemId === target.itemId,
  );
  if (row?.item.type !== "file_change") return target;
  const revision = turnItemDetailRevision(row.item);
  return revision === target.revision ? target : { ...target, revision };
}
