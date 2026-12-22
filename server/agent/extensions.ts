import { closeSync, existsSync, fstatSync, openSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { AgentExtension } from '../../shared/types.ts';
import { config } from '../config.ts';

const home = homedir();
const host = config.host === '0.0.0.0' ? '127.0.0.1' : config.host;
export const MCP_URL = `http://${host}:${config.port}/mcp`;

const connectJson = JSON.stringify({ mcpServers: { kynflow: { type: 'http', url: MCP_URL } } }, null, 2);

interface Client {
  id: string;
  bin: string;
  install: string;
  connect: string;
  connectKind: 'command' | 'json';
  /** Where the client keeps its MCP servers, most specific first. */
  configs: string[];
  configPath: string;
  /** Desktop apps have no CLI on PATH; these paths tell they are installed. */
  apps?: string[];
}

const CLIENTS: Client[] = [
  {
    id: 'agy',
    bin: 'agy',
    install: '',
    connect: `agy mcp add --type http kynflow ${MCP_URL}`,
    connectKind: 'command',
    configs: [join(home, '.gemini', 'config', 'mcp_config.json')],
    configPath: '~/.gemini/config/mcp_config.json',
  },
  {
    id: 'claude',
    bin: 'claude',
    install: 'npm install -g @anthropic-ai/claude-code',
    connect: `claude mcp add --transport http kynflow ${MCP_URL}`,
    connectKind: 'command',
    configs: [join(home, '.claude.json'), join(config.appRoot, '.mcp.json')],
    configPath: '~/.claude.json',
  },
  {
    id: 'codex',
    bin: 'codex',
    install: 'npm install -g @openai/codex',
    connect: `codex mcp add kynflow --url ${MCP_URL}`,
    connectKind: 'command',
    configs: [join(home, '.codex', 'config.toml')],
    configPath: '~/.codex/config.toml',
  },
  {
    id: 'gemini',
    bin: 'gemini',
    install: 'npm install -g @google/gemini-cli',
    connect: `gemini mcp add --transport http kynflow ${MCP_URL}`,
    connectKind: 'command',
    configs: [join(home, '.gemini', 'settings.json')],
    configPath: '~/.gemini/settings.json',
  },
  {
    id: 'cursor',
    bin: 'cursor',
    install: '',
    connect: connectJson,
    connectKind: 'json',
    configs: [join(home, '.cursor', 'mcp.json')],
    configPath: '~/.cursor/mcp.json',
    apps: ['/Applications/Cursor.app', join(home, 'Applications', 'Cursor.app'), join(home, '.cursor')],
  },
];

/** Homebrew and local bins are often missing from a GUI-launched server's PATH. */
const EXTRA_BINS = [join(home, '.local', 'bin'), join(home, '.npm-global', 'bin'), join(home, '.bun', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'];

export function findCliBinary(bin: string): string | null {
  const dirs = [...(process.env.PATH ?? '').split(delimiter).filter(Boolean), ...EXTRA_BINS];
  const suffixes = process.platform === 'win32' ? ['.cmd', '.exe', '.bat', ''] : [''];
  for (const dir of dirs) {
    for (const suffix of suffixes) {
      const full = join(dir, bin + suffix);
      if (existsSync(full)) return full;
    }
  }
  return null;
}

function onPath(bin: string): boolean {
  return Boolean(findCliBinary(bin));
}

/** Reads the client's config, checking actual MCP server entries rather than project paths. */
export function hasKynflowMcp(file: string): boolean {
  try {
    const fd = openSync(file, 'r');
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > 16 * 1024 * 1024) return false;
      const text = readFileSync(fd, 'utf8');
      if (file.endsWith('.toml')) {
        return /^\s*\[mcp_servers\.["']?kynflow["']?(?:\]|\.)/im.test(text);
      }
      if (file.endsWith('.json')) {
        const parsed = JSON.parse(text) as {
          mcpServers?: Record<string, unknown>;
          projects?: Record<string, { mcpServers?: Record<string, unknown> }>;
        };
        if (parsed?.mcpServers && 'kynflow' in parsed.mcpServers) return true;
        const proj = parsed?.projects?.[config.appRoot];
        return Boolean(proj?.mcpServers && 'kynflow' in proj.mcpServers);
      }
      return /kynflow/i.test(text);
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

/** Which outside assistants this machine has, and which already point at this server. */
export function detectExtensions(): AgentExtension[] {
  return CLIENTS.map(({ id, bin, install, connect, connectKind, configs, configPath, apps }) => ({
    id,
    bin,
    installed: onPath(bin) || (apps ?? []).some((path) => existsSync(path)),
    mcpConfigured: configs.some(hasKynflowMcp),
    configPath,
    install,
    connect,
    connectKind,
  }));
}
