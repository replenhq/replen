const MIN_TOKEN_LENGTH = 2;

export function tokenize(text: string): string[] {
  const out: string[] = [];
  const words = text.split(/[^\p{L}\p{N}]+/u);
  for (const word of words) {
    if (!word) continue;
    const lower = word.toLowerCase();
    if (lower.length >= MIN_TOKEN_LENGTH) out.push(lower);

    for (const sub of splitCamel(word)) {
      const subLower = sub.toLowerCase();
      if (subLower.length >= MIN_TOKEN_LENGTH && subLower !== lower) out.push(subLower);
    }
  }
  return out;
}

function splitCamel(word: string): string[] {
  if (!/[A-Z]/.test(word)) return [];
  const parts: string[] = [];
  let i = 0;
  while (i < word.length) {
    let j = i + 1;
    if (isUpper(word[i])) {
      while (j < word.length && isUpper(word[j])) j++;
      if (j < word.length && isLower(word[j]) && j - i > 1) j--;
    } else {
      while (j < word.length && !isUpper(word[j])) j++;
    }
    parts.push(word.slice(i, j));
    i = j;
  }
  if (parts.length <= 1) return [];
  return parts;
}

function isUpper(c: string): boolean {
  return c >= "A" && c <= "Z";
}
function isLower(c: string): boolean {
  return c >= "a" && c <= "z";
}
