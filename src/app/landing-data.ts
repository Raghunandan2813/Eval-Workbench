import { luna, sol } from "@/lib/ai-models";

// The landing page's example is one real test from 27 December 2026: the
// same 349 questions about orders, sent to two models in one request each
// and graded with Exact match. Only the rows marked wrong are kept here.
export const questions = 349;

// `right` counts the replies that match once the file's dates are fixed.
export const runs = [
  { name: luna.name, seconds: 19, usd: 0.0042, right: 346 },
  { name: sol.name, seconds: 41, usd: 0.0679, right: 349 },
];

// Keeps an order number, a date or a model's name on one line.
export const unbroken = (text: string) =>
  text.replaceAll(" ", "\u00a0").replaceAll("-", "\u2011");

export type WrongRow = {
  row: number;
  question: string;
  expected: string;
  got: string;
  // Both models gave this reply. Without it, only the first model did, and
  // the second one was right.
  both?: true;
  // What the right answer comes from, where the model was wrong.
  why?: string;
};

// A question's facts, what it asks, and how to answer it. Its order numbers
// and dates stay on one line.
export const questionParts = ({ question }: WrongRow) =>
  /^(.*?\.) ([^?]*\?) ?(.*)$/
    .exec(question)!
    .slice(1)
    .map((part) => part.replace(/ORD-\d+|\d+-\d+-\d+|YYYY-MM-DD/g, unbroken));

// The file's own mistake: the questions ask for YYYY-MM-DD, and the file
// had the answers as DD-MM-YYYY.
const dates: [row: number, date: string, order: string][] = [
  [8, "2025-01-01", "Travel pillow in Chennai"],
  [24, "2025-01-01", "Water bottle in Ahmedabad"],
  [87, "2025-01-01", "Travel pillow in Bengaluru"],
  [143, "2025-01-01", "Desk lamp in Chennai"],
  [152, "2025-01-01", "Sketchbook in Ahmedabad"],
  [171, "2025-01-01", "Luggage tag in Hyderabad"],
  [185, "2025-01-01", "Cushion cover in Kolkata"],
  [220, "2025-01-01", "Storage bin in Kolkata"],
  [236, "2025-01-01", "Cushion cover in Jaipur"],
  [255, "2025-01-01", "Water bottle in Pune"],
  [293, "2025-01-02", "Packing cubes in Pune"],
  [303, "2025-01-02", "Cushion cover in Hyderabad"],
  [345, "2025-01-02", "Luggage tag in Chennai"],
];
export const dateRows: WrongRow[] = dates.map(([row, date, order]) => ({
  row,
  question: `ORD-${String(row).padStart(6, "0")} on ${date} for ${order}. What is the order date in YYYY-MM-DD format?`,
  expected: date.split("-").reverse().join("-"),
  got: date,
  both: true,
}));

export const wrongRows: WrongRow[] = [
  {
    row: 2,
    question:
      "Quoted totals in INR are ORD-000002 (1980), ORD-000003 (934), ORD-000004 (825), ORD-000005 (1996). Which order has the highest total? For ties use the smallest order ID. Return the full ID.",
    expected: "ORD-000005",
    got: "ORD-000002",
    why: "The highest total is 1996, and it belongs to ORD-000005.",
  },
  {
    row: 74,
    question:
      "ORD-000074 (Cancelled, 1 unit), ORD-000075 (Returned, 1 unit), ORD-000076 (Delivered, 1 unit), ORD-000077 (Delivered, 1 unit). How many orders have status Returned? Count each qualifying order once.",
    expected: "1",
    got: "2",
    why: "Only ORD-000075 was returned. The others were cancelled or delivered.",
  },
  {
    row: 267,
    question:
      "ORD-000267 (Delivered, 2 units), ORD-000268 (Delivered, 3 units), ORD-000269 (Delivered, 3 units), ORD-000270 (Delivered, 1 unit). How many units across these four orders have status Delivered? Use 0 if none qualify.",
    expected: "9",
    got: "10",
    why: "All four were delivered: 2 + 3 + 3 + 1 makes 9 units.",
  },
  ...dateRows,
].sort((a, b) => a.row - b.row);
