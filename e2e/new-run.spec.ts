import { test, expect, upload } from "./fixtures";

test("the run form fills in the dataset's columns and needs a key to start", async ({
  page,
}) => {
  const id = await upload(
    page,
    "E2E questions",
    [
      "question,context,expected",
      "What is the capital of Japan?,Geography,Tokyo",
      "What is 3 + 4?,Math,7",
    ].join("\n"),
  );
  await page.getByRole("link", { name: "New run" }).click();
  await expect(page).toHaveURL(
    (url) =>
      url.pathname === "/runs/new" && url.searchParams.get("dataset") === id,
  );
  await expect(
    page.getByRole("heading", { level: 1, name: "New run", exact: true }),
  ).toBeVisible();
  const field = (name: string) =>
    page.getByRole("combobox", { name, exact: true });
  await expect(field("Dataset")).toHaveValue(id);

  // Local storage has no chatbot connections, so only models are offered.
  await expect(field("Model")).toBeVisible();
  await expect(page.getByText("Model or chatbot")).toHaveCount(0);
  await expect(page.getByText("To test your own chatbot")).toHaveCount(0);

  // Each input column has its own placeholder in the prompt.
  await expect(page.getByRole("textbox", { name: "Prompt" })).toHaveValue(
    "Answer with just the answer.\nquestion: {{question}}\ncontext: {{context}}",
  );
  await expect(
    page.getByText(
      "Use {{question}} and {{context}} where each row's values go.",
    ),
  ).toBeVisible();
  // A version label is optional and short, like v2 or new-prompt.
  const label = page.getByRole("textbox", { name: "Version label (optional)" });
  await expect(label).toHaveValue("");
  await expect(label).toHaveAttribute("maxlength", "40");
  // Model runs start with Exact match. Chatbot runs start with Contains.
  await expect(field("Grader")).toHaveValue("exact");

  // Without an API key, the run can't start, and the form says why.
  await expect(
    page.getByText("Add a key or choose another model."),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Start run" })).toBeDisabled();

  // OpenAI and Claude models are offered too, with the same modes.
  const mode = field("Evaluation mode");
  for (const [model, key] of [
    ["OpenAI · GPT-6 Luna", "Select an OpenAI key"],
    ["OpenAI · GPT-6.2 Sol", "Select an OpenAI key"],
    ["Anthropic · Claude Haiku 5.5", "Select an Anthropic key"],
    ["Anthropic · Claude Opus 5.6", "Select an Anthropic key"],
  ]) {
    await field("Model").selectOption({ label: model });
    await expect(field("API key").locator("option:checked")).toHaveText(key);
    await expect(mode).toHaveValue("independent");
    await expect(
      page.getByRole("button", { name: "Start run" }),
    ).toBeDisabled();
  }
  await mode.selectOption("large");
  await expect(page.getByText("can take up to 4 minutes")).toBeVisible();
});
