export type Balance = { limit: number; remaining: number };
export type DailyQuota = {
  day: string;
  runs: Balance;
  cases: Balance | null;
  uploads: Balance | null;
};

export function balance(limit: number, used: number): Balance {
  return { limit, remaining: Math.max(0, limit - used) };
}

const number = (n: number) => n.toLocaleString("en-US");

export function runProblem(remaining: number) {
  return remaining === 0
    ? "You have no runs left today. Your run allowance resets at midnight UTC."
    : "";
}

export function caseProblem(cases: Balance | null, size: number) {
  if (!cases || size <= cases.remaining) return "";
  if (size > cases.limit) {
    const advice = cases.remaining === 0
      ? "No cases remain today. After midnight UTC, split the dataset or ask your administrator to raise the limit."
      : "Choose a smaller dataset or contact your administrator.";
    return `This run needs ${number(size)} cases. The workspace daily limit is ${number(cases.limit)}. ${advice}`;
  }
  if (cases.remaining === 0)
    return `This run needs ${number(size)} cases. The workspace has 0 left today. The shared daily limit is ${number(cases.limit)} cases. Try again after midnight UTC.`;
  return `This run needs ${number(size)} cases. The workspace has ${number(cases.remaining)} left today. Choose a smaller dataset or wait until midnight UTC.`;
}

// The shared dispatch rate is an upper bound. Once answers arrive, include
// the observed time per case if it is slower than the configured rate.
export function timeEstimate(
  count: number,
  rpm: number,
  elapsedMs = 0,
  completed = 0,
) {
  if (count <= 0) return "0 sec";
  const ms =
    count * Math.max(60000 / rpm, completed > 0 ? elapsedMs / completed : 0);
  if (ms < 60000) return Math.max(1, Math.ceil(ms / 1000)) + " sec";
  const minutes = Math.ceil(ms / 60000);
  const hours = Math.floor(minutes / 60);
  return [hours && hours + " h", minutes % 60 && (minutes % 60) + " min"]
    .filter(Boolean)
    .join(" ");
}
