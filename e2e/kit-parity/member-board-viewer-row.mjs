export const SEEDED_VIEWER_CELLS = '<td>1</td><th scope="row">QA Member</th><td>1</td>';
export const KIT_LABELED_VIEWER_CELLS = '<td>1</td><th scope="row">QA Member (you)</th><td>1</td>';
export const SEEDED_VIEWER_ROW = `<tr aria-current>${SEEDED_VIEWER_CELLS}</tr>`;
export const KIT_VIEWER_ROW_NAME = /^QA Member(?: \(you\)| You)?$/;

export function normalizeKitViewerRow(table) {
  return table.replace(`<tr aria-current>${KIT_LABELED_VIEWER_CELLS}</tr>`, SEEDED_VIEWER_ROW);
}
