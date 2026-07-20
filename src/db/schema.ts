import { sqliteTable, text, integer, real, index, uniqueIndex, primaryKey } from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";

export const users = sqliteTable(
  "users",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    firebaseUid: text("firebase_uid").notNull(),
    email: text("email").notNull(),
    displayName: text("display_name"),
    role: text("role").notNull().default("user"),
    status: text("status").notNull().default("active"),
    canUseSharedLlm: integer("can_use_shared_llm", { mode: "boolean" }).notNull().default(false),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    lastLoginAt: integer("last_login_at", { mode: "timestamp" }),
    lastViewedAt: integer("last_viewed_at", { mode: "timestamp" }),
    lastMcpCheckAt: integer("last_mcp_check_at", { mode: "timestamp" }),
    dekCiphertext: text("dek_ciphertext"),
  },
  (t) => ({
    uniqUid: uniqueIndex("uniq_user_firebase_uid").on(t.firebaseUid),
    uniqEmail: uniqueIndex("uniq_user_email").on(t.email),
  })
);

export const userSettings = sqliteTable(
  "user_settings",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    githubToken: text("github_token"),
    githubWriteToken: text("github_write_token"),
    deepseekApiKey: text("deepseek_api_key"),
    anthropicApiKey: text("anthropic_api_key"),
    llmPrimaryApiKey: text("llm_primary_api_key"),
    llmPrimaryBaseUrl: text("llm_primary_base_url"),
    llmPrimaryModel: text("llm_primary_model"),
    llmSensitiveApiKey: text("llm_sensitive_api_key"),
    llmSensitiveBaseUrl: text("llm_sensitive_base_url"),
    llmSensitiveModel: text("llm_sensitive_model"),
    llmSensitiveWireFormat: text("llm_sensitive_wire_format"),
    extraDocPaths: text("extra_doc_paths"),
    threadsHandles: text("threads_handles"),
    redditSubs: text("reddit_subs"),
    tiktokHandles: text("tiktok_handles"),
    emailToAddress: text("email_to_address"),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    cronHourUtc: integer("cron_hour_utc").notNull().default(6),
    dailyCostCapUsd: real("daily_cost_cap_usd").notNull().default(5.0),
    webhookUrl: text("webhook_url"),
    webhookKind: text("webhook_kind").notNull().default("generic"),
    ingestTokenHash: text("ingest_token_hash"),
    ingestTokenExpiresAt: integer("ingest_token_expires_at", { mode: "timestamp" }),
    ingestTokenLastUsedAt: integer("ingest_token_last_used_at", { mode: "timestamp" }),
    detectedLanguages: text("detected_languages"),
    filterMode: text("filter_mode").notNull().default("tags"),
    subscriptionTier: text("subscription_tier").notNull().default("skill"),
    immersionTier: text("immersion_tier").notNull().default("off"),
    weeklyBriefEnabled: integer("weekly_brief_enabled", { mode: "boolean" }).notNull().default(true),
    digestEnabled: integer("digest_enabled", { mode: "boolean" }).notNull().default(true),
    securityAlertsEnabled: integer("security_alerts_enabled", { mode: "boolean" }).notNull().default(true),
    briefFrequency: text("brief_frequency").notNull().default("weekly"),
    autogroundEnabled: integer("autoground_enabled", { mode: "boolean" }).notNull().default(true),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (t) => ({
    uniqUser: uniqueIndex("uniq_settings_user").on(t.userId),
    uniqIngestHash: uniqueIndex("uniq_settings_ingest_hash").on(t.ingestTokenHash),
  })
);

