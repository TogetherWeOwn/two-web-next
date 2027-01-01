#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_CSS = "web/src/lib/events.css";
const ROOT_FONT_PX = 16;
const WEEKDAY_COLUMNS = 7;
const LONGEST_WORD_CH = 9;
const LONGEST_WORD_WITH_FALLBACK_PX = 64;
const CELL_BORDER_PX = 1;
const CHIP_BORDER_PX = 2;
const BADGE_BORDER_PX = 2;

const PROP_ALIASES = new Map([
  ["inline-size", "width"],
  ["min-inline-size", "min-width"],
  ["max-inline-size", "max-width"],
  ["word-wrap", "overflow-wrap"],
]);

function canonicalProp(prop) {
  return PROP_ALIASES.get(prop) ?? prop;
}

function setDecl(map, prop, value, important) {
  const key = canonicalProp(prop);
  const prev = map.get(key);
  if (!prev || important || !prev.important) {
    map.set(key, { value, important });
  }
}

function getDecl(map, prop) {
  return map.get(prop)?.value;
}

const FORBIDDEN_BADGE_WRAP = new Map([
  ["overflow-wrap", new Set(["anywhere", "break-word"])],
  ["word-wrap", new Set(["anywhere", "break-word"])],
  ["word-break", new Set(["break-all", "break-word"])],
]);

const FORBIDDEN_CLIP_VALUES = new Map([
  ["overflow", new Set(["hidden", "clip"])],
  ["overflow-x", new Set(["hidden", "clip"])],
  ["overflow-y", new Set(["hidden", "clip"])],
  ["text-overflow", new Set(["ellipsis"])],
]);

function clipsContent(prop, value) {
  const values = FORBIDDEN_CLIP_VALUES.get(prop);
  return prop === "overflow"
    ? value.split(" ").some((part) => values.has(part))
    : values?.has(value);
}

function stripComments(css) {
  let out = "";
  let quote = "";
  for (let i = 0; i < css.length; i++) {
    const ch = css[i];
    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < css.length) {
        out += css[++i];
      } else if (ch === quote) {
        quote = "";
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === "/" && css[i + 1] === "*") {
      i += 2;
      while (i < css.length && !(css[i] === "*" && css[i + 1] === "/")) i++;
      i++;
      out += " ";
      continue;
    }
    out += ch;
  }
  return out;
}

