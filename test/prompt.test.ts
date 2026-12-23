import { describe, expect, it } from "vitest";

import {
	buildPlanOverview,
	buildStepPrompt,
	expandTaskPlaceholders,
	hasTaskPlaceholder,
	type StepPrompt,
} from "../src/prompt.ts";

function basePrompt(overrides: Partial<StepPrompt> = {}): StepPrompt {
	return {
		goal: "g",
		stepTitle: "t",
		stepTask: "k",
		stepNumber: 1,
		stepCount: 3,
		planOverview: "- [running] s1: t",
		...overrides,
	};
}

describe("buildStepPrompt / buildPlanOverview", () => {
	it("builds overview lines", () => {
		const overview = buildPlanOverview([
			{ id: "s1", title: "A", status: "done" },
			{ id: "s2", title: "B", status: "running" },
		]);
		expect(overview).toBe("- [done] s1: A\n- [running] s2: B");
	});

	it("omits context section when empty", () => {
		const prompt = buildStepPrompt(basePrompt());
		expect(prompt).not.toContain("Context from the orchestrator");
	});

	it("omits context section when blank", () => {
		const prompt = buildStepPrompt(basePrompt({ parentContext: "   \n  " }));
		expect(prompt).not.toContain("Context from the orchestrator");
	});

	it("includes context section when parent context is present", () => {
		const prompt = buildStepPrompt(basePrompt({ parentContext: "  review notes  " }));
		expect(prompt).toContain("## Context from the orchestrator");
		expect(prompt).toContain("review notes");
	});

	it("includes goal, step header, and reporting sections", () => {
		const prompt = buildStepPrompt(basePrompt({ stepNumber: 2, stepCount: 5, stepTitle: "My step" }));
		expect(prompt).toContain("# Subagent step 2/5");
		expect(prompt).toContain("## Your step: My step");
		expect(prompt).toContain("## Overall goal");
		expect(prompt).toContain("## Plan status");
		expect(prompt).toContain("- [running] s1: t");
		expect(prompt).toContain("## Reporting");
	});

	it("builds empty overview for no steps", () => {
		expect(buildPlanOverview([])).toBe("");
	});
});
describe("handoff section (Results of previous steps)", () => {
	it("includes one section per previous report, in order", () => {
		const prompt = buildStepPrompt(
			basePrompt({
				stepNumber: 3,
				stepCount: 3,
				previousResults: [
					{ stepId: "s1", stepTitle: "Step one", text: "Report A." },
					{ stepId: "s2", stepTitle: "Step two", text: "Report B." },
				],
			}),
		);
		expect(prompt).toContain(
			["## Results of previous steps", "", "### s1 — Step one", "", "Report A.", "", "### s2 — Step two", "", "Report B."].join("\n"),
		);
	});

	it("omits the section when there are no previous results", () => {
		expect(buildStepPrompt(basePrompt())).not.toContain("Results of previous steps");
		expect(buildStepPrompt(basePrompt({ previousResults: [] }))).not.toContain("Results of previous steps");
		expect(buildStepPrompt(basePrompt({ previousResults: [{ stepId: "s1", stepTitle: "A", text: "   " }] }))).not.toContain(
			"Results of previous steps",
		);
	});

	it("marks truncated sections with the full-report hint", () => {
		const prompt = buildStepPrompt(
			basePrompt({ previousResults: [{ stepId: "s1", stepTitle: "A", text: "Long…", truncated: true }] }),
		);
		expect(prompt).toContain('_(truncated — full report: substeps_result { step: "s1" })_');
	});

	it("places the section between the orchestrator context and the plan status", () => {
		const prompt = buildStepPrompt(
			basePrompt({
				stepTask: "The task",
				parentContext: "Parent notes",
				previousResults: [{ stepId: "s1", stepTitle: "A", text: "Report A." }],
			}),
		);
		const task = prompt.indexOf("The task");
		const handoff = prompt.indexOf("## Results of previous steps");
		const context = prompt.indexOf("## Context from the orchestrator");
		const status = prompt.indexOf("## Plan status");
		expect(task).toBeLessThan(context);
		expect(context).toBeLessThan(handoff);
		expect(handoff).toBeLessThan(status);
	});

	it("deterministic snapshot of a handoff prompt", () => {
		const prompt = buildStepPrompt(
			basePrompt({
				stepNumber: 2,
				stepCount: 2,
				stepTitle: "Review",
				stepTask: "Review the diff.",
				planOverview: "- [done] s1: Build\n- [running] s2: Review",
				previousResults: [{ stepId: "s1", stepTitle: "Build", text: "Built everything." }],
			}),
		);
		expect(prompt).toBe(
			[
				"# Subagent step 2/2",
				"",
				"You are a subagent executing exactly one step of a larger plan. You have a clean context:",
				"everything you need is in this message. Work autonomously until the step is complete,",
				"then finish. Your final message is read by the orchestrating agent, not the user.",
				"",
				"## Overall goal",
				"g",
				"",
				"## Your step: Review",
				"Review the diff.",
				"",
				"## Results of previous steps",
				"",
				"### s1 — Build",
				"",
				"Built everything.",
				"",
				"## Plan status",
				"- [done] s1: Build",
				"- [running] s2: Review",
				"",
				"## Reporting",
				"When done, end with a concise report:",
				"- What you did and what the outcome was",
				"- Files created/changed (paths)",
				"- Commands/tests run and their results",
				"- Open questions or issues the orchestrator should know about",
			].join("\n"),
		);
	});
});

