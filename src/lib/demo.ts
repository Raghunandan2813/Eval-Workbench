import type { Dataset, Run } from "./db/schema";
import { models } from "./eval";
const labels = ["Billing", "Shipping", "Account"];
export const demo: Dataset = {
  id: "support",
  name: "Support ticket routing",
  createdAt: "2026-01-01",
  cases: [
    { input: "I was charged twice", expected: "Billing" },
    { input: "My parcel has not arrived", expected: "Shipping" },
    { input: "Reset my password", expected: "Account" },
    { input: "Cancel my subscription", expected: "Billing" },
    { input: "Can I have a receipt?", expected: "Billing" },
    { input: "Change my delivery address", expected: "Shipping" },
    { input: "I cannot sign in", expected: "Account" },
    { input: "Refund my order", expected: "Billing" },
    { input: "Update my card", expected: "Billing" },
    { input: "Where is my tracking code?", expected: "Shipping" },
    { input: "Delete my profile", expected: "Account" },
    { input: "My payment failed", expected: "Billing" },
    { input: "Is express shipping available?", expected: "Shipping" },
    { input: "How do I change my email?", expected: "Account" },
    { input: "My invoice is incorrect", expected: "Billing" },
    { input: "The box arrived damaged", expected: "Shipping" },
    { input: "I forgot my username", expected: "Account" },
    { input: "Can I pay annually?", expected: "Billing" },
    { input: "When will this ship?", expected: "Shipping" },
    { input: "Enable two-factor authentication", expected: "Account" },
  ].map((c, position) => ({
    ...c,
    position,
    id: "case" + position,
    datasetId: "support",
  })),
};
export const samples: Run[] = [
  [4, 15],
  [1, 4, 7, 12, 18],
  [0, 2, 4, 7, 9, 11, 14],
].map((miss, i) => {
  const id = "sample-" + (3 - i);
  return {
    id,
    datasetId: demo.id,
    createdAt: "2026-01-0" + (4 - i),
    model: models[i === 2 ? 0 : 1],
    grader: "exact",
    status: "completed",
    prompt:
      [
        "Use Billing for payments and refunds, Shipping for order delivery, Account for login and profile. Output only the label. Ticket: ",
        "Classify as Billing, Shipping or Account. Return only the label: ",
        "Choose Billing, Shipping or Account: ",
      ][i] + "{{input}}",
    results: demo.cases.map((c, j) => ({
      id: id + c.id,
      runId: id,
      caseId: c.id,
      passed: !miss.includes(j),
      output: miss.includes(j)
        ? labels[(labels.indexOf(c.expected!) + 1) % 3]
        : c.expected!,
      error: null,
      latency: 128 + ((j * 17) % 120) - i * 30,
      tokensIn: 36 - i * 8 + (j % 7),
      tokensOut: 2,
    })),
  };
});
