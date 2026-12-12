/**
 * 向后兼容重导出层：Eval-to-Skill 候选派生与安全落盘器现已统一收归 `@dsh-workbench/quality-gate`。
 */
export {
  candidateSlugOf,
  deriveWorkspaceSkillCandidates,
  renderSkillOverrideMarkdown,
  sanitizeSkillSlug,
  writeWorkspaceSkillOverrideSafe,
  type EpicSkillCandidateEntry,
} from '@dsh-workbench/quality-gate';