describe("retry feedback section", () => {
	it("includes the previous failure and its reason", () => {
		const prompt = buildStepPrompt(
			basePrompt({ retryFeedback: { attempt: 1, reason: "model exploded" } }),
		);
		expect(prompt).toContain("## Previous attempt (attempt 1 failed)");
		expect(prompt).toContain("A previous attempt failed with:");
		expect(prompt).toContain("model exploded");
		expect(prompt).toContain("do not repeat completed side effects");
	});

	it("is omitted when there is no retryFeedback", () => {
		const prompt = buildStepPrompt(basePrompt());
		expect(prompt).not.toContain("A previous attempt failed with:");
	});
});

describe("expandTaskPlaceholders", () => {
	it("replaces {previous} and {steps.sN}/{steps.N}", () => {
		const resolved: string[] = [];
		const out = expandTaskPlaceholders("Use {previous} and {steps.s2} and {steps.1}.", (ref) => {
			resolved.push(ref);
			return `<${ref}>`;
		});
		expect(out).toBe("Use <previous> and <s2> and <1>.");
		expect(resolved).toEqual(["previous", "s2", "1"]);
	});

	it("returns templates without placeholders untouched", () => {
		expect(expandTaskPlaceholders("Plain task.", () => "x")).toBe("Plain task.");
		expect(hasTaskPlaceholder("{stuff}")).toBe(false);
		expect(hasTaskPlaceholder("{previous}")).toBe(true);
		expect(hasTaskPlaceholder("{steps.s1}")).toBe(true);
	});

	it("never re-expands inserted content", () => {
		const out = expandTaskPlaceholders("A {previous} B", () => "text with {steps.s1} inside");
		expect(out).toBe("A text with {steps.s1} inside B");
	});
});

