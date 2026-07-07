export type Modality =
  | "image"
  | "video"
  | "timeseries"
  | "tabular"
  | "text"
  | "audio"
  | "geospatial"
  | "graph"
  | "3d"
  | "code"
  | "network";

export const ALL_MODALITIES: ReadonlySet<Modality> = new Set<Modality>([
  "image", "video", "timeseries", "tabular", "text",
  "audio", "geospatial", "graph", "3d", "code", "network",
]);

export type Provenance = "grounded" | "extracted" | "inferred" | "ambiguous";
export const ALL_PROVENANCE: ReadonlySet<Provenance> = new Set<Provenance>(["grounded", "extracted", "inferred", "ambiguous"]);
export function coerceProvenance(raw: unknown): Provenance | null {
  return typeof raw === "string" && ALL_PROVENANCE.has(raw as Provenance) ? (raw as Provenance) : null;
}

export type Maturity = "hand-rolled" | "library-backed" | "mixed";
export const ALL_MATURITY: ReadonlySet<Maturity> = new Set<Maturity>(["hand-rolled", "library-backed", "mixed"]);
export function coerceMaturity(raw: unknown): Maturity | null {
  return typeof raw === "string" && ALL_MATURITY.has(raw as Maturity) ? (raw as Maturity) : null;
}

export type CapabilitySpec = {
  tag: string;
  descriptor: string;
  modality: Modality[];
  provenance?: Provenance;
  paths?: string[];
  mechanism?: string;
  maturity?: Maturity;
};

export function coerceModalities(raw: unknown): Modality[] {
  if (!Array.isArray(raw)) return [];
  const out: Modality[] = [];
  const seen = new Set<string>();
  for (const v of raw) {
    if (typeof v !== "string") continue;
    const m = v.trim().toLowerCase();
    if (ALL_MODALITIES.has(m as Modality) && !seen.has(m)) {
      seen.add(m);
      out.push(m as Modality);
    }
  }
  return out;
}

export function modalitiesDisjoint(a: Modality[] | undefined, b: Modality[] | undefined): boolean {
  if (!a || !b || a.length === 0 || b.length === 0) return false;
  const bs = new Set(b);
  return !a.some((m) => bs.has(m));
}

const TOPIC_MODALITY: Record<string, Modality[]> = {
  "computer-vision": ["image"], "image-processing": ["image"], "image-classification": ["image"],
  "object-detection": ["image"], "image-segmentation": ["image"], "semantic-segmentation": ["image"],
  "instance-segmentation": ["image"], "anomaly-segmentation": ["image"], "anomaly-localization": ["image"],
  "face-detection": ["image"], "face-recognition": ["image"], "pose-estimation": ["image"],
  "keypoint-detection": ["image"], "ocr": ["image"], "opencv": ["image"], "image": ["image"],
  "medical-imaging": ["image"], "diffusion-models": ["image"], "image-generation": ["image"],
  "video": ["video"], "video-processing": ["video"], "action-recognition": ["video"],
  "video-analysis": ["video"], "object-tracking": ["video"], "video-understanding": ["video"],
  "time-series": ["timeseries"], "timeseries": ["timeseries"], "forecasting": ["timeseries"],
  "telemetry": ["timeseries"], "sensor": ["timeseries"], "sensor-fusion": ["timeseries"],
  "iot": ["timeseries"], "signal-processing": ["timeseries"], "metrics": ["timeseries"],
  "tabular": ["tabular"], "tabular-data": ["tabular"], "dataframe": ["tabular"], "dataframes": ["tabular"],
  "recommendation": ["tabular"], "recommender-system": ["tabular"], "recommendation-system": ["tabular"],
  "collaborative-filtering": ["tabular"], "feature-engineering": ["tabular"], "etl": ["tabular"],
  "nlp": ["text"], "natural-language-processing": ["text"], "text-classification": ["text"],
  "sentiment-analysis": ["text"], "named-entity-recognition": ["text"], "ner": ["text"],
  "information-retrieval": ["text"], "semantic-search": ["text"], "embeddings": ["text"],
  "rag": ["text"], "language-model": ["text"], "llm": ["text"], "text-generation": ["text"],
  "audio": ["audio"], "speech": ["audio"], "speech-recognition": ["audio"], "asr": ["audio"],
  "tts": ["audio"], "text-to-speech": ["audio"], "music": ["audio"], "sound": ["audio"],
  "geospatial": ["geospatial"], "gis": ["geospatial"], "maps": ["geospatial"], "mapping": ["geospatial"],
  "geocoding": ["geospatial"], "cartography": ["geospatial"], "openstreetmap": ["geospatial"],
  "leaflet": ["geospatial"], "mapbox": ["geospatial"], "remote-sensing": ["image", "geospatial"],
  "satellite-imagery": ["image", "geospatial"], "raster": ["geospatial"],
  "graph": ["graph"], "knowledge-graph": ["graph"], "graph-database": ["graph"],
  "graph-neural-networks": ["graph"], "network-analysis": ["graph"], "neo4j": ["graph"],
  "3d": ["3d"], "point-cloud": ["3d"], "lidar": ["3d"], "mesh": ["3d"], "slam": ["3d"],
  "photogrammetry": ["3d"], "3d-reconstruction": ["3d"],
  "static-analysis": ["code"], "ast": ["code"], "code-analysis": ["code"], "parser": ["code"],
  "compiler": ["code"], "linter": ["code"],
  "networking": ["network"], "packet-analysis": ["network"], "pcap": ["network"],
  "network-security": ["network"], "traffic-analysis": ["network"],
};

