const FORBIDDEN_PLACEHOLDERS = [
  "@yourhandle",
  "@handle",
  "@brand",
  "@username",
  "yourhandle",
  "your_brand",
  "your brand",
  "sample_brand",
  "lorem ipsum",
  "todo:",
  "tbd",
];

const UNRESOLVED_BRACE_PATTERN = /\{[a-zA-Z0-9_]+\}/;

export class PlaceholderValidationError extends Error {
  constructor(public readonly issues: string[]) {
    super(
      `Unresolved placeholder(s) detected before render:\n${issues
        .map((i) => `  - ${i}`)
        .join("\n")}`
    );
    this.name = "PlaceholderValidationError";
  }
}

export function findPlaceholdersInText(text: string): string[] {
  const found: string[] = [];
  const lower = text.toLowerCase();

  for (const token of FORBIDDEN_PLACEHOLDERS) {
    if (lower.includes(token)) {
      found.push(token);
    }
  }

  const braceMatch = text.match(UNRESOLVED_BRACE_PATTERN);
  if (braceMatch) {
    found.push(braceMatch[0]);
  }

  return found;
}

export function validateNoUnresolvedPlaceholders(fields: {
  brandName: string;
  hook: string;
  captions: string[];
  cta: string;
}): void {
  const issues: string[] = [];

  const brandClean = fields.brandName.trim();
  if (!brandClean || brandClean === "@") {
    issues.push("brandName is empty — enter a real creator or brand handle.");
  } else {
    const hits = findPlaceholdersInText(brandClean);
    if (hits.length > 0) {
      issues.push(`brandName contains placeholder(s): ${hits.join(", ")}`);
    }
  }

  for (const [label, value] of [
    ["hook", fields.hook],
    ["cta", fields.cta],
    ...fields.captions.map((c, idx) => [`caption[${idx}]`, c] as const),
  ]) {
    const hits = findPlaceholdersInText(value);
    if (hits.length > 0) {
      issues.push(`${label} contains unresolved placeholder(s): ${hits.join(", ")}`);
    }
  }

  if (issues.length > 0) {
    throw new PlaceholderValidationError(issues);
  }
}
