export const KNOWLEDGE_DIRECTORY = '.workbench';
export const ARCHITECTURE_FILE_PATH = `${KNOWLEDGE_DIRECTORY}/architecture.json`;
export const MODULES_DIRECTORY = `${KNOWLEDGE_DIRECTORY}/modules`;

export function withinKnowledgeDirectory(path: string): boolean {
  return path === KNOWLEDGE_DIRECTORY || path.startsWith(`${KNOWLEDGE_DIRECTORY}/`);
}
