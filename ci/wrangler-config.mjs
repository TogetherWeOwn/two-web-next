export function readWranglerConfig(text) {
  const stringsOrComments = /"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;
  const stringsOrTrailingCommas = /"(?:\\.|[^"\\])*"|,(?=\s*[}\]])/g;
  const json = text
    .replace(stringsOrComments, (match) => (match.startsWith('"') ? match : " "))
    .replace(stringsOrTrailingCommas, (match) => (match === "," ? "" : match));
  return JSON.parse(json);
}
