export function eventTextHasLineBreak(value: string): boolean {
  return /[\r\n]/.test(value);
}

export function textareaInitialText(value: string): string {
  return /^[\r\n]/.test(value) ? `\n${value}` : value;
}
