export const DESIRED_CHUNK_BYTES = 1500;

export type Chunk = {
  filePath: string;
  startLine: number;
  endLine: number;
  language: string | null;
  content: string;
};

export function chunkFile(
  filePath: string,
  source: string,
  language: string | null,
  desiredBytes: number = DESIRED_CHUNK_BYTES,
): Chunk[] {
  if (!source.trim()) return [];

  const lines = splitLinesKeepEndings(source);
  if (lines.length === 0) return [];

  const chunks: Chunk[] = [];
  let buffer: string[] = [];
  let bufferBytes = 0;
  let bufferStart = 1;

  const flush = (endLine: number) => {
    if (buffer.length === 0) return;
    chunks.push({
      filePath,
      startLine: bufferStart,
      endLine,
      language,
      content: buffer.join(""),
    });
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineBytes = Buffer.byteLength(line, "utf8");
    const oneIndexed = i + 1;

    if (buffer.length > 0 && bufferBytes + lineBytes > desiredBytes) {
      flush(oneIndexed - 1);
      buffer = [];
      bufferBytes = 0;
      bufferStart = oneIndexed;
    }

    buffer.push(line);
    bufferBytes += lineBytes;
  }
  flush(lines.length);

  return chunks;
}

function splitLinesKeepEndings(text: string): string[] {
  const result: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10 ) {
      result.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < text.length) result.push(text.slice(start));
  return result;
}

export function detectLanguage(extension: string): string | null {
  switch (extension) {
    case ".ts": case ".tsx": return "typescript";
    case ".js": case ".jsx": case ".mjs": case ".cjs": return "javascript";
    case ".py": return "python";
    case ".rs": return "rust";
    case ".go": return "go";
    case ".java": return "java";
    case ".kt": return "kotlin";
    case ".scala": return "scala";
    case ".swift": return "swift";
    case ".rb": return "ruby";
    case ".php": return "php";
    case ".c": case ".h": return "c";
    case ".cpp": case ".cc": case ".cxx": case ".hpp": return "cpp";
    case ".cs": return "csharp";
    case ".fs": return "fsharp";
    case ".lua": return "lua";
    case ".sh": case ".bash": case ".zsh": return "bash";
    case ".sql": return "sql";
    case ".dart": return "dart";
    case ".elm": return "elm";
    case ".ex": case ".exs": return "elixir";
    case ".clj": case ".cljs": return "clojure";
    default: return null;
  }
}
