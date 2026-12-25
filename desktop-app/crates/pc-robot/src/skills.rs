//! Self-Writing Voice Skills (`logs/skills.json`) & Routine Compiler (inspired by Hermes Agent).
//!
//! Converts recorded L0-L3 sequences from `logs/actions.jsonl` into named reusable
//! voice skills exposed as callable tools to Groq.

use crate::action_ladder::ActionRequest;
use crate::security::AuditEntry;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VoiceSkill {
    pub slug: String,
    pub name: String,
    pub description: String,
    #[serde(default)]
    pub trigger_phrases: Vec<String>,
    pub actions: Vec<ActionRequest>,
    pub created_at_utc: String,
    #[serde(default)]
    pub run_count: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SkillCandidate {
    pub suggested_name: String,
    pub signature: String,
    pub occurrences: usize,
    pub actions: Vec<ActionRequest>,
}

#[derive(Debug, Clone)]
pub struct SkillsStore {
    path: PathBuf,
}

impl SkillsStore {
    pub fn new(path: impl AsRef<Path>) -> Self {
        Self {
            path: path.as_ref().to_path_buf(),
        }
    }

    pub fn default_workspace_store() -> Self {
        Self::new(PathBuf::from("logs").join("skills.json"))
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn slugify(name: &str) -> String {
        let mut out = String::new();
        for ch in name.trim().to_ascii_lowercase().chars() {
            if ch.is_ascii_alphanumeric() {
                out.push(ch);
            } else if (ch == ' ' || ch == '-' || ch == '_') && !out.ends_with('_') && !out.is_empty() {
                out.push('_');
            }
        }
        out.trim_matches('_').chars().take(48).collect()
    }

    pub fn list(&self) -> Vec<VoiceSkill> {
        if !self.path.exists() {
            return Vec::new();
        }
        let Ok(raw) = fs::read_to_string(&self.path) else {
            return Vec::new();
        };
        serde_json::from_str::<Vec<VoiceSkill>>(&raw).unwrap_or_default()
    }

    pub fn save_skill(
        &self,
        name: &str,
        description: &str,
        trigger_phrases: Vec<String>,
        actions: Vec<ActionRequest>,
    ) -> Result<VoiceSkill, String> {
        let trimmed_name = name.trim();
        let slug = Self::slugify(trimmed_name);
        if slug.is_empty() {
            return Err("Skill name must contain letters or numbers.".to_string());
        }
        if actions.is_empty() {
            return Err("Skill must contain at least one L0-L3 action.".to_string());
        }
        if actions.iter().any(|a| matches!(a, ActionRequest::RawClick { .. })) {
            return Err("Skills only allow reliable L0-L3 semantic actions (no raw pixel clicks).".to_string());
        }

        let mut skills = self.list();
        let mut triggers: Vec<String> = trigger_phrases
            .into_iter()
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty())
            .collect();
        if triggers.is_empty() {
            triggers.push(trimmed_name.to_ascii_lowercase());
        }

        let skill = VoiceSkill {
            slug: slug.clone(),
            name: trimmed_name.to_string(),
            description: if description.trim().is_empty() {
                format!("Runs saved {} step PC workflow '{}'.", actions.len(), trimmed_name)
            } else {
                description.trim().to_string()
            },
            trigger_phrases: triggers,
            actions,
            created_at_utc: Utc::now().to_rfc3339(),
            run_count: 0,
        };

        if let Some(pos) = skills.iter().position(|s| s.slug == slug) {
            skills[pos] = skill.clone();
        } else {
            skills.push(skill.clone());
        }
        self.write_all(&skills)?;
        Ok(skill)
    }

    pub fn delete_skill(&self, slug_or_name: &str) -> Result<bool, String> {
        let target = Self::slugify(slug_or_name);
        let mut skills = self.list();
        let before = skills.len();
        skills.retain(|s| s.slug != target && !s.name.eq_ignore_ascii_case(slug_or_name.trim()));
        if skills.len() == before {
            return Ok(false);
        }
        self.write_all(&skills)?;
        Ok(true)
    }

    pub fn increment_run_count(&self, slug: &str) {
        let mut skills = self.list();
        if let Some(skill) = skills.iter_mut().find(|s| s.slug == slug) {
            skill.run_count = skill.run_count.saturating_add(1);
            let _ = self.write_all(&skills);
        }
    }

    /// Routine Compiler: detect repeated L0-L3 action sequences in `logs/actions.jsonl` (count >= min_repeats).
    pub fn compile_candidates(entries: &[AuditEntry], min_repeats: usize) -> Vec<SkillCandidate> {
        let safe_entries: Vec<&AuditEntry> = entries
            .iter()
            .filter(|e| e.success && matches!(e.level.as_str(), "L0" | "L1" | "L2" | "L3"))
            .collect();

        let mut counts: HashMap<String, (usize, Vec<ActionRequest>)> = HashMap::new();
        for win_len in [2usize, 3] {
            if safe_entries.len() < win_len {
                continue;
            }
            for win in safe_entries.windows(win_len) {
                let sig = win
                    .iter()
                    .map(|e| format!("{}:{}", e.level, e.target))
                    .collect::<Vec<_>>()
                    .join(" -> ");
                let entry = counts.entry(sig).or_insert_with(|| {
                    let actions = win.iter().filter_map(|e| audit_to_action(e)).collect();
                    (0, actions)
                });
                entry.0 += 1;
            }
        }

        let mut candidates: Vec<SkillCandidate> = counts
            .into_iter()
            .filter(|(_, (count, acts))| *count >= min_repeats && !acts.is_empty())
            .enumerate()
            .map(|(idx, (sig, (count, actions)))| SkillCandidate {
                suggested_name: format!("Routine {}", idx + 1),
                signature: sig,
                occurrences: count,
                actions,
            })
            .collect();
        candidates.sort_by(|a, b| b.occurrences.cmp(&a.occurrences));
        candidates.truncate(5);
        candidates
    }

    fn write_all(&self, skills: &[VoiceSkill]) -> Result<(), String> {
        if let Some(parent) = self.path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
        }
        let json = serde_json::to_string_pretty(skills).map_err(|e| e.to_string())?;
        let tmp = self.path.with_extension("json.tmp");
        fs::write(&tmp, json).map_err(|e| e.to_string())?;
        fs::rename(&tmp, &self.path).map_err(|e| e.to_string())
    }
}

fn audit_to_action(e: &AuditEntry) -> Option<ActionRequest> {
    match e.level.as_str() {
        "L0" => Some(ActionRequest::CliCommand {
            command: e.target.clone(),
            explicit_approval: false,
        }),
        "L1" => {
            let (win, elem) = e.target.split_once("::").unwrap_or(("*", &e.target));
            Some(ActionRequest::UiaClick {
                element_name: elem.to_string(),
                window_title: if win == "*" { None } else { Some(win.to_string()) },
            })
        }
        "L2" => Some(ActionRequest::Shortcut {
            keys: e.target.split('+').map(|s| s.to_string()).collect(),
        }),
        "L3" => {
            let stripped = e
                .target
                .strip_prefix("paste(")
                .and_then(|s| s.strip_suffix(')'))
                .unwrap_or(&e.target);
            Some(ActionRequest::UnicodePaste {
                text: stripped.to_string(),
            })
        }
        _ => None,
    }
}
