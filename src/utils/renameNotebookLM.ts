/**
 * Replaces "NotebookLM" brand references with "Gemini Notebook" in visible text,
 * adjusting Turkish apostrophe suffixes naturally while preserving URLs and IDs.
 */
export function replaceNotebookLMText(input: string): string {
  if (!input || !/notebook\s*lm/i.test(input)) {
    return input;
  }

  // Skip pure URL strings so links like https://notebooklm.google.com stay working
  if (/^https?:\/\//i.test(input.trim())) {
    return input;
  }

  // Protect inline URLs before replacing display text
  const urlPlaceholders: string[] = [];
  const protectedText = input.replace(/https?:\/\/[^\s"'<>]+/gi, (match) => {
    const idx = urlPlaceholders.push(match) - 1;
    return `__URL_PLACEHOLDER_${idx}__`;
  });

  let updated = protectedText
    .replace(/Notebook\s*LM['’]den\b/gi, "Gemini Notebook'tan")
    .replace(/Notebook\s*LM['’]de\b/gi, "Gemini Notebook'ta")
    .replace(/Notebook\s*LM['’]in\b/gi, "Gemini Notebook'un")
    .replace(/Notebook\s*LM['’]e\b/gi, "Gemini Notebook'a")
    .replace(/Notebook\s*LM['’]i\b/gi, "Gemini Notebook'u")
    .replace(/Notebook\s*LM/gi, 'Gemini Notebook');

  if (urlPlaceholders.length > 0) {
    updated = updated.replace(/__URL_PLACEHOLDER_(\d+)__/g, (_, idx) => urlPlaceholders[Number(idx)]);
  }

  return updated;
}

const PRESERVED_KEYS = new Set(['id', 'url', 'appCardId']);

/**
 * Recursively migrates any "NotebookLM" text inside portal records while preserving IDs and URLs.
 */
export function migrateNotebookLMInData<T>(value: T): { data: T; changed: boolean } {
  if (typeof value === 'string') {
    const next = replaceNotebookLMText(value);
    return { data: next as unknown as T, changed: next !== value };
  }

  if (Array.isArray(value)) {
    let anyChanged = false;
    const nextArr = value.map((item) => {
      const res = migrateNotebookLMInData(item);
      if (res.changed) anyChanged = true;
      return res.data;
    });
    return { data: (anyChanged ? nextArr : value) as unknown as T, changed: anyChanged };
  }

  if (value && typeof value === 'object') {
    let anyChanged = false;
    const result: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (PRESERVED_KEYS.has(key)) {
        result[key] = val;
      } else {
        const res = migrateNotebookLMInData(val);
        if (res.changed) anyChanged = true;
        result[key] = res.data;
      }
    }
    return { data: (anyChanged ? result : value) as T, changed: anyChanged };
  }

  return { data: value, changed: false };
}