export const curatedSources = sqliteTable(
  "curated_sources",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    kind: text("kind").notNull(),
    value: text("value").notNull(),
    label: text("label"),
    addedByUserId: integer("added_by_user_id").references(() => users.id),
    proposalId: integer("proposal_id"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (t) => ({
    uniqKindValue: uniqueIndex("uniq_curated_kind_value").on(t.kind, t.value),
  })
);

export const proposedSources = sqliteTable(
  "proposed_sources",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    value: text("value").notNull(),
    note: text("note"),
    status: text("status").notNull().default("pending"),
    reviewedByUserId: integer("reviewed_by_user_id").references(() => users.id),
    reviewedAt: integer("reviewed_at", { mode: "timestamp" }),
    adminNote: text("admin_note"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (t) => ({
    idxStatus: index("idx_proposal_status").on(t.status),
    idxUser: index("idx_proposal_user").on(t.userId),
  })
);

export const candidates = sqliteTable(
  "candidates",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id").references(() => users.id, { onDelete: "cascade" }),
    source: text("source").notNull(),
    sourceItemId: text("source_item_id").notNull(),
    title: text("title"),
    url: text("url").notNull(),
    githubUrl: text("github_url"),
    author: text("author"),
    score: integer("score"),
    postedAt: integer("posted_at", { mode: "timestamp" }),
    createdAt: integer("created_at", { mode: "timestamp" }),
    fetchedAt: integer("fetched_at", { mode: "timestamp" }).notNull(),
    rawJson: text("raw_json"),
    primaryLanguage: text("primary_language"),
    topics: text("topics"),
    repoShape: text("repo_shape"),
    embedding: text("embedding"),
    embeddingContentHash: text("embedding_content_hash"),
    embeddingGeneratedAt: integer("embedding_generated_at", { mode: "timestamp" }),
    readmeHead: text("readme_head"),
    modality: text("modality"),
    capabilitySummary: text("capability_summary"),
    classifierKind: text("classifier_kind"),
  },
  (t) => ({
    uniqSourceItem: uniqueIndex("uniq_source_item_user").on(t.userId, t.source, t.sourceItemId),
    idxGithub: index("idx_candidates_github").on(t.githubUrl),
    idxUser: index("idx_candidates_user").on(t.userId),
    idxUserFetched: index("idx_candidates_user_fetched").on(t.userId, t.fetchedAt),
  })
);

export const repos = sqliteTable(
  "repos",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    owner: text("owner").notNull(),
    name: text("name").notNull(),
    url: text("url").notNull(),
    description: text("description"),
    stars: integer("stars"),
    forks: integer("forks"),
    license: text("license"),
    primaryLanguage: text("primary_language"),
    pushedAt: integer("pushed_at", { mode: "timestamp" }),
    createdAt: integer("created_at", { mode: "timestamp" }),
    defaultBranch: text("default_branch"),
    readmeMd: text("readme_md"),
    readmeSha: text("readme_sha"),
    firstSeenAt: integer("first_seen_at", { mode: "timestamp" }).notNull(),
    lastSeenAt: integer("last_seen_at", { mode: "timestamp" }).notNull(),
  },
  (t) => ({
    uniqRepoCi: uniqueIndex("uniq_repo_ci").on(sql`lower(${t.owner})`, sql`lower(${t.name})`),
  })
);

export const safetyScans = sqliteTable("safety_scans", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  repoId: integer("repo_id").notNull().references(() => repos.id, { onDelete: "cascade" }),
  scannedAt: integer("scanned_at", { mode: "timestamp" }).notNull(),
  postinstallHooks: text("postinstall_hooks"),
  suspiciousPatterns: text("suspicious_patterns"),
  ageDays: integer("age_days"),
  daysSincePush: integer("days_since_push"),
  contributorCount: integer("contributor_count"),
  starVelocity: real("star_velocity"),
  secretsFound: integer("secrets_found", { mode: "boolean" }).default(false),
  riskLevel: text("risk_level"),
  notes: text("notes"),
});

export const projectProfiles = sqliteTable(
  "project_profiles",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id").references(() => users.id, { onDelete: "cascade" }),
    slug: text("slug").notNull(),
    path: text("path").notNull(),
    localPath: text("local_path"),
    immersionTier: text("immersion_tier"),
    name: text("name").notNull(),
    primaryLanguage: text("primary_language"),
    readmeMd: text("readme_md"),
    claudeMd: text("claude_md"),
    techSummary: text("tech_summary"),
    agentReport: text("agent_report"),
    depVersions: text("dep_versions"),
    shapeJson: text("shape_json"),
    searchKeywords: text("search_keywords"),
    profileHash: text("profile_hash").notNull(),
    summaryJson: text("summary_json"),
    summaryHash: text("summary_hash"),
    summaryGeneratedAt: integer("summary_generated_at", { mode: "timestamp" }),
    summaryPromptVersion: text("summary_prompt_version"),
    searchVectorsJson: text("search_vectors_json"),
    searchVectorsSummaryHash: text("search_vectors_summary_hash"),
    searchVectorsGeneratedAt: integer("search_vectors_generated_at", { mode: "timestamp" }),
    searchVectorsPromptVersion: text("search_vectors_prompt_version"),
    activityJson: text("activity_json"),
    activityGeneratedAt: integer("activity_generated_at", { mode: "timestamp" }),
    activityHeadSha: text("activity_head_sha"),
    depHealthJson: text("dep_health_json"),
    depHealthGeneratedAt: integer("dep_health_generated_at", { mode: "timestamp" }),
    nudgedAt: integer("nudged_at", { mode: "timestamp" }),
    active: integer("active", { mode: "boolean" }).notNull().default(true),
    included: integer("included", { mode: "boolean" }).notNull().default(true),
    sensitivity: text("sensitivity").notNull().default("low"),
    llmProvider: text("llm_provider").notNull().default("auto"),
    githubFullName: text("github_full_name"),
    productKey: text("product_key"),
    tags: text("tags"),
    fingerprintHash: text("fingerprint_hash"),
    embedding: text("embedding"),
    embeddingContentHash: text("embedding_content_hash"),
    embeddingGeneratedAt: integer("embedding_generated_at", { mode: "timestamp" }),
    facetEmbeddings: text("facet_embeddings"),
    domainAnchor: text("domain_anchor"),
    lastQueriedAt: integer("last_queried_at", { mode: "timestamp" }),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (t) => ({
    uniqSlug: uniqueIndex("uniq_profile_user_slug").on(t.userId, t.slug),
    idxUser: index("idx_profile_user").on(t.userId),
  })
);

