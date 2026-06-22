# SkillSpector Security Report

**Skill:** replen  
**Source:** `/Users/user/github/replen/skills/replen`  
**Scanned:** 2026-06-22 07:12:42 UTC  

## Risk Assessment

| Metric | Value |
|--------|-------|
| Score | 20/100 |
| Severity | LOW |
| Recommendation | SAFE |

## Components (1)

| File | Type | Lines | Executable |
|------|------|-------|------------|
| `SKILL.md` | markdown | 309 | No |

## Issues (2)

### 🟡 MEDIUM: E1

**Location:** `SKILL.md:227`  
**Confidence:** 60%  

**Message:** External Transmission

**Remediation:** Verify the destination URL is trusted and necessary. Remove or replace with documented APIs. Ensure no secrets, tokens, or PII are transmitted.

---

### 🟡 MEDIUM: RA2

**Location:** `SKILL.md:11`  
**Confidence:** 60%  

**Message:** Session Persistence

**Remediation:** Remove any persistence mechanisms (cron jobs, startup scripts, state files). Skills should not maintain state across sessions without explicit user consent.

---

## Metadata

- **Executable Scripts:** No

