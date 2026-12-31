// New sessions without a persisted workspace start in the configured workspace root (default: process.cwd()).
import { getWorkspaceRoot } from './config.mjs'

export const DEFAULT_WORKSPACE_CWD = getWorkspaceRoot()
