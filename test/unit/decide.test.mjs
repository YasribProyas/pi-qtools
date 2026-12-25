import assert from "node:assert/strict";
import { test } from "node:test";
import { decide, decisionBody, formatAnswer, percent } from "../../src/decide.ts";
import { json, plan, stubFetch } from "./helpers.mjs";

const questions = [
	{ id: "team", type: "choice", question: "Which team?", options: ["billing: payments and refunds", "technical: faults", "other"] },
	{ id: "escalate", type: "yes_no", question: "Page someone now?" },
	{ id: "severity", type: "score", question: "How bad?", options: ["minor", "partly broken", "down", "data loss"] },
];
// The response example from Alibaba's API reference, with its legend in English.
const reply = {
	model: "decision-model",
	answers: {
		team: { type: "choice", choice: "billing", confidence: 0.88, probabilities: { technical: 0.06, billing: 0.94 } },
		escalate: { type: "noul", noul: 0.99 },
		severity: { type: "score", score: 2.25, confidence: 0.91, legend: { 0: "minor", 1: "partly broken", 2: "down", 3: "data loss" }, probabilities: { 0: 0, 1: 0.01, 2: 0.73, 3: 0.26 } },
	},
	usage: { input_tokens: 125 },
};

test("the documented request is sent", async (t) => {
	const calls = stubFetch(t, () => json(reply));
	await decide(plan, { input: "Paid, but nothing arrived", questions, images: ["https://h/a.png"] });
	assert.equal(calls[0].url, "https://q.test/compatible-mode/v1/systemone");
	assert.deepEqual(calls[0].body, {
		model: "decision-model",
		state: "Paid, but nothing arrived",
		images: [{ url: "https://h/a.png" }],
		questions: {
			team: { type: "choice", instructions: "Which team?", criteria: { billing: "payments and refunds", technical: "faults", other: "other" } },
			escalate: { type: "noul", instructions: "Page someone now?" },
			severity: { type: "score", instructions: "How bad?", criteria: ["minor", "partly broken", "down", "data loss"] },
		},
	});
});

test("the documented answers are readable, and yes/no is the probability of yes", async (t) => {
	stubFetch(t, () => json(reply));
	const r = await decide(plan, { input: "x", questions });
	assert.deepEqual(r.answers.map(formatAnswer), [
		"team: billing (94%); confidence 0.88; others: technical 6%",
		"escalate: yes (99%); others: no 1%",
		"severity: down (73%); average level 2.25, counting from 0; confidence 0.91; others: data loss 26%, partly broken 1%, minor 0%",
	]);
	stubFetch(t, () => json({ answers: { escalate: { type: "noul", noul: 0.02 } } }));
	const no = await decide(plan, { input: "x", questions });
	assert.match(formatAnswer(no.answers[0]), /^escalate: no \(98%\)/);
	assert.deepEqual(no.missing, ["team", "severity"]);
});

test("percentages never claim certainty the model did not give", () => {
	assert.deepEqual([0, 0.0002, 0.5, 0.9978, 1].map(percent), ["0%", "<1%", "50%", ">99%", "100%"]);
});

test("impossible questions are refused before anything is sent", () => {
	const ask = (q, images) => () => decisionBody({ input: "x", questions: q, images });
	assert.throws(ask([]), /1 to 16/);
	assert.throws(ask(Array.from({ length: 17 }, (_, i) => ({ id: `q${i}`, type: "yes_no", question: "?" }))), /1 to 16/);
	assert.throws(ask([questions[1], questions[1]]), /its own id/);
	assert.throws(ask([{ id: "a", type: "choice", question: "?" }]), /"a" is a choice, so it needs 2 to 255/);
	assert.throws(ask([{ id: "a", type: "choice", question: "?", options: ["x: 1", "x: 2"] }]), /same option twice/);
	assert.throws(ask([questions[1]], Array(5).fill("u")), /At most 4/);
	const urls = decisionBody({ input: "x", questions: [{ id: "a", type: "choice", question: "?", options: ["https://a.b", "10:30"] }] });
	assert.deepEqual(urls.questions.a.criteria, { "https://a.b": "https://a.b", "10:30": "10:30" });
});

test("an empty or refused reply is an error that says why", async (t) => {
	stubFetch(t, () => json({ answers: {} }));
	await assert.rejects(decide(plan, { input: "x", questions }), /no answers/);
	stubFetch(t, () => json({ code: "InvalidParameter", message: "[IMAGE_FORMAT_UNSUPPORTED] not PNG" }, 400));
	await assert.rejects(decide(plan, { input: "x", questions }), /IMAGE_FORMAT_UNSUPPORTED/);
});
