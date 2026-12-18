// Binds evaluation task-set publication confirmation to the server-owned destination.

import { createHash } from "node:crypto";
import { normalizeEvaluationTarget } from "../platforms/opik-evaluation.ts";
import { type EvaluationTaskSetPublicationResult, EvaluationTaskSetPublisher } from "./publication.ts";
import { EvaluationTaskSetStore } from "./task-set.ts";
import type { EvaluationTarget, StoredEvaluationTaskSet } from "./types.ts";

const taskSetIdPattern = /^[a-f0-9]{64}$/;

/** Describes the exact local task set and destination shown before confirmation. */
export interface EvaluationPublicationPreview {
	consentId: string;
	target: EvaluationTarget;
	projectName: string;
	taskSet: StoredEvaluationTaskSet;
}

/** Identifies the task set and confirmation returned by a publication preview. */
export interface EvaluationPublicationConfirmation {
	taskSetId: string;
	consentId: string;
}

/** Carries an expected client error status from the publication service. */
export class EvaluationPublicationServiceError extends Error {
	readonly status: 400 | 404 | 409;

	constructor(status: 400 | 404 | 409, message: string) {
		super(message);
		this.name = "EvaluationPublicationServiceError";
		this.status = status;
	}
}

/** Previews, confirms, and reconciles task-set publication for one fixed server target. */
export class EvaluationPublicationService {
	private readonly target: EvaluationTarget;
	private readonly projectName: string;
	private readonly taskSetStore: EvaluationTaskSetStore;
	private readonly publisher: EvaluationTaskSetPublisher;

	constructor(agentDir: string, target: EvaluationTarget, projectName: string) {
		this.target = normalizeEvaluationTarget(target);
		if (!projectName || projectName.length > 150) throw new Error("Evaluation publication project name is invalid");
		this.projectName = projectName;
		this.taskSetStore = new EvaluationTaskSetStore(agentDir);
		this.publisher = new EvaluationTaskSetPublisher(agentDir);
	}

	/** Returns a stable local preview bound to this service's target and project. */
	async preview(taskSetId: string): Promise<EvaluationPublicationPreview> {
		validateTaskSetId(taskSetId);
		const taskSet = await this.readTaskSet(taskSetId);
		return {
			consentId: consentId(this.target, this.projectName, taskSet),
			target: { url: this.target.url, workspace: this.target.workspace },
			projectName: this.projectName,
			taskSet,
		};
	}

	/** Publishes only when the supplied preview still matches the fixed destination and task set. */
	async publish(
		input: EvaluationPublicationConfirmation,
		signal: AbortSignal,
	): Promise<EvaluationTaskSetPublicationResult> {
		validateTaskSetId(input.taskSetId);
		if (!taskSetIdPattern.test(input.consentId))
			throw new EvaluationPublicationServiceError(400, "Evaluation publication consent ID is invalid");
		signal.throwIfAborted();
		const taskSet = await this.readTaskSet(input.taskSetId);
		signal.throwIfAborted();
		if (input.consentId !== consentId(this.target, this.projectName, taskSet))
			throw new EvaluationPublicationServiceError(
				409,
				"Publication confirmation does not match the current preview",
			);
		return this.publisher.publish({
			taskSetId: taskSet.taskSetId,
			target: this.target,
			projectName: this.projectName,
			signal,
		});
	}

	/** Reconciles existing publication state after confirming the task set exists locally. */
	async reconcile(taskSetId: string, signal: AbortSignal): Promise<EvaluationTaskSetPublicationResult> {
		validateTaskSetId(taskSetId);
		signal.throwIfAborted();
		const taskSet = await this.readTaskSet(taskSetId);
		signal.throwIfAborted();
		return this.publisher.reconcile({
			taskSetId: taskSet.taskSetId,
			target: this.target,
			projectName: this.projectName,
			signal,
		});
	}

	private async readTaskSet(taskSetId: string): Promise<StoredEvaluationTaskSet> {
		const taskSet = await this.taskSetStore.read(taskSetId);
		if (!taskSet) throw new EvaluationPublicationServiceError(404, "Evaluation publication task set was not found");
		return taskSet;
	}
}

function validateTaskSetId(taskSetId: string): void {
	if (!taskSetIdPattern.test(taskSetId))
		throw new EvaluationPublicationServiceError(400, "Evaluation publication task-set ID is invalid");
}

function consentId(target: EvaluationTarget, projectName: string, taskSet: StoredEvaluationTaskSet): string {
	return createHash("sha256")
		.update(
			JSON.stringify([
				"personal-agent:opik:evaluation-publication-consent",
				1,
				target.url,
				target.workspace,
				projectName,
				taskSet.taskSetId,
				taskSet.contentHash,
			]),
			"utf8",
		)
		.digest("hex");
}