export function modalityFromTopics(topics: string[]): Modality[] {
  const out = new Set<Modality>();
  for (const t of topics) {
    const ms = TOPIC_MODALITY[t.trim().toLowerCase()];
    if (ms) for (const m of ms) out.add(m);
  }
  return [...out];
}

const CAPABILITY_MODALITY: Record<string, Modality[]> = {
  "computer vision": ["image"], "object detection": ["image"], "image processing": ["image"],
  "image segmentation": ["image"], "image augmentation": ["image"], "ocr": ["image"],
  "satellite imagery": ["image", "geospatial"], "raster processing": ["geospatial"],
  "geospatial": ["geospatial"], "geospatial visualization": ["geospatial"], "geospatial analysis": ["geospatial"],
  "geospatial indexing": ["geospatial"], "geospatial projection": ["geospatial"], "interactive mapping": ["geospatial"],
  "3d mapping": ["geospatial", "3d"], "3d rendering": ["3d"],
  "video processing": ["video"], "video editing": ["video"],
  "audio processing": ["audio"], "audio analysis": ["audio"],
  "nlp": ["text"], "transformers": ["text"], "text embeddings": ["text"],
  "dataframes": ["tabular"], "data analysis": ["tabular"], "numerical computing": ["tabular"],
  "analytical sql": ["tabular"], "columnar data": ["tabular"],
  "kalman filtering": ["timeseries"], "sensor fusion": ["timeseries"], "technical analysis": ["timeseries"],
  "backtesting": ["timeseries"], "market data": ["timeseries"],
};

export function inferCapabilityModality(tag: string, descriptor?: string | null): Modality[] {
  const direct = CAPABILITY_MODALITY[tag.trim().toLowerCase()];
  if (direct) return direct;
  const text = `${tag} ${descriptor ?? ""}`.toLowerCase();
  const out = new Set<Modality>();
  const has = (...words: string[]) => words.some((w) => text.includes(w));
  if (has("image", "satellite imagery", "pixel", "photo", "visual ")) out.add("image");
  if (has("video", "frame-by-frame")) out.add("video");
  if (has("time series", "time-series", "telemetry", "sensor stream", "sensor reading")) out.add("timeseries");
  if (has("dataframe", "tabular", "csv", "spreadsheet")) out.add("tabular");
  if (has("nlp", "natural language", "text corpus", "documents", "tokeniz")) out.add("text");
  if (has("audio", "speech", "waveform", "spectrogram")) out.add("audio");
  if (has("geospatial", "map ", "gis", "coordinates", "lat/long", "raster")) out.add("geospatial");
  if (has("knowledge graph", "graph database", "node and edge")) out.add("graph");
  if (has("point cloud", "lidar", "mesh", "3d ")) out.add("3d");
  if (has("packet", "network traffic", "pcap")) out.add("network");
  return [...out];
}
