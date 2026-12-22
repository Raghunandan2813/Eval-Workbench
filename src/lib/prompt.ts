// Prompt placeholders. {{input}} is always a row's first input, as in every
// run before V1.3. A multi-column dataset also names each input column, so
// "question" and "context" columns give {{question}} and {{context}}.
// No server imports: the run form and the upload form use these too.
import type { TableColumns } from "./db/schema";

export type PromptRow = {
  input: string;
  extra?: { inputs?: string[] } | null;
};

// Lowercase letters, digits and underscores only. Anything else between
// braces, such as JSON in a few-shot example, stays plain text.
const PLACEHOLDER = /\{\{([a-z0-9_]+)\}\}/g;
const INPUT = "{{input}}";

// One name per input column, in the dataset's column order. Accents are
// dropped ("Café" reads cafe) and other symbols removed. A column whose
// name has no usable letters gets input_2, input_3… by its position.
// A repeated name gets _2, _3… so every column has its own placeholder.
export function placeholderNames(inputs: readonly string[]): string[] {
  const used = new Set(["input"]);
  return inputs.map((column, i) => {
    const base =
      column
        .toLowerCase()
        .normalize("NFKD")
        .replace(/\p{M}+/gu, "")
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "") || (i ? "input_" + (i + 1) : "input");
    // {{input}} names the first column and never another one.
    if (!i) {
      used.add(base);
      return base;
    }
    let name = base;
    for (let n = 2; used.has(name); n++) name = base + "_" + n;
    used.add(name);
    return name;
  });
}

// The names a dataset offers. Uploads before V1.2, and files with one
// input and at most one answer column, keep no column names: they have
// only {{input}}.
export function datasetPlaceholders(
  columns: Pick<TableColumns, "inputs"> | null | undefined,
): string[] {
  return columns ? placeholderNames(columns.inputs) : [];
}

// "{{a}}", "{{a}} and {{b}}", "{{a}}, {{b}} and {{c}}".
export function placeholderList(names: readonly string[], last = "and") {
  const tags = names.map((name) => "{{" + name + "}}");
  return tags.length < 2
    ? (tags[0] ?? "")
    : tags.slice(0, -1).join(", ") + " " + last + " " + tags.at(-1);
}

// Where a row's values go in a default prompt: its one placeholder, or a
// labelled line for each input column. Braces in a column name are left
// out so a label can never read as a placeholder. The run form and the
// CI/CD API start chatbot runs with this message.
export function rowSlots(inputs: readonly string[], placeholders: string[]) {
  if (placeholders.length < 2)
    return "{{" + (placeholders[0] ?? "input") + "}}";
  return inputs
    .map(
      (column, i) =>
        column.replace(/[{}]/g, "") + ": {{" + placeholders[i] + "}}",
    )
    .join("\n");
}

// Null when the template can run on a dataset with these placeholder
// names. Otherwise a message that says how to fix the prompt.
export function promptProblem(
  template: string,
  names: readonly string[],
): string | null {
  // Unchanged rule for datasets without column names.
  if (!names.length)
    return template.split(INPUT).length === 2
      ? null
      : "Include exactly one {{input}} in your prompt.";
  // Each column at most once, so a request never repeats a cell.
  const seen = new Map<number, string>();
  for (const [, name] of template.matchAll(PLACEHOLDER)) {
    const column = name === "input" ? 0 : names.indexOf(name);
    if (column < 0)
      return `This dataset has no {{${name}}} column. Use ${placeholderList(names, "or")}.`;
    const earlier = seen.get(column);
    if (earlier === name) return `Use {{${name}}} only once in your prompt.`;
    if (earlier !== undefined)
      return `{{${earlier}}} and {{${name}}} are the same column. Use one of them.`;
    seen.set(column, name);
  }
  return seen.size
    ? null
    : `Include ${names.length > 1 ? "at least one of " : ""}${placeholderList(names, "or")} in your prompt.`;
}

export type CompiledPrompt = {
  // True when the template names columns other than {{input}}, so a
  // grouped request sends each row's named fields, not a single input.
  named: boolean;
  render: (row: PromptRow) => string;
  fields: (row: PromptRow) => Record<string, string>;
};

// Parse a template once, then fill it for many rows. A cell is inserted
// as-is and never scanned again, so a cell containing {{context}} stays
// text. Without names the template is filled exactly as before V1.3.
export function compilePrompt(
  template: string,
  names?: readonly string[],
): CompiledPrompt {
  if (!names?.length)
    return {
      named: false,
      render: (row) => template.replaceAll(INPUT, () => row.input),
      fields: (row) => ({ input: row.input }),
    };
  const parts: string[] = [];
  const slots: number[] = [];
  const used: [name: string, column: number][] = [];
  let at = 0;
  for (const match of template.matchAll(PLACEHOLDER)) {
    const name = match[1];
    const column = name === "input" ? 0 : names.indexOf(name);
    // A run checked by promptProblem has no unknown names. One that
    // wasn't keeps the text, as a template without placeholders would.
    if (column < 0) continue;
    parts.push(template.slice(at, match.index));
    slots.push(column);
    if (!used.some(([known]) => known === name)) used.push([name, column]);
    at = match.index + match[0].length;
  }
  parts.push(template.slice(at));
  const cell = (row: PromptRow, column: number) =>
    column ? (row.extra?.inputs?.[column - 1] ?? "") : row.input;
  return {
    named: used.some(([name]) => name !== "input"),
    render(row) {
      let text = parts[0];
      for (let i = 0; i < slots.length; i++)
        text += cell(row, slots[i]) + parts[i + 1];
      return text;
    },
    // Object.fromEntries makes own properties, whatever the names are.
    fields: (row) =>
      Object.fromEntries(
        used.map(([name, column]) => [name, cell(row, column)]),
      ),
  };
}