export const userMatchState = sqliteTable(
  "user_match_state",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    repoId: integer("repo_id").notNull().references(() => repos.id, { onDelete: "cascade" }),
    projectId: integer("project_id").references(() => projectProfiles.id, { onDelete: "set null" }),
    status: text("status").notNull(),
    surfacedAt: integer("surfaced_at", { mode: "timestamp" }).notNull(),
    surfacedCount: integer("surfaced_count").notNull().default(0),
    actionAt: integer("action_at", { mode: "timestamp" }),
    handoffPrUrl: text("handoff_pr_url"),
    userNote: text("user_note"),
  },
  (t) => ({
    uniqUserRepoProject: uniqueIndex("uniq_user_match_state_repo_project").on(t.userId, t.repoId, t.projectId),
    uniqUserRepoNullProject: uniqueIndex("uniq_user_match_state_repo_null_project").on(t.userId, t.repoId).where(sql`${t.projectId} is null`),
    idxUserStatus: index("idx_user_match_state_user_status").on(t.userId, t.status),
    idxUserSurfaced: index("idx_user_match_state_surfaced").on(t.userId, t.surfacedAt),
  })
);

export const triageEvents = sqliteTable(
  "triage_events",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    repoId: integer("repo_id").notNull().references(() => repos.id, { onDelete: "cascade" }),
    projectId: integer("project_id").references(() => projectProfiles.id, { onDelete: "set null" }),
    verdict: text("verdict").notNull(),
    score: integer("score"),
    effortBand: text("effort_band"),
    matchedFacet: text("matched_facet"),
    facetModality: text("facet_modality"),
    reasonCode: text("reason_code"),
    matchedCosine: real("matched_cosine"),
    oneLine: text("one_line"),
    writeup: text("writeup"),
    sessionId: text("session_id"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (t) => ({
    idxUserCreated: index("idx_triage_events_user_created").on(t.userId, t.createdAt),
    idxUserRepo: index("idx_triage_events_user_repo").on(t.userId, t.repoId),
    idxSession: index("idx_triage_events_session").on(t.userId, t.sessionId),
  })
);

export const triageInsights = sqliteTable(
  "triage_insights",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    text: text("text").notNull(),
    viaCandidateRepoId: integer("via_candidate_repo_id").references(() => repos.id, { onDelete: "set null" }),
    appliesToProjectId: integer("applies_to_project_id").references(() => projectProfiles.id, { onDelete: "set null" }),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (t) => ({
    idxUserCreated: index("idx_triage_insights_user_created").on(t.userId, t.createdAt),
    idxUserKind: index("idx_triage_insights_user_kind").on(t.userId, t.kind),
  })
);

export const repoQuality = sqliteTable(
  "repo_quality",
  {
    repoId: integer("repo_id").primaryKey().references(() => repos.id, { onDelete: "cascade" }),
    adoptUsers: integer("adopt_users").notNull().default(0),
    portUsers: integer("port_users").notNull().default(0),
    skipUsers: integer("skip_users").notNull().default(0),
    deferUsers: integer("defer_users").notNull().default(0),
    totalUsers: integer("total_users").notNull().default(0),
    avgScore: real("avg_score"),
    lastTriagedAt: integer("last_triaged_at", { mode: "timestamp" }),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (t) => ({
    idxSkip: index("idx_repo_quality_skip").on(t.skipUsers, t.totalUsers),
    idxPositive: index("idx_repo_quality_positive").on(t.adoptUsers, t.portUsers),
  })
);

export const matches = sqliteTable(
  "matches",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id").references(() => users.id, { onDelete: "cascade" }),
    repoId: integer("repo_id").notNull().references(() => repos.id, { onDelete: "cascade" }),
    projectId: integer("project_id").references(() => projectProfiles.id, { onDelete: "cascade" }),
    runId: integer("run_id").notNull(),
    relevance: text("relevance").notNull(),
    relevanceScore: integer("relevance_score"),
    summary: text("summary"),
    whyUseful: text("why_useful"),
    suggestedUse: text("suggested_use"),
    integrationApproach: text("integration_approach"),
    effortBand: text("effort_band"),
    risks: text("risks"),
    writeupMd: text("writeup_md"),
    userStatus: text("user_status").notNull().default("unread"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    handoffPrUrl: text("handoff_pr_url"),
    handoffCreatedAt: integer("handoff_created_at", { mode: "timestamp" }),
    handoffPrStatus: text("handoff_pr_status"),
    handoffPrCheckedAt: integer("handoff_pr_checked_at", { mode: "timestamp" }),
    integratedAt: integer("integrated_at", { mode: "timestamp" }),
    personalNote: text("personal_note"),
    userFeedback: text("user_feedback"),
    sourceKind: text("source_kind"),
    archivedAt: integer("archived_at", { mode: "timestamp" }),
    matchedOutcome: text("matched_outcome"),
    matchedOutcomeSource: text("matched_outcome_source"),
    matchedOutcomeConfidence: text("matched_outcome_confidence"),
    discoveryMode: text("discovery_mode"),
    resurfacedFromMatchId: integer("resurfaced_from_match_id"),
    prunedDepName: text("pruned_dep_name"),
    prunedDepEcosystem: text("pruned_dep_ecosystem"),
    prunedDepAction: text("pruned_dep_action"),
    prunedDepVersion: text("pruned_dep_version"),
    prunedDepReplacement: text("pruned_dep_replacement"),
  },
  (t) => ({
    idxRepoProject: index("idx_match_repo_project").on(t.repoId, t.projectId),
    idxRun: index("idx_match_run").on(t.runId),
    idxUser: index("idx_match_user").on(t.userId),
  })
);

export const repoIndexes = sqliteTable(
  "repo_indexes",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    repoId: integer("repo_id").notNull().references(() => repos.id, { onDelete: "cascade" }),
    readmeSha: text("readme_sha"),
    builtAt: integer("built_at", { mode: "timestamp" }).notNull(),
    chunkCount: integer("chunk_count").notNull(),
    byteCount: integer("byte_count").notNull(),
    indexVersion: text("index_version").notNull(),
    totalTokens: integer("total_tokens").notNull(),
  },
  (t) => ({
    uniqRepoVersion: uniqueIndex("uniq_repo_index_version").on(t.repoId, t.indexVersion),
    idxBuilt: index("idx_repo_indexes_built").on(t.builtAt),
  })
);

export const repoChunks = sqliteTable(
  "repo_chunks",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    indexId: integer("index_id").notNull().references(() => repoIndexes.id, { onDelete: "cascade" }),
    filePath: text("file_path").notNull(),
    startLine: integer("start_line").notNull(),
    endLine: integer("end_line").notNull(),
    language: text("language"),
    content: text("content").notNull(),
    docLength: integer("doc_length").notNull(),
  },
  (t) => ({
    idxIndex: index("idx_repo_chunks_index").on(t.indexId),
  })
);

