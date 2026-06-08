const DEP_CAPABILITIES: Record<string, string[]> = {
  "opencv-python": ["computer vision"],
  "opencv-contrib-python": ["computer vision"],
  "opencv": ["computer vision"],
  "cv2": ["computer vision"],
  "scikit-image": ["image processing"],
  "pillow": ["image processing"],
  "kornia": ["computer vision", "image augmentation"],
  "ultralytics": ["object detection"],
  "yolov5": ["object detection"],
  "yolov8": ["object detection"],
  "supervision": ["object detection"],
  "mmcv": ["computer vision"],
  "detectron2": ["object detection"],
  "tesseract": ["OCR"],
  "pytesseract": ["OCR"],
  "easyocr": ["OCR"],

  "rasterio": ["geospatial", "satellite imagery"],
  "gdal": ["geospatial", "raster processing"],
  "geopandas": ["geospatial"],
  "shapely": ["geospatial"],
  "fiona": ["geospatial"],
  "pyproj": ["geospatial projection"],
  "rioxarray": ["satellite imagery"],
  "sentinelsat": ["satellite imagery"],
  "earthengine-api": ["satellite imagery"],
  "leaflet": ["interactive mapping"],
  "mapbox-gl": ["interactive mapping"],
  "maplibre-gl": ["interactive mapping"],
  "deck.gl": ["geospatial visualization"],
  "ol": ["interactive mapping"],
  "openlayers": ["interactive mapping"],
  "cesium": ["3d mapping"],
  "turf": ["geospatial analysis"],
  "@turf/turf": ["geospatial analysis"],
  "h3": ["geospatial indexing"],

  "pymc": ["Bayesian inference"],
  "numpyro": ["Bayesian inference"],
  "pyro-ppl": ["probabilistic programming"],
  "pystan": ["Bayesian inference"],
  "emcee": ["MCMC sampling"],
  "scikit-learn": ["machine learning"],
  "sklearn": ["machine learning"],
  "xgboost": ["gradient boosting"],
  "lightgbm": ["gradient boosting"],
  "torch": ["deep learning"],
  "pytorch": ["deep learning"],
  "tensorflow": ["deep learning"],
  "keras": ["deep learning"],
  "jax": ["deep learning"],
  "transformers": ["transformers", "NLP"],
  "sentence-transformers": ["text embeddings"],
  "spacy": ["NLP"],
  "nltk": ["NLP"],
  "onnxruntime": ["model inference"],
  "filterpy": ["Kalman filtering", "sensor fusion"],
  "pykalman": ["Kalman filtering"],

  "pandas": ["data analysis"],
  "polars": ["dataframes"],
  "numpy": ["numerical computing"],
  "scipy": ["scientific computing"],
  "duckdb": ["analytical sql"],
  "pyarrow": ["columnar data"],
  "dask": ["parallel computing"],

  "ccxt": ["crypto exchange", "market data"],
  "python-binance": ["crypto exchange"],
  "pybit": ["crypto exchange"],
  "web3": ["blockchain", "ethereum"],
  "ethers": ["ethereum", "smart contracts"],
  "viem": ["ethereum", "smart contracts"],
  "@solana/web3.js": ["solana"],
  "backtrader": ["backtesting", "trading strategy"],
  "vectorbt": ["backtesting", "trading strategy"],
  "zipline": ["backtesting"],
  "ta-lib": ["technical analysis"],
  "pandas-ta": ["technical analysis"],
  "ta": ["technical analysis"],

  "websockets": ["realtime streaming"],
  "ws": ["websockets"],
  "socket.io": ["realtime streaming"],
  "aiokafka": ["event streaming"],
  "kafka-python": ["event streaming"],
  "confluent-kafka": ["event streaming"],
  "pika": ["message queue"],
  "celery": ["task queue"],
  "bullmq": ["job queue"],

  "ffmpeg": ["video processing"],
  "fluent-ffmpeg": ["video processing"],
  "moviepy": ["video editing"],
  "pydub": ["audio processing"],
  "librosa": ["audio analysis"],

  "playwright": ["browser automation"],
  "puppeteer": ["browser automation"],
  "selenium": ["browser automation"],
  "scrapy": ["web scraping"],
  "beautifulsoup4": ["web scraping"],
  "three": ["3d rendering"],
  "@react-three/fiber": ["3d rendering"],
  "d3": ["data visualization"],
  "recharts": ["data visualization"],
};

export function capabilitiesFromDeps(deps: Iterable<string>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of deps) {
    const caps = DEP_CAPABILITIES[raw.trim().toLowerCase()];
    if (!caps) continue;
    for (const c of caps) {
      const key = c.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(c);
    }
  }
  return out;
}

const GENERIC_TAGS = new Set([
  "data", "api", "apis", "web", "webapp", "app", "ui", "ux", "frontend",
  "backend", "fullstack", "database", "cli", "tooling", "testing", "logging",
  "auth", "devops", "infrastructure", "deployment", "monitoring", "analytics",
  "dashboard", "dashboards", "automation", "integration", "platform",
  "python", "javascript", "typescript", "java", "golang", "rust", "ruby",
  "php", "swift", "kotlin", "scala", "node", "nodejs", "asyncio",
  "claude code", "claude-code", "claude code configuration", "claude code config",
  "ai assistant", "ai coding assistant", "ai coding", "coding agent", "coding agents",
  "cursor", "copilot", "github copilot", "model context protocol", "mcp",
  "mcp server", "agent configuration", "ai agents", "ai agent", "agentic",
  "slash commands", "subagents", "hooks", "claude", "gemini", "codex",
]);

export function mergeCapabilityTags(
  llmTags: Array<string | null | undefined>,
  depTags: string[],
  cap = 12,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of [...llmTags, ...depTags]) {
    if (typeof raw !== "string") continue;
    const tag = raw.trim().replace(/\s+/g, " ");
    if (tag.length < 3 || tag.length > 40) continue;
    if (tag.split(" ").length > 5) continue;
    const key = tag.toLowerCase();
    if (GENERIC_TAGS.has(key)) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
    if (out.length >= cap) break;
  }
  return out;
}