function splitTopLevel(text, delimiter) {
  const parts = [];
  let start = 0;
  let paren = 0;
  let bracket = 0;
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\" && i + 1 < text.length) i++;
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(") {
      paren++;
    } else if (ch === ")") {
      paren = Math.max(0, paren - 1);
    } else if (ch === "[") {
      bracket++;
    } else if (ch === "]") {
      bracket = Math.max(0, bracket - 1);
    } else if (ch === delimiter && paren === 0 && bracket === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function parseDeclarations(body) {
  const declarations = [];
  for (const raw of splitTopLevel(body, ";")) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const colon = trimmed.indexOf(":");
    if (colon === -1) continue;
    const prop = trimmed.slice(0, colon).trim().toLowerCase();
    const rawValue = trimmed.slice(colon + 1);
    const important = /!\s*important\s*$/i.test(rawValue);
    const value = rawValue
      .replace(/!\s*important\s*$/i, "")
      .trim()
      .replace(/\s+/g, " ")
      .toLowerCase();
    declarations.push([prop, value, important]);
  }
  return declarations;
}

function parseRules(css, atRules = []) {
  const clean = atRules.length === 0 ? stripComments(css) : css;
  const rules = [];
  let i = 0;
  while (i < clean.length) {
    while (i < clean.length && /\s/.test(clean[i])) i++;
    if (i >= clean.length) break;
    let headerStart = i;
    let quote = "";
    let paren = 0;
    let bracket = 0;
    while (i < clean.length) {
      const ch = clean[i];
      if (quote) {
        if (ch === "\\" && i + 1 < clean.length) i++;
        else if (ch === quote) quote = "";
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === "(") {
        paren++;
      } else if (ch === ")") {
        paren = Math.max(0, paren - 1);
      } else if (ch === "[") {
        bracket++;
      } else if (ch === "]") {
        bracket = Math.max(0, bracket - 1);
      } else if (paren === 0 && bracket === 0 && (ch === "{" || ch === ";")) {
        break;
      }
      i++;
    }
    if (i >= clean.length) break;
    const header = clean.slice(headerStart, i).trim();
    if (clean[i] === ";") {
      i++;
      continue;
    }
    i++;
    const bodyStart = i;
    let depth = 1;
    quote = "";
    while (i < clean.length && depth > 0) {
      const ch = clean[i];
      if (quote) {
        if (ch === "\\" && i + 1 < clean.length) i++;
        else if (ch === quote) quote = "";
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === "{") {
        depth++;
      } else if (ch === "}") {
        depth--;
      }
      i++;
    }
    const body = clean.slice(bodyStart, i - 1);
    if (header.startsWith("@")) {
      if (/^@(?:media|container|supports|layer)\b/i.test(header)) {
        rules.push(...parseRules(body, [...atRules, header.replace(/\s+/g, " ")]));
      }
    } else if (header) {
      const selectors = splitTopLevel(header, ",")
        .map((selector) => selector.trim().replace(/\s+/g, " "))
        .filter(Boolean);
      rules.push({ selectors, declarations: parseDeclarations(body), atRules });
    }
  }
  return rules;
}

function subjectOf(selector) {
  let lastSplit = -1;
  let paren = 0;
  let bracket = 0;
  let quote = "";
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i];
    if (quote) {
      if (ch === "\\" && i + 1 < selector.length) i++;
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(") paren++;
    else if (ch === ")") paren = Math.max(0, paren - 1);
    else if (ch === "[") bracket++;
    else if (ch === "]") bracket = Math.max(0, bracket - 1);
    else if (paren === 0 && bracket === 0 && /[\s>+~]/.test(ch)) lastSplit = i;
  }
  return selector.slice(lastSplit + 1).trim();
}

function subjectTokens(selector) {
  const subject = subjectOf(selector);
  const functional = /^:(?:is|where)\((.+)\)$/i.exec(subject);
  if (!functional) return [subject];
  return splitTopLevel(functional[1], ",").map((part) => subjectOf(part.trim()));
}

function selectorTargetsClass(selector, className) {
  const pattern = new RegExp(`\\.${className}(?![\\w-])`);
  return subjectTokens(selector).some((token) => pattern.test(token));
}

function selectorTargetsAttr(selector, attr) {
  return subjectTokens(selector).some((token) => token.includes(attr));
}

const CALENDAR_GRID_ATTR = /\[data-testid=(?:["'])?events-calendar-grid(?:["'])?\]/;

function selectorTargetsCell(selector) {
  return (
    CALENDAR_GRID_ATTR.test(selector) &&
    subjectTokens(selector).some((token) => /(?:^|[^a-z0-9_-])td(?![a-z0-9_-])/i.test(token))
  );
}

function parseLengthPx(token) {
  if (token === "0") return 0;
  const match = /^(-?\d+(?:\.\d+)?|\.\d+)(px|rem|em)$/i.exec(token.trim());
  if (!match) return null;
  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  return unit === "px" ? amount : amount * ROOT_FONT_PX;
}

function applyHorizontalPadding(target, prop, value) {
  const parts = value.split(/\s+/);
  if (prop === "padding") {
    if (parts.length === 1) {
      const px = parseLengthPx(parts[0]);
      if (px !== null) target.left = target.right = px;
    } else if (parts.length === 2 || parts.length === 3) {
      const px = parseLengthPx(parts[1]);
      if (px !== null) target.left = target.right = px;
    } else if (parts.length === 4) {
      const right = parseLengthPx(parts[1]);
      const left = parseLengthPx(parts[3]);
      if (right !== null) target.right = right;
      if (left !== null) target.left = left;
    }
  } else if (prop === "padding-inline") {
    const start = parseLengthPx(parts[0]);
    const end = parseLengthPx(parts[1] ?? parts[0]);
    if (start !== null) target.left = start;
    if (end !== null) target.right = end;
  } else if (prop === "padding-left" || prop === "padding-inline-start") {
    const px = parseLengthPx(parts[0]);
    if (px !== null) target.left = px;
  } else if (prop === "padding-right" || prop === "padding-inline-end") {
    const px = parseLengthPx(parts[0]);
    if (px !== null) target.right = px;
  }
}

function isBaseBadgeSelector(selector) {
  return (
    selectorTargetsClass(selector, "schedule-badge") &&
    !selector.includes("[data-cal-jump]") &&
    !selector.includes(".schedule-info") &&
    !selector.includes("[data-testid=")
  );
}

function isGridBadgeSelector(selector) {
  return selector.includes("[data-cal-jump]") && selectorTargetsClass(selector, "schedule-badge");
}

function isCalendarChipSelector(selector) {
  return (
    selectorTargetsAttr(selector, "[data-cal-jump]") &&
    !selector.includes(":hover") &&
    !selector.includes(":focus") &&
    !selector.includes("[data-cancelled]")
  );
}

function isCalendarGridSelector(selector) {
  return subjectTokens(selector).some((token) => CALENDAR_GRID_ATTR.test(token));
}

function unwrapExpr(raw) {
  let expr = raw.trim();
  while (expr) {
    let inner = null;
    if (/^calc\(/i.test(expr) && expr.endsWith(")")) {
      inner = expr.slice(5, -1);
    } else if (expr.startsWith("(") && expr.endsWith(")")) {
      inner = expr.slice(1, -1);
    }
    if (inner === null) break;
    let depth = 0;
    let balanced = true;
    for (let i = 0; i < inner.length; i++) {
      if (inner[i] === "(") depth++;
      else if (inner[i] === ")") {
        depth--;
        if (depth < 0) {
          balanced = false;
          break;
        }
      }
    }
    if (!balanced || depth !== 0) break;
    expr = inner.trim();
  }
  return expr;
}

function parseChPlusPx(raw) {
  const parts = splitTopLevel(unwrapExpr(raw), "+").map((p) => p.trim());
  if (parts.length !== 2) return null;
  let ch = null;
  let px = null;
  for (const part of parts) {
    const chMatch = /^(\d+(?:\.\d+)?)ch$/i.exec(part);
    if (chMatch) {
      ch = Number(chMatch[1]);
      continue;
    }
    const len = parseLengthPx(part);
    if (len !== null) px = len;
  }
  return ch !== null && px !== null ? { ch, px } : null;
}

function parseFontColumnFloor(raw) {
  const expr = unwrapExpr(raw);
  const direct = parseChPlusPx(expr);
  if (direct) {
    return { chPerCol: direct.ch / WEEKDAY_COLUMNS, pxPerCol: direct.px / WEEKDAY_COLUMNS };
  }
  const leftMul = /^(\d+(?:\.\d+)?)\s*\*\s*(.+)$/.exec(expr);
  if (leftMul) {
    const term = parseChPlusPx(leftMul[2]);
    const factor = Number(leftMul[1]);
    if (term && factor > 0) {
      return {
        chPerCol: (factor * term.ch) / WEEKDAY_COLUMNS,
        pxPerCol: (factor * term.px) / WEEKDAY_COLUMNS,
      };
    }
  }
  const rightMul = /^(.+?)\s*\*\s*(\d+(?:\.\d+)?)$/.exec(expr);
  if (rightMul) {
    const term = parseChPlusPx(rightMul[1]);
    const factor = Number(rightMul[2]);
    if (term && factor > 0) {
      return {
        chPerCol: (factor * term.ch) / WEEKDAY_COLUMNS,
        pxPerCol: (factor * term.px) / WEEKDAY_COLUMNS,
      };
    }
  }
  return null;
}

function parseMaxFontColumnFloor(raw) {
  const trimmed = raw.trim();
  if (!/^max\(/i.test(trimmed) || !trimmed.endsWith(")")) return null;
  const inner = trimmed.slice(4, -1);
  const args = splitTopLevel(inner, ",").map((a) => a.trim());
  if (!args.includes("100%")) return null;
  let best = null;
  for (const arg of args) {
    const floor = parseFontColumnFloor(arg);
    if (floor && (!best || floor.chPerCol > best.chPerCol)) best = floor;
  }
  return best;
}

function extractContainerWidthBounds(atRule) {
  const match = /^@container\s+([\s\S]+)$/i.exec(atRule.trim());
  if (!match) return [];
  const rest = match[1].trim();
  const bounds = [];
  let i = 0;
  let first = true;
  while (i < rest.length) {
    while (i < rest.length && /\s/.test(rest[i])) i++;
    if (i >= rest.length) break;
    if (!first) {
      if (!/^or(?=\s|\()/i.test(rest.slice(i))) return [];
      i += 2;
      while (i < rest.length && /\s/.test(rest[i])) i++;
    }
    first = false;
    if (rest[i] !== "(") return [];
    const start = i + 1;
    let depth = 1;
    i++;
    while (i < rest.length && depth > 0) {
      if (rest[i] === "(") depth++;
      else if (rest[i] === ")") depth--;
      i++;
    }
    if (depth !== 0) return [];
    const clause = rest.slice(start, i - 1).trim();
    const lt = /^width\s*<\s*([\s\S]+)$/i.exec(clause);
    if (lt) bounds.push(lt[1].trim());
  }
  return bounds;
}

export function checkEventsBadgeCss(css, source = DEFAULT_CSS) {
  const rules = parseRules(css);
  const errors = [];

  const baseBadge = new Map();
  const gridBadge = new Map();
  const calendarGrid = new Map();
  const cellPadding = { left: 14, right: 14 };
  const chipPadding = { left: 0, right: 0 };
  const badgePadding = { left: 9, right: 9 };
  const containerThresholds = [];
  const containerFontFloors = [];
  const hintContainerFontFloors = [];
  const conditionalGridFloors = [];
  const conditionalGridWidths = [];

  for (const rule of rules) {
    const conditional = rule.atRules.length > 0;
    const containerBounds = rule.atRules.flatMap((at) => extractContainerWidthBounds(at));

    for (const selector of rule.selectors) {
      const targetsBadge = selectorTargetsClass(selector, "schedule-badge");
      const targetsChip = selectorTargetsAttr(selector, "[data-cal-jump]");
      const targetsGrid = isCalendarGridSelector(selector);
      const targetsHint = selectorTargetsClass(selector, "schedule-month-hint");

      for (const [prop, value] of rule.declarations) {
        if (conditional && targetsGrid && (prop === "min-width" || prop === "min-inline-size")) {
          conditionalGridFloors.push({ value, selector });
        }
        if (conditional && targetsGrid && (prop === "width" || prop === "inline-size")) {
          conditionalGridWidths.push({ value, selector });
        }
        if (targetsBadge) {
          if (
            isGridBadgeSelector(selector) &&
            (prop === "max-width" || prop === "max-inline-size")
          ) {
            const cap = parseLengthPx(value);
            if (cap !== null && cap < LONGEST_WORD_WITH_FALLBACK_PX) {
              errors.push(
                `${source}: "${selector}" sets "${prop}: ${value}", which can be narrower than a whole calendar badge word.`,
              );
            }
          }
          if (FORBIDDEN_BADGE_WRAP.get(prop)?.has(value)) {
            errors.push(
              `${source}: "${selector}" sets "${prop}: ${value}", which splits badge words mid-word on narrow cells. Keep "overflow-wrap: normal" and "word-break: normal" on .events-page :is(.schedule-badge, .event-state).`,
            );
          }
          if (prop === "white-space" && /\b(?:nowrap|pre)\b/.test(value)) {
            errors.push(
              `${source}: "${selector}" sets "white-space: ${value}", which overflows or clips multi-word badges in calendar cells. Remove it and rely on "overflow-wrap: normal" plus the grid min-width floor.`,
            );
          }
          if (clipsContent(prop, value)) {
            errors.push(
              `${source}: "${selector}" sets "${prop}: ${value}", which can clip live event badges. Remove clipping and size [data-testid="events-calendar-grid"] wide enough for whole words.`,
            );
          }
        }
        if (targetsChip) {
          if (prop === "white-space" && /\b(?:nowrap|pre)\b/.test(value)) {
            errors.push(
              `${source}: "${selector}" sets "white-space: ${value}", which overflows or clips calendar chips.`,
            );
          }
          if (clipsContent(prop, value)) {
            errors.push(
              `${source}: "${selector}" sets "${prop}: ${value}", which can clip calendar status badges.`,
            );
          }
        }
      }

      if (containerBounds.length > 0 && (targetsGrid || targetsHint)) {
        for (const bound of containerBounds) {
          const px = parseLengthPx(bound);
          if (px !== null && targetsGrid) containerThresholds.push(px);
          const fontFloor = parseFontColumnFloor(bound);
          if (fontFloor) {
            if (targetsGrid) containerFontFloors.push(fontFloor);
            if (targetsHint) hintContainerFontFloors.push(fontFloor);
          }
        }
      }

      if (conditional) continue;

      if (isBaseBadgeSelector(selector)) {
        for (const [prop, value, important] of rule.declarations) {
          setDecl(baseBadge, prop, value, important);
          applyHorizontalPadding(badgePadding, prop, value);
        }
      }
      if (isGridBadgeSelector(selector)) {
        for (const [prop, value, important] of rule.declarations) {
          setDecl(gridBadge, prop, value, important);
          applyHorizontalPadding(badgePadding, prop, value);
        }
      }
      if (isCalendarGridSelector(selector)) {
        for (const [prop, value, important] of rule.declarations) {
          setDecl(calendarGrid, prop, value, important);
        }
      }
      if (selectorTargetsCell(selector)) {
        for (const [prop, value] of rule.declarations) {
          applyHorizontalPadding(cellPadding, prop, value);
        }
      }
      if (isCalendarChipSelector(selector)) {
        for (const [prop, value] of rule.declarations) {
          applyHorizontalPadding(chipPadding, prop, value);
        }
      }
    }
  }

  const baseWrap = getDecl(baseBadge, "overflow-wrap");
  if (baseWrap !== "normal") {
    errors.push(
      `${source}: unconditional .events-page :is(.schedule-badge, .event-state) rule must declare "overflow-wrap: normal" so badges never inherit "overflow-wrap: anywhere" from .schedule-row or [data-cal-jump].`,
    );
  }
  if (getDecl(baseBadge, "word-break") !== "normal") {
    errors.push(
      `${source}: unconditional .events-page :is(.schedule-badge, .event-state) rule must declare "word-break: normal" so badge words stay whole at every viewport width.`,
    );
  }

  if (getDecl(gridBadge, "display") !== "block") {
    errors.push(
      `${source}: unconditional .events-page [data-cal-jump] .schedule-badge rule must declare "display: block".`,
    );
  }
  if (getDecl(gridBadge, "width") !== "fit-content") {
    errors.push(
      `${source}: unconditional .events-page [data-cal-jump] .schedule-badge rule must declare "width: fit-content".`,
    );
  }
  const gridBadgeMaxWidth = getDecl(gridBadge, "max-width");
  if (gridBadgeMaxWidth !== "100%") {
    errors.push(
      `${source}: unconditional .events-page [data-cal-jump] .schedule-badge rule must declare "max-width: 100%" so multi-word badges wrap inside [data-cal-jump] instead of overflowing.`,
    );
  }

  if (getDecl(calendarGrid, "table-layout") !== "fixed") {
    errors.push(
      `${source}: unconditional .events-page [data-testid="events-calendar-grid"] rule must declare "table-layout: fixed".`,
    );
  }

  const minWidthRaw = getDecl(calendarGrid, "min-width");
  const gridMinPx = minWidthRaw ? parseLengthPx(minWidthRaw) : null;
  if (gridMinPx === null) {
    errors.push(
      `${source}: unconditional .events-page [data-testid="events-calendar-grid"] rule must set a fixed px or rem "min-width" (at least 48rem).`,
    );
  } else {
    const tdPadX = cellPadding.left + cellPadding.right;
    const chipPadX = chipPadding.left + chipPadding.right;
    const badgePadX = badgePadding.left + badgePadding.right;
    const columnPx = gridMinPx / WEEKDAY_COLUMNS;
    const chipContentPx = columnPx - tdPadX - CELL_BORDER_PX - chipPadX - CHIP_BORDER_PX;
    const requiredChipContentPx = LONGEST_WORD_WITH_FALLBACK_PX + badgePadX + BADGE_BORDER_PX;
    if (chipContentPx < requiredChipContentPx) {
      const neededGridRem = Math.ceil(
        ((requiredChipContentPx + tdPadX + CELL_BORDER_PX + chipPadX + CHIP_BORDER_PX) *
          WEEKDAY_COLUMNS) /
          ROOT_FONT_PX,
      );
      errors.push(
        `${source}: [data-testid="events-calendar-grid"] min-width (${minWidthRaw} = ${gridMinPx}px) leaves only ${chipContentPx.toFixed(1)}px inside each [data-cal-jump] content box, below the ${requiredChipContentPx.toFixed(1)}px needed for whole-word badges. Raise min-width to at least ${neededGridRem}rem (and match @container (width < ${neededGridRem}rem)).`,
      );
    }
    for (const { value, selector } of conditionalGridFloors) {
      const px = parseLengthPx(value);
      if (px !== null && px < gridMinPx) {
        errors.push(
          `${source}: "${selector}" lowers the calendar grid minimum to ${value} inside an at-rule. Keep the ${minWidthRaw} grid floor at every viewport width.`,
        );
      }
    }
    if (!containerThresholds.some((px) => Math.abs(px - gridMinPx) < 0.01)) {
      errors.push(
        `${source}: @container (width < ${minWidthRaw}) must match [data-testid="events-calendar-grid"] min-width (${minWidthRaw}) so the scroll hint and right fade track the real scroll threshold.`,
      );
    }

    const requiredChromePx =
      tdPadX + CELL_BORDER_PX + chipPadX + CHIP_BORDER_PX + badgePadX + BADGE_BORDER_PX;
    const widthRaw = getDecl(calendarGrid, "width");
    const gridFontFloor = widthRaw ? parseMaxFontColumnFloor(widthRaw) : null;
    if (!gridFontFloor) {
      errors.push(
        `${source}: unconditional .events-page [data-testid="events-calendar-grid"] rule must set a font-relative width floor such as "width: max(100%, 7 * (9ch + 44px))" so larger browser minimum font sizes never overflow badges.`,
      );
    } else if (
      gridFontFloor.chPerCol < LONGEST_WORD_CH ||
      gridFontFloor.pxPerCol < requiredChromePx
    ) {
      errors.push(
        `${source}: [data-testid="events-calendar-grid"] width (${widthRaw}) allows only ${gridFontFloor.chPerCol}ch + ${gridFontFloor.pxPerCol}px per weekday, below the ${LONGEST_WORD_CH}ch + ${requiredChromePx}px needed for whole-word badges at enlarged font sizes.`,
      );
    } else {
      for (const { value, selector } of conditionalGridWidths) {
        const condFloor = parseMaxFontColumnFloor(value);
        if (
          !condFloor ||
          condFloor.chPerCol < gridFontFloor.chPerCol ||
          condFloor.pxPerCol < gridFontFloor.pxPerCol
        ) {
          errors.push(
            `${source}: "${selector}" weakens the calendar grid font-relative width to "${value}" inside an at-rule. Keep the ${widthRaw} floor at every viewport width.`,
          );
        }
      }
      const matchesFontFloor = (floors) =>
        floors.some(
          (f) =>
            Math.abs(f.chPerCol - gridFontFloor.chPerCol) < 0.01 &&
            Math.abs(f.pxPerCol - gridFontFloor.pxPerCol) < 0.01,
        );
      if (!matchesFontFloor(containerFontFloors) || !matchesFontFloor(hintContainerFontFloors)) {
        errors.push(
          `${source}: @container must include a font-relative threshold matching [data-testid="events-calendar-grid"] width (${widthRaw}) so the scroll hint and right fade appear when enlarged fonts trigger horizontal scrolling.`,
        );
      }
    }
  }

  return errors;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const file = process.argv[2] ?? DEFAULT_CSS;
  const css = readFileSync(resolve(file), "utf8");
  const errors = checkEventsBadgeCss(css, file);
  if (errors.length > 0) {
    for (const error of errors) console.error(error);
    process.exit(1);
  }
  console.log(`events badge layout: ok (${file})`);
}
