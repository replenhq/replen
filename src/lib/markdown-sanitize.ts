export function sanitizeMarkdown(input: string | null | undefined): string {
  if (!input) return "";
  let s = String(input);
  s = s.replace(/<\/?[a-zA-Z][^>]*>/g, "");
  s = s.replace(/\b(javascript|vbscript|data|file):/gi, "$1_:");
  // eslint-disable-next-line no-control-regex
  s = s.replace(/[\x00-\x08\x0B-\x1F\x7F]/g, "");
  s = s.replace(/[​-‏‪-‮⁦-⁩﻿]/g, "");
  return s;
}
