import type {
  WorkflowQuestion,
  WorkflowRun,
  WorkflowRunSubject,
} from "@t3tools/contracts/workflow";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Stream from "effect/Stream";
import * as Workflows from "../../workflows/Workflows.ts";
import type { Access } from "./ProfileAccess.ts";

// Workflow definitions and repo automation are shared. A workflow about a
// conversation can repeat its title, questions and agent replies in the run.
export function profileWorkflows(
  host: Workflows.Workflows["Service"],
  access: Access,
): Workflows.Workflows["Service"] {
  if (!access.snapshot.enabled) return host;
  const subjectVisible = (subject: WorkflowRunSubject | undefined) =>
    subject?.kind !== "thread" ||
    access.canRead(
      Predicate.isObject(subject.address) && typeof subject.address.threadId === "string"
        ? subject.address.threadId
        : subject.key,
    );
  const questionVisible = ({ thread }: WorkflowQuestion) =>
    !thread || thread.environmentId !== null || access.canRead(thread.threadId);
  const visible = (run: WorkflowRun) => subjectVisible(run.subject);
  const select = <
    A extends {
      readonly runs: readonly WorkflowRun[];
      readonly questions: readonly WorkflowQuestion[];
    },
  >(
    snapshot: A,
  ) => {
    const runs = snapshot.runs.filter(visible);
    const ids = new Set(runs.map((run) => run.runId));
    return {
      ...snapshot,
      runs,
      questions: snapshot.questions.filter((q) => ids.has(q.runId) && questionVisible(q)),
    };
  };
  const get = Effect.fn("ProfileWorkflows.get")(function* (runId: string) {
    const detail = yield* host.get(runId);
    if (
      !visible(detail.run) ||
      !detail.references.every(subjectVisible) ||
      !detail.questions.every(questionVisible) ||
      detail.steps.some(
        (step) =>
          step.environmentId === null && step.threadId !== null && !access.canRead(step.threadId),
      )
    ) {
      return yield* new Workflows.WorkflowInputError({ problem: "Workflow run not found." });
    }
    return { ...detail, ...(detail.children ? { children: detail.children.filter(visible) } : {}) };
  });
  const watch = Workflows.wholeLists(host.watch).pipe(Stream.map(select));
  return {
    ...host,
    watch,
    get,
    counts: watch.pipe(
      Stream.map(({ runs, questions }) => ({
        total: runs.length,
        active: runs.filter((run) => run.endedAt === null).length,
        needsYou: questions.length + runs.filter((run) => run.status === "paused").length,
      })),
    ),
    about: (input) => host.about(input).pipe(Effect.map(select)),
    answer: (id, ...rest) =>
      get(id).pipe(
        Effect.catchTags({
          WorkflowRunNotFoundError: () =>
            Effect.fail(new Workflows.WorkflowInputError({ problem: "Workflow run not found." })),
        }),
        Effect.andThen(() => host.answer(id, ...rest)),
      ),
    resume: (id) => get(id).pipe(Effect.andThen(() => host.resume(id))),
    cancel: (id, reason) => get(id).pipe(Effect.andThen(() => host.cancel(id, reason))),
  };
}