describe("step kinds in the prompt (2.2)", () => {
	it("work/undefined keeps the plain reporting section", () => {
		const plain = buildStepPrompt(basePrompt());
		const work = buildStepPrompt(basePrompt({ stepKind: "work" }));
		for (const prompt of [plain, work]) {
			expect(prompt).toContain("## Reporting");
			expect(prompt).toContain("- What you did and what the outcome was");
			expect(prompt).not.toContain("## Role: reviewer");
			expect(prompt).not.toContain("## Role: researcher");
			expect(prompt).not.toContain("Verdict: pass");
		}
	});

	it("review steps get the reviewer role and the verdict/issues output contract", () => {
		const prompt = buildStepPrompt(basePrompt({ stepKind: "review" }));
		expect(prompt).toContain("## Role: reviewer");
		expect(prompt).toContain("evaluate the work handed to you");
		expect(prompt).toContain("Do not fix issues yourself");
		expect(prompt).toContain("`Verdict: pass` or `Verdict: fail`");
		expect(prompt).toContain("`## Issues`");
		expect(prompt).toContain("## Reporting");
		// Verdict contract replaces the generic work-reporting bullets.
		expect(prompt).not.toContain("- Files created/changed (paths)");
	});

	it("research steps get the researcher role and stay report-shaped", () => {
		const prompt = buildStepPrompt(basePrompt({ stepKind: "research" }));
		expect(prompt).toContain("## Role: researcher");
		expect(prompt).toContain("read-only research step");
		expect(prompt).toContain("bash is not available");
		expect(prompt).toContain("- What you did and what the outcome was");
		expect(prompt).not.toContain("Verdict");
	});

	it("the plan overview carries kind badges", () => {
		expect(
			buildPlanOverview([
				{ id: "s1", title: "Build", status: "done", kind: "work" },
				{ id: "s2", title: "Review", status: "pending", kind: "review" },
				{ id: "s3", title: "Research", status: "pending", kind: "research" },
				{ id: "s4", title: "Legacy", status: "pending" },
			]),
		).toBe("- [done] s1: Build\n- [pending] s2: Review [review]\n- [pending] s3: Research [research]\n- [pending] s4: Legacy");
	});
});

describe("agent section (2.4)", () => {
	const base = {
		goal: "G",
		stepTitle: "Review it",
		stepTask: "Do it",
		stepNumber: 1,
		stepCount: 1,
		planOverview: "- [pending] s1: Review it",
	};

	it("includes the agent name + description when resolved", () => {
		const prompt = buildStepPrompt({ ...base, agent: { name: "reviewer", description: "Reviews against the goal" } });
		expect(prompt).toContain("## Agent: reviewer");
		expect(prompt).toContain("Reviews against the goal");
		expect(prompt).toContain('.pi/agents');
	});

	it("omits the description line when the agent has none", () => {
		const prompt = buildStepPrompt({ ...base, agent: { name: "plain" } });
		expect(prompt).toContain("## Agent: plain");
		expect(prompt.split("## Agent: plain")[1].split("##")[0].trim().endsWith(".")).toBe(true);
	});

	it("is omitted entirely without an agent", () => {
		const prompt = buildStepPrompt(base);
		expect(prompt).not.toContain("## Agent:");
	});
});

	it("the plan overview carries agent badges", () => {
		const overview = buildPlanOverview([
			{ id: "s1", title: "Scout", status: "done" },
			{ id: "s2", title: "Review", status: "pending", kind: "review", agent: "reviewer" },
		]);
		expect(overview).toContain("- [pending] s2: Review [review] @reviewer");
		expect(overview).toContain("- [done] s1: Scout");
	});

describe("output contract in the prompt (2.3)", () => {
	it("a json contract renders a validated contract section", () => {
		const prompt = buildStepPrompt(
			basePrompt({ output: { kind: "json", schema: { required: ["summary"], description: "Short report." } } }),
		);
		expect(prompt).toContain("## Output contract (validated)");
		expect(prompt).toContain('"summary"');
		expect(prompt).toContain("Short report.");
		expect(prompt).toContain("one automatic retry");
		// The reporting section points at the contract.
		expect(prompt).toContain("Produce the report as JSON that satisfies the output contract above");
		expect(prompt).not.toContain("- Files created/changed (paths)");
	});

	it("a verdict contract keeps the review reporting shape", () => {
		const prompt = buildStepPrompt(basePrompt({ stepKind: "review", output: { kind: "verdict" } }));
		expect(prompt).toContain("## Output contract (validated)");
		expect(prompt).toContain("End with a concise review report that satisfies the output contract above:");
		expect(prompt).toContain("FIRST line");
	});

	it("no contract → no contract section", () => {
		expect(buildStepPrompt(basePrompt())).not.toContain("## Output contract");
	});

	it("the plan overview marks contracted steps", () => {
		expect(
			buildPlanOverview([
				{ id: "s1", title: "A", status: "done" },
				{ id: "s2", title: "B", status: "pending", output: { format: "json" } },
			]),
		).toBe("- [done] s1: A\n- [pending] s2: B {json}");
	});
});
