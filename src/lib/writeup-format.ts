const SENTENCES_PER_PARAGRAPH = 3;
const MIN_LENGTH_FOR_SPLIT = 240;

export function ensureParagraphs(writeup: string | null | undefined, minBreaks = 2): string {
  if (!writeup) return "";
  const text = writeup.trim();
  if (text.length < MIN_LENGTH_FOR_SPLIT) return text;
  const existing = (text.match(/\n\n/g) ?? []).length;
  if (existing >= minBreaks) return text;

  const sentences: string[] = [];
  const sentenceEndRe = /([.!?])\s+(?=[A-Z])/g;
  let lastEnd = 0;
  let m: RegExpExecArray | null;
  while ((m = sentenceEndRe.exec(text)) !== null) {
    sentences.push(text.slice(lastEnd, m.index + 1).trim());
    lastEnd = m.index + m[0].length;
  }
  if (lastEnd < text.length) {
    sentences.push(text.slice(lastEnd).trim());
  }
  const real = sentences.filter((s) => s.length > 0);
  if (real.length < SENTENCES_PER_PARAGRAPH + 1) return text;

  const paragraphs: string[] = [];
  for (let i = 0; i < real.length; i += SENTENCES_PER_PARAGRAPH) {
    paragraphs.push(real.slice(i, i + SENTENCES_PER_PARAGRAPH).join(" "));
  }
  return paragraphs.join("\n\n");
}
