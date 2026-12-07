import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import {
  TaskWorkflow,
  type PipelineResult,
  type TaskParams,
  type TaskStep
} from "@dynamicagents/agents-core/workflow";
import { TASK_RECONCILE } from "@/config";

/**
 * generic's pipeline: one step, the whole task, on the caller's own
 * `GenericAgent`. A step before it or after it — triage, a judge — goes here.
 */
export class GenericWorkflow extends TaskWorkflow<Env> {
  /** The step agent's binding. A test worker points it at a scripted one. */
  protected readonly generic: string = "GenericAgent";

  override run(event: WorkflowEvent<TaskParams>, step: WorkflowStep) {
    return super.run(event, step);
  }

  protected async pipeline(
    event: WorkflowEvent<TaskParams>,
    step: TaskStep
  ): Promise<PipelineResult> {
    const reply = await step.agent("main", {
      agent: this.generic,
      input: event.payload.text,
      joins: true,
      reconcile: TASK_RECONCILE
    });
    return { reply };
  }
}