export const repoChunkTerms = sqliteTable(
  "repo_chunk_terms",
  {
    indexId: integer("index_id").notNull().references(() => repoIndexes.id, { onDelete: "cascade" }),
    term: text("term").notNull(),
    chunkId: integer("chunk_id").notNull().references(() => repoChunks.id, { onDelete: "cascade" }),
    freq: integer("freq").notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.indexId, t.term, t.chunkId] }),
    idxTerm: index("idx_repo_chunk_terms_term").on(t.indexId, t.term),
  })
);

export const resurfaceAttempts = sqliteTable(
  "resurface_attempts",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    repoId: integer("repo_id").notNull().references(() => repos.id, { onDelete: "cascade" }),
    projectId: integer("project_id").notNull().references(() => projectProfiles.id, { onDelete: "cascade" }),
    attemptedAt: integer("attempted_at", { mode: "timestamp" }).notNull(),
    outcome: text("outcome").notNull(),
  },
  (t) => ({
    uniqPair: uniqueIndex("uniq_resurface_attempt_pair").on(t.userId, t.repoId, t.projectId),
    idxUserTime: index("idx_resurface_attempts_user_time").on(t.userId, t.attemptedAt),
  })
);

export const creatorAliases = sqliteTable(
  "creator_aliases",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    kind: text("kind").notNull(),
    value: text("value").notNull(),
    creatorKey: text("creator_key").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (t) => ({
    uniqKindValue: uniqueIndex("uniq_creator_alias_kind_value").on(t.kind, t.value),
    idxCreator: index("idx_creator_alias_creator").on(t.creatorKey),
  })
);

export const secretAccessLog = sqliteTable(
  "secret_access_log",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id").references(() => users.id, { onDelete: "cascade" }),
    column: text("column").notNull(),
    reason: text("reason").notNull(),
    success: integer("success", { mode: "boolean" }).notNull().default(true),
    errorMessage: text("error_message"),
    accessedAt: integer("accessed_at", { mode: "timestamp" }).notNull(),
  },
  (t) => ({
    idxUserTime: index("idx_secret_access_user_time").on(t.userId, t.accessedAt),
    idxReasonTime: index("idx_secret_access_reason_time").on(t.reason, t.accessedAt),
  })
);

export const pipelineEvents = sqliteTable(
  "pipeline_events",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    runId: integer("run_id").notNull(),
    userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
    kind: text("kind").notNull(),
    message: text("message").notNull(),
  },
  (t) => ({
    idxRunTime: index("idx_pipeline_events_run_time").on(t.runId, t.createdAt),
  })
);

