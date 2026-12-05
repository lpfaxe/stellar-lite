import path from 'node:path';
import { createPaths, characterPaths } from '../paths.js';
import { readConfig } from '../config.js';

export function activeMemoryPaths() {
  const paths = createPaths();
  let characterId = 'deepseek';
  try {
    characterId = readConfig(paths).characterId || 'deepseek';
  } catch {}
  const cp = characterPaths(paths, characterId);
  return {
    id: cp.id,
    dir: cp.memoryDir,
    dbFile: cp.memoryDbFile,
  };
}
