export const DEALS_BUDGET_PATTERN = "[0-9]{1,3}(?:\\.[0-9]{1,2})?|1000(?:\\.0{1,2})?";
const budgetPattern = new RegExp(`^(?:${DEALS_BUDGET_PATTERN})$`);

export function dealsBudgetCents(value: string): number | undefined {
  if (!budgetPattern.test(value)) return undefined;
  const [dollars, cents = ""] = value.split(".");
  return Number(dollars) * 100 + Number(cents.padEnd(2, "0"));
}