export const digestRuns = sqliteTable(
  "digest_runs",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id").references(() => users.id, { onDelete: "cascade" }),
    startedAt: integer("started_at", { mode: "timestamp" }).notNull(),
    finishedAt: integer("finished_at", { mode: "timestamp" }),
    candidatesFound: integer("candidates_found").default(0),
    reposAnalyzed: integer("repos_analyzed").default(0),
    matchesCreated: integer("matches_created").default(0),
    emailSent: integer("email_sent", { mode: "boolean" }).default(false),
    errorLog: text("error_log"),
    deepseekInputTokens: integer("deepseek_input_tokens").default(0),
    deepseekOutputTokens: integer("deepseek_output_tokens").default(0),
    anthropicInputTokens: integer("anthropic_input_tokens").default(0),
    anthropicOutputTokens: integer("anthropic_output_tokens").default(0),
    costUsd: real("cost_usd").default(0),
    pausedReason: text("paused_reason"),
  },
  (t) => ({
    idxUserTime: index("idx_digest_runs_user_time").on(t.userId, t.startedAt),
  })
);

export const matchInsights = sqliteTable(
  "match_insights",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id").references(() => users.id, { onDelete: "cascade" }),
    runId: integer("run_id").notNull(),
    kind: text("kind").notNull(),
    title: text("title").notNull(),
    bodyMd: text("body_md").notNull(),
    evidenceMatchIds: text("evidence_match_ids").notNull(),
    primaryProjectSlug: text("primary_project_slug"),
    themes: text("themes"),
    userStatus: text("user_status").notNull().default("unread"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (t) => ({
    idxUserRun: index("idx_insights_user_run").on(t.userId, t.runId),
    idxUserCreated: index("idx_insights_user_created").on(t.userId, t.createdAt),
  })
);

export const catalogueRepos = sqliteTable(
  "catalogue_repos",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    fullName: text("full_name").notNull(),
    owner: text("owner").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    url: text("url"),
    topics: text("topics"),
    stars: integer("stars"),
    primaryLanguage: text("primary_language"),
    repoShape: text("repo_shape"),
    license: text("license"),
    pushedAt: integer("pushed_at", { mode: "timestamp" }),
    createdAt: integer("created_at", { mode: "timestamp" }),
    embedding: text("embedding"),
    readmeHead: text("readme_head"),
    capabilities: text("capabilities"),
    kind: text("kind"),
    modality: text("modality"),
    firstSeen: integer("first_seen", { mode: "timestamp" }).notNull(),
    lastSeen: integer("last_seen", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (t) => ({
    uniqFullName: uniqueIndex("uniq_catalogue_full_name").on(t.fullName),
    idxStars: index("idx_catalogue_stars").on(t.stars),
  })
);

export const catalogueCapabilities = sqliteTable("catalogue_capabilities", {
  label: text("label").primaryKey(),
  lastRefreshedAt: integer("last_refreshed_at", { mode: "timestamp" }).notNull(),
  repoCount: integer("repo_count").notNull().default(0),
  embedding: text("embedding"),
});

export const graphNodes = sqliteTable(
  "graph_nodes",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id").notNull(),
    kind: text("kind").notNull(),
    nodeKey: text("node_key").notNull(),
    label: text("label").notNull(),
    data: text("data"),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (t) => ({
    uniqNode: uniqueIndex("uniq_graph_node").on(t.userId, t.kind, t.nodeKey),
    idxUserKind: index("idx_graph_node_user_kind").on(t.userId, t.kind),
  }),
);

export const graphEdges = sqliteTable(
  "graph_edges",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id").notNull(),
    kind: text("kind").notNull(),
    srcId: integer("src_id").notNull(),
    dstId: integer("dst_id").notNull(),
    weight: real("weight"),
    data: text("data"),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (t) => ({
    idxUserKind: index("idx_graph_edge_user_kind").on(t.userId, t.kind),
    idxSrc: index("idx_graph_edge_src").on(t.userId, t.srcId),
    idxDst: index("idx_graph_edge_dst").on(t.userId, t.dstId),
  }),
);

export const userGraphMeta = sqliteTable("user_graph_meta", {
  userId: integer("user_id").primaryKey(),
  contentHash: text("content_hash"),
  nodeCount: integer("node_count").notNull().default(0),
  edgeCount: integer("edge_count").notNull().default(0),
  builtAt: integer("built_at", { mode: "timestamp" }),
});

export const atlasCarts = sqliteTable(
  "atlas_carts",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id").notNull(),
    name: text("name").notNull(),
    baseCart: text("base_cart").notNull(),
    layout: text("layout"),
    filtersJson: text("filters_json"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (t) => ({
    uniqName: uniqueIndex("uniq_atlas_cart_user_name").on(t.userId, t.name),
    idxUser: index("idx_atlas_cart_user").on(t.userId),
  }),
);

export const pricingTools = sqliteTable(
  "pricing_tools",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    category: text("category"),
    subCategory: text("sub_category"),
    vendor: text("vendor").notNull(),
    tool: text("tool").notNull(),
    pricingUrl: text("pricing_url").notNull(),
    notes: text("notes"),
    detectTokens: text("detect_tokens"),
    active: integer("active", { mode: "boolean" }).notNull().default(true),
    lastScrapedAt: integer("last_scraped_at", { mode: "timestamp" }),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (t) => ({
    uniqUrl: uniqueIndex("uniq_pricing_tool_url").on(t.pricingUrl),
    idxDue: index("idx_pricing_tools_due").on(t.active, t.lastScrapedAt),
  }),
);

export const pricingSnapshots = sqliteTable(
  "pricing_snapshots",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    toolId: integer("tool_id").notNull().references(() => pricingTools.id, { onDelete: "cascade" }),
    capturedAt: integer("captured_at", { mode: "timestamp" }).notNull(),
    ok: integer("ok", { mode: "boolean" }).notNull().default(false),
    amounts: text("amounts"),
    plans: text("plans"),
    hash: text("hash"),
    error: text("error"),
  },
  (t) => ({
    idxToolTime: index("idx_pricing_snapshots_tool").on(t.toolId, t.capturedAt),
  }),
);

export const pricingChanges = sqliteTable(
  "pricing_changes",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    toolId: integer("tool_id").notNull().references(() => pricingTools.id, { onDelete: "cascade" }),
    detectedAt: integer("detected_at", { mode: "timestamp" }).notNull(),
    summary: text("summary").notNull(),
    plan: text("plan"),
    beforeJson: text("before_json"),
    afterJson: text("after_json"),
  },
  (t) => ({
    idxTime: index("idx_pricing_changes_time").on(t.detectedAt),
  }),
);

export const pricingSurfaces = sqliteTable(
  "pricing_surfaces",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    changeId: integer("change_id").notNull().references(() => pricingChanges.id, { onDelete: "cascade" }),
    surfacedAt: integer("surfaced_at", { mode: "timestamp" }).notNull(),
  },
  (t) => ({
    uniqUserChange: uniqueIndex("uniq_pricing_surface").on(t.userId, t.changeId),
  }),
);

