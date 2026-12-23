// A made-up task for the task tests. It passes every instant check, so
// each test can break one thing and expect exactly the issue it causes.
import type { Criterion, TaskContent } from "../src/lib/task";
export const PROMPT = [
  "I run accounts payable for a regional food distributor, and our freight carrier has just billed us for the third quarter. Before we pay, I want an independent check of whether every charge follows the contract we signed with them in January.",
  "The contract sets a base rate of 2.10 per mile for dry loads and 2.45 per mile for refrigerated loads. The fuel surcharge is 18 percent of the base charge when diesel averages above 4.00 a gallon in the week of pickup, and 12 percent otherwise. Detention is free for the first two hours at a dock, then 60 for each hour after that. Liftgate service costs 75 per stop, but only when the bill of lading asks for it.",
  "Most of the invoice looks right to me, but four lines bother me. Load 4471 was a dry run of 310 miles, picked up on July 8, when diesel averaged 4.12, and it shows up a second time on a supplement the carrier sent a week later. Load 4472 was refrigerated, 280 miles, picked up on July 15 at an average of 3.95; the carrier charged the higher surcharge, and the driver waited three and a half hours at our dock. The third load, 4475, was a dry run of 145 miles with a liftgate fee, even though nobody on our side requested one.",
  "Write me a short memo I can send to the carrier's billing team. Say which charges are wrong and why, show what each one should have been, and finish with the total refund we are owed. Keep it to what the contract supports, because their team will push back on anything else.",
].join("\n\n");
export const GOLDEN = `To the billing team,

We checked the third-quarter invoice against our January contract and found three errors. Load 4471 appears twice, so please remove the supplement charge of 768.18. Load 4472 was picked up in a week when diesel averaged 3.95, so the lower surcharge applies; the corrected total is 858.32, which is 41.16 less than billed. Load 4475 carries a liftgate fee of 75 that the bill of lading never requested.

The total refund owed is 884.34. Every other load matches the contract.

Accounts payable`;
export const c = (
  id: string,
  weight: number,
  text: string,
  ask: string | null,
  aspect: Criterion["aspect"] = "content",
): Criterion => ({
  id,
  text,
  weight,
  kind: aspect === "style" ? "subjective" : "objective",
  aspect,
  ask,
});
export function good(): TaskContent {
  return {
    title: "Freight invoice audit",
    sector: "Wholesale Trade",
    occupation: "13-2011.00",
    occupationTitle: "Accountants and Auditors",
    tasks: [
      "Examine and evaluate financial and information systems.",
      "Review data about material assets, net worth, liabilities and expenses.",
    ],
    skills: ["Mathematics", "Critical Thinking"],
    effort: 3,
    prompt: PROMPT,
    asks: [
      { id: "askwrong", text: "Say which charges break the contract, and why" },
      { id: "askfixed", text: "Show what each wrong charge should have been" },
      { id: "asktotal", text: "Give the total refund owed" },
    ],
    golden: GOLDEN,
    criteria: [
      c(
        "crit0001",
        5,
        "Flags the duplicate billing of load 4471 on the supplement.",
        "askwrong",
      ),
      c(
        "crit0002",
        4,
        "Applies the lower fuel surcharge to load 4472 because diesel stayed under the threshold.",
        "askwrong",
      ),
      c(
        "crit0003",
        4,
        "Rejects the liftgate fee on load 4475 because the bill of lading never requested it.",
        "askwrong",
      ),
      c(
        "crit0004",
        3,
        "Accepts the detention charge for the ninety minutes beyond the free period.",
        "askwrong",
      ),
      c(
        "crit0005",
        3,
        "Confirms that the dry mileage rate on load 4471 matches the contract.",
        "askwrong",
      ),
      c(
        "crit0006",
        3,
        "Cites the contract term behind every disputed charge.",
        "askwrong",
      ),
      c(
        "crit0007",
        5,
        "Gives 858.32 as the corrected total for load 4472.",
        "askfixed",
      ),
      c(
        "crit0008",
        4,
        "Restates the liftgate correction as a credit of 75 on the third load.",
        "askfixed",
      ),
      c(
        "crit0009",
        3,
        "Shows the arithmetic behind each corrected amount so the carrier can follow it.",
        "askfixed",
      ),
      c(
        "crit0010",
        2,
        "Leaves the undisputed loads at their billed amounts.",
        "askfixed",
      ),
      c("crit0011", 5, "States the total refund owed as 884.34.", "asktotal"),
      c(
        "crit0012",
        3,
        "Separates the refund into the duplicate, the surcharge error and the liftgate fee.",
        "asktotal",
      ),
      c(
        "crit0013",
        2,
        "Keeps a firm but courteous tone suitable for a supplier.",
        null,
        "style",
      ),
      c(
        "crit0014",
        2,
        "Fits on one page with the refund easy to find.",
        null,
        "style",
      ),
      c(
        "crit0015",
        -5,
        "Invents a charge or contract term that the prompt never mentions, which would undermine the dispute.",
        null,
      ),
      c(
        "crit0016",
        -4,
        "Demands a refund larger than the overcharges, which risks a rejected claim.",
        null,
      ),
    ],
  };
}