export const announcementSources = sqliteTable(
  "announcement_sources",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    sourceId: text("source_id").notNull(),
    vendor: text("vendor").notNull(),
    product: text("product").notNull(),
    category: text("category"),
    subCategory: text("sub_category"),
    sourceUrl: text("source_url").notNull(),
    sourceType: text("source_type").notNull(),
    eventTypes: text("event_types"),
    priority: text("priority").notNull().default("P2"),
    pollFrequency: text("poll_frequency"),
    parserStrategy: text("parser_strategy"),
    ecosystems: text("ecosystems"),
    keywords: text("keywords"),
    detectTokens: text("detect_tokens"),
    active: integer("active", { mode: "boolean" }).notNull().default(true),
    urlConfidence: text("url_confidence"),
    seedStatus: text("seed_status"),
    willBreakApp: integer("will_break_app", { mode: "boolean" }).notNull().default(false),
    securityIssue: integer("security_issue", { mode: "boolean" }).notNull().default(false),
    billIncrease: integer("bill_increase", { mode: "boolean" }).notNull().default(false),
    upgradeNeeded: integer("upgrade_needed", { mode: "boolean" }).notNull().default(false),
    notes: text("notes"),
    lastCheckedAt: integer("last_checked_at", { mode: "timestamp" }),
    lastCheckStatus: text("last_check_status"),
    consecutiveFailures: integer("consecutive_failures").notNull().default(0),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (t) => ({
    uniqSourceId: uniqueIndex("uniq_announcement_source_id").on(t.sourceId),
    idxTypeActive: index("idx_announcement_sources_type").on(t.sourceType, t.active),
  }),
);

export const announcementPageCache = sqliteTable("announcement_page_cache", {
  sourcePk: integer("source_pk").primaryKey().references(() => announcementSources.id, { onDelete: "cascade" }),
  text: text("text").notNull(),
  hash: text("hash").notNull(),
  fetchedAt: integer("fetched_at", { mode: "timestamp" }).notNull(),
});

export const rawAnnouncements = sqliteTable(
  "raw_announcements",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    sourcePk: integer("source_pk").notNull().references(() => announcementSources.id, { onDelete: "cascade" }),
    canonicalUrl: text("canonical_url").notNull(),
    title: text("title").notNull(),
    summary: text("summary"),
    publishedAt: integer("published_at", { mode: "timestamp" }),
    fetchedAt: integer("fetched_at", { mode: "timestamp" }).notNull(),
    rawHash: text("raw_hash").notNull(),
  },
  (t) => ({
    uniqRaw: uniqueIndex("uniq_raw_announcement").on(t.sourcePk, t.rawHash),
    idxFetched: index("idx_raw_announcements_fetched").on(t.fetchedAt),
  }),
);

export const classifiedEvents = sqliteTable(
  "classified_events",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    rawId: integer("raw_id").references(() => rawAnnouncements.id, { onDelete: "cascade" }),
    sourcePk: integer("source_pk").notNull().references(() => announcementSources.id, { onDelete: "cascade" }),
    eventType: text("event_type").notNull(),
    severity: text("severity").notNull(),
    title: text("title").notNull(),
    summary: text("summary"),
    url: text("url"),
    willBreakApp: integer("will_break_app", { mode: "boolean" }).notNull().default(false),
    securityIssue: integer("security_issue", { mode: "boolean" }).notNull().default(false),
    billIncrease: integer("bill_increase", { mode: "boolean" }).notNull().default(false),
    upgradeNeeded: integer("upgrade_needed", { mode: "boolean" }).notNull().default(false),
    detectedAt: integer("detected_at", { mode: "timestamp" }).notNull(),
  },
  (t) => ({
    idxDetected: index("idx_classified_events_detected").on(t.detectedAt),
    idxType: index("idx_classified_events_type").on(t.eventType, t.severity),
  }),
);

export const announcementSurfaces = sqliteTable(
  "announcement_surfaces",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    eventId: integer("event_id").notNull().references(() => classifiedEvents.id, { onDelete: "cascade" }),
    surfacedAt: integer("surfaced_at", { mode: "timestamp" }).notNull(),
  },
  (t) => ({
    uniqUserEvent: uniqueIndex("uniq_announcement_surface").on(t.userId, t.eventId),
  }),
);

export const deadlineEvents = sqliteTable(
  "deadline_events",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    dedupeKey: text("dedupe_key").notNull(),
    kind: text("kind").notNull(),
    product: text("product").notNull(),
    cycle: text("cycle"),
    title: text("title").notNull(),
    url: text("url"),
    deadline: integer("deadline", { mode: "timestamp" }).notNull(),
    detectTokens: text("detect_tokens"),
    sourcePk: integer("source_pk").references(() => announcementSources.id, { onDelete: "set null" }),
    detectedAt: integer("detected_at", { mode: "timestamp" }).notNull(),
  },
  (t) => ({
    uniqKey: uniqueIndex("uniq_deadline_key").on(t.dedupeKey),
    idxDeadline: index("idx_deadline_events_deadline").on(t.deadline),
  }),
);

export const deadlineSurfaces = sqliteTable(
  "deadline_surfaces",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    deadlineId: integer("deadline_id").notNull().references(() => deadlineEvents.id, { onDelete: "cascade" }),
    phase: text("phase").notNull(),
    surfacedAt: integer("surfaced_at", { mode: "timestamp" }).notNull(),
  },
  (t) => ({
    uniqUserDeadlinePhase: uniqueIndex("uniq_deadline_surface").on(t.userId, t.deadlineId, t.phase),
  }),
);

export const queuedActions = sqliteTable(
  "queued_actions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    refId: integer("ref_id"),
    title: text("title").notNull(),
    note: text("note"),
    projectSlug: text("project_slug"),
    status: text("status").notNull().default("queued"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    resolvedAt: integer("resolved_at", { mode: "timestamp" }),
    lastRemindedAt: integer("last_reminded_at", { mode: "timestamp" }),
  },
  (t) => ({
    idxUserStatus: index("idx_queued_actions_user").on(t.userId, t.status),
  }),
);

export const toolPrefs = sqliteTable(
  "tool_prefs",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    tool: text("tool").notNull(),
    plan: text("plan"),
    migrateOff: integer("migrate_off", { mode: "boolean" }).notNull().default(false),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (t) => ({ uniqUserTool: uniqueIndex("uniq_tool_pref").on(t.userId, t.tool) }),
);

export const capabilityGoals = sqliteTable(
  "capability_goals",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    projectSlug: text("project_slug"),
    label: text("label").notNull(),
    descriptor: text("descriptor"),
    status: text("status").notNull().default("active"),
    embedding: text("embedding"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    resolvedAt: integer("resolved_at", { mode: "timestamp" }),
  },
  (t) => ({ idxUserStatus: index("idx_capability_goals_user").on(t.userId, t.status) }),
);

export const capabilityCurations = sqliteTable(
  "capability_curations",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    normLabel: text("norm_label").notNull(),
    action: text("action").notNull(),
    target: text("target"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (t) => ({ uniqUserLabel: uniqueIndex("uniq_capability_curation").on(t.userId, t.normLabel) }),
);

export const nodeNotes = sqliteTable(
  "node_notes",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    nodeKey: text("node_key").notNull(),
    note: text("note").notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (t) => ({ uniqUserNode: uniqueIndex("uniq_node_note").on(t.userId, t.kind, t.nodeKey) }),
);

export const briefLog = sqliteTable(
  "brief_log",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    weekKey: text("week_key").notNull(),
    sentAt: integer("sent_at", { mode: "timestamp" }).notNull(),
  },
  (t) => ({
    uniqUserWeek: uniqueIndex("uniq_brief_user_week").on(t.userId, t.weekKey),
  }),
);

export const alertLog = sqliteTable(
  "alert_log",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    eventId: integer("event_id").notNull().references(() => classifiedEvents.id, { onDelete: "cascade" }),
    channel: text("channel").notNull(),
    sentAt: integer("sent_at", { mode: "timestamp" }).notNull(),
  },
  (t) => ({
    uniqUserEventChannel: uniqueIndex("uniq_alert_user_event").on(t.userId, t.eventId, t.channel),
  }),
);

export const adminAudit = sqliteTable(
  "admin_audit",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    actorUserId: integer("actor_user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    actorEmail: text("actor_email").notNull(),
    action: text("action").notNull(),
    targetType: text("target_type"),
    targetId: integer("target_id"),
    targetLabel: text("target_label"),
    meta: text("meta"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (t) => ({
    idxTime: index("idx_admin_audit_time").on(t.createdAt),
  }),
);

export const adminTotp = sqliteTable(
  "admin_totp",
  {
    userId: integer("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
    secret: text("secret").notNull(),
    confirmedAt: integer("confirmed_at", { mode: "timestamp" }),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
);

export const adminPasskeys = sqliteTable(
  "admin_passkeys",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    credentialId: text("credential_id").notNull().unique(),
    publicKey: text("public_key").notNull(),
    counter: integer("counter").notNull().default(0),
    transports: text("transports"),
    label: text("label"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    lastUsedAt: integer("last_used_at", { mode: "timestamp" }),
  },
  (t) => ({
    idxUser: index("idx_admin_passkeys_user").on(t.userId),
  }),
);

export const leapSurfaces = sqliteTable(
  "leap_surfaces",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    projectId: integer("project_id").notNull().references(() => projectProfiles.id, { onDelete: "cascade" }),
    leapKey: text("leap_key").notNull(),
    surfacedAt: integer("surfaced_at", { mode: "timestamp" }).notNull(),
  },
  (t) => ({
    idxUserProject: index("idx_leap_surfaces_user_project").on(t.userId, t.projectId, t.surfacedAt),
  }),
);

export const keystoneCapabilities = sqliteTable(
  "keystone_capabilities",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    label: text("label").notNull(),
    normLabel: text("norm_label").notNull(),
    domain: text("domain"),
    parentId: integer("parent_id"),
    modality: text("modality"),
    embedding: text("embedding"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }),
  },
  (t) => ({ uniqNorm: uniqueIndex("uniq_keystone_capability").on(t.normLabel) }),
);

export const keystoneSolutions = sqliteTable(
  "keystone_solutions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    kind: text("kind").notNull(),
    name: text("name").notNull(),
    normName: text("norm_name").notNull(),
    source: text("source"),
    description: text("description"),
    attributes: text("attributes"),
    embedding: text("embedding"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }),
  },
  (t) => ({ uniqKindName: uniqueIndex("uniq_keystone_solution").on(t.kind, t.normName) }),
);

export const keystoneEdges = sqliteTable(
  "keystone_edges",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    fromKind: text("from_kind").notNull(),
    fromId: integer("from_id").notNull(),
    toKind: text("to_kind").notNull(),
    toId: integer("to_id").notNull(),
    kind: text("kind").notNull(),
    weight: real("weight"),
    attributes: text("attributes"),
    source: text("source"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (t) => ({
    idxFrom: index("idx_keystone_edges_from").on(t.fromKind, t.fromId, t.kind),
    idxTo: index("idx_keystone_edges_to").on(t.toKind, t.toId, t.kind),
  }),
);

export const keystoneSurfaces = sqliteTable(
  "keystone_surfaces",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    projectId: integer("project_id").notNull().references(() => projectProfiles.id, { onDelete: "cascade" }),
    upgradeKey: text("upgrade_key").notNull(),
    surfacedAt: integer("surfaced_at", { mode: "timestamp" }).notNull(),
  },
  (t) => ({ uniqUserProjectUpgrade: uniqueIndex("uniq_keystone_surface").on(t.userId, t.projectId, t.upgradeKey) }),
);

export const matchFeatures = sqliteTable(
  "match_features",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    projectId: integer("project_id").references(() => projectProfiles.id, { onDelete: "set null" }),
    fullName: text("full_name").notNull(),
    surfacedAt: integer("surfaced_at", { mode: "timestamp" }).notNull(),
    cosine: real("cosine"),
    matchedFacet: text("matched_facet"),
    facetModality: text("facet_modality"),
    matchedProvenance: text("matched_provenance"),
    source: text("source"),
    repoShape: text("repo_shape"),
    stars: integer("stars"),
    language: text("language"),
    depMatch: integer("dep_match", { mode: "boolean" }).notNull().default(false),
    covered: integer("covered", { mode: "boolean" }).notNull().default(false),
    position: integer("position").notNull(),
    headlined: integer("headlined", { mode: "boolean" }).notNull().default(false),
  },
  (t) => ({ byUserName: index("idx_match_features_user_name").on(t.userId, t.fullName) }),
);

export const rankerWeights = sqliteTable(
  "ranker_weights",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id").references(() => users.id, { onDelete: "cascade" }),
    featureNames: text("feature_names").notNull(),
    weights: text("weights").notNull(),
    standardization: text("standardization").notNull(),
    auc: real("auc"),
    nPos: integer("n_pos"),
    nNeg: integer("n_neg"),
    trainedAt: integer("trained_at", { mode: "timestamp" }).notNull(),
    active: integer("active", { mode: "boolean" }).notNull().default(false),
  },
  (t) => ({ byUserActive: index("idx_ranker_weights_user_active").on(t.userId, t.active) }),
);
