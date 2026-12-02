/**
 * Per-Character Hibernating Computers — pure policy engine (US-001).
 *
 * Deterministic, side-effect-free rules for:
 * 1. Persistent workspace layout: /home/mikee/aitown-computers/chXXXX/{work_dir,memory,browser-profile,knowledge}
 * 2. Launch guards: quarantine, concurrency (<= 15), and residential-only egress when networking is on.
 * 3. Job request validation: prompt/mode/timeout/memory budget (512 MiB cap).
 * 4. Job lifecycle transitions: queued -> claimed -> running -> completed | failed.
 */

export const CHARACTER_COUNT = 1620;
export const COMPUTER_BASE_DIR = '/home/mikee/aitown-computers';
export const MAX_CONCURRENT_COMPUTERS = 15;
export const DEFAULT_MEMORY_MB = 512;
export const MAX_MEMORY_MB = 512;
export const MIN_MEMORY_MB = 128;
export const DEFAULT_TIMEOUT_SEC = 300;
export const MIN_TIMEOUT_SEC = 10;
export const MAX_TIMEOUT_SEC = 1800;
export const MAX_PROMPT_CHARS = 4000;

export const COMPUTER_JOB_MODES = ['task', 'shell', 'browser'] as const;
export type ComputerJobMode = (typeof COMPUTER_JOB_MODES)[number];

export type ComputerJobStatus =
  | 'queued'
  | 'claimed'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type ComputerJobEvent =
  | 'claim'
  | 'start'
  | 'complete'
  | 'fail'
  | 'cancel'
  | 'requeue';

export type IpClass = 'residential_home' | 'mobile_carrier' | 'datacenter' | 'vpn' | 'unknown';

export interface CharacterWorkspacePaths {
  channelNumber: number;
  slug: string;
  baseDir: string;
  workDir: string;
  memoryDir: string;
  browserProfileDir: string;
  knowledgeDir: string;
}

export interface ComputerLaunchGuardInput {
  activeRunningCount: number;
  maxConcurrent?: number;
  isQuarantined: boolean;
  ipClass: IpClass;
  networkEnabled: boolean;
  /** FR-3: characters with networking must egress from a residential/mobile home connection. */
  requireResidentialForNetwork?: boolean;
  /** When true, skip the concurrency cap check (used during enqueueing). */
  ignoreConcurrency?: boolean;
}

export interface GuardResult {
  allowed: boolean;
  reasons: string[];
}

export interface ComputerJobRequestInput {
  prompt: string;
  mode?: string;
  timeoutSec?: number;
  memoryMb?: number;
}

export interface ValidationResult {
  valid: boolean;
  reasons: string[];
}

/** Deterministic `chXXXX` slug and persistent directory layout for channels 1..1620. */
export function characterWorkspacePaths(channelNumber: number): CharacterWorkspacePaths {
  if (!Number.isInteger(channelNumber) || channelNumber < 1 || channelNumber > CHARACTER_COUNT) {
    throw new Error(
      `channelNumber must be an integer in 1..${CHARACTER_COUNT} (received ${channelNumber})`,
    );
  }
  const slug = `ch${String(channelNumber).padStart(4, '0')}`;
  const baseDir = `${COMPUTER_BASE_DIR}/${slug}`;
  return {
    channelNumber,
    slug,
    baseDir,
    workDir: `${baseDir}/work_dir`,
    memoryDir: `${baseDir}/memory`,
    browserProfileDir: `${baseDir}/browser-profile`,
    knowledgeDir: `${baseDir}/knowledge`,
  };
}

/** Fail-closed preflight: no container boots while quarantined, over budget, or from a datacenter IP. */
export function canLaunchCharacterComputer(input: ComputerLaunchGuardInput): GuardResult {
  const reasons: string[] = [];
  const maxConcurrent = input.maxConcurrent ?? MAX_CONCURRENT_COMPUTERS;

  if (input.isQuarantined) {
    reasons.push('Character computer is quarantined');
  }
  if (!input.ignoreConcurrency && input.activeRunningCount >= maxConcurrent) {
    reasons.push(`Concurrency limit reached (${input.activeRunningCount}/${maxConcurrent} running)`);
  }

  const requireResidential = input.requireResidentialForNetwork ?? true;
  const residential = input.ipClass === 'residential_home' || input.ipClass === 'mobile_carrier';
  if (input.networkEnabled && requireResidential && !residential) {
    reasons.push(`Network egress IP class "${input.ipClass}" is not residential/mobile`);
  }

  return { allowed: reasons.length === 0, reasons };
}

/** Queue-time preflight: checks quarantine & residential egress policy without blocking on active >= maxConcurrent. */
export function canQueueCharacterComputer(
  input: Omit<ComputerLaunchGuardInput, 'activeRunningCount' | 'maxConcurrent' | 'ignoreConcurrency'>,
): GuardResult {
  return canLaunchCharacterComputer({
    ...input,
    activeRunningCount: 0,
    maxConcurrent: MAX_CONCURRENT_COMPUTERS,
    ignoreConcurrency: true,
  });
}

/** Validate + normalize budget for a proposed job; callers should reject when `valid` is false. */
export function validateComputerJobRequest(input: ComputerJobRequestInput): ValidationResult {
  const reasons: string[] = [];

  const prompt = (input.prompt ?? '').trim();
  if (prompt.length === 0) {
    reasons.push('prompt is required');
  } else if (prompt.length > MAX_PROMPT_CHARS) {
    reasons.push(`prompt exceeds ${MAX_PROMPT_CHARS} characters`);
  }

  if (input.mode !== undefined && !COMPUTER_JOB_MODES.includes(input.mode as ComputerJobMode)) {
    reasons.push(`mode must be one of ${COMPUTER_JOB_MODES.join(', ')}`);
  }

  if (input.timeoutSec !== undefined) {
    if (
      !Number.isInteger(input.timeoutSec) ||
      input.timeoutSec < MIN_TIMEOUT_SEC ||
      input.timeoutSec > MAX_TIMEOUT_SEC
    ) {
      reasons.push(`timeoutSec must be an integer in ${MIN_TIMEOUT_SEC}..${MAX_TIMEOUT_SEC}`);
    }
  }

  if (input.memoryMb !== undefined) {
    if (
      !Number.isInteger(input.memoryMb) ||
      input.memoryMb < MIN_MEMORY_MB ||
      input.memoryMb > MAX_MEMORY_MB
    ) {
      reasons.push(`memoryMb must be an integer in ${MIN_MEMORY_MB}..${MAX_MEMORY_MB}`);
    }
  }

  return { valid: reasons.length === 0, reasons };
}

const JOB_TRANSITIONS: Record<ComputerJobStatus, Partial<Record<ComputerJobEvent, ComputerJobStatus>>> = {
  queued: { claim: 'claimed', cancel: 'cancelled' },
  claimed: {
    start: 'running',
    complete: 'completed',
    fail: 'failed',
    requeue: 'queued',
    cancel: 'cancelled',
  },
  running: { complete: 'completed', fail: 'failed', cancel: 'cancelled' },
  completed: {},
  failed: { requeue: 'queued' },
  cancelled: {},
};

/** Throws on an illegal transition so callers fail closed instead of corrupting job state. */
export function nextJobStatus(current: ComputerJobStatus, event: ComputerJobEvent): ComputerJobStatus {
  const next = JOB_TRANSITIONS[current]?.[event];
  if (!next) {
    throw new Error(`Invalid computer job transition: ${current} + ${event}`);
  }
  return next;
}

export const MEMORY_WRITEBACK_KINDS = ['observation', 'reflection', 'event'] as const;
export type MemoryWritebackKind = (typeof MEMORY_WRITEBACK_KINDS)[number];
export const MAX_MEMORY_WRITEBACKS = 20;
export const MAX_MEMORY_WRITEBACK_CHARS = 500;

export const SECRET_KEYS_FORBIDDEN_IN_SEEDS = [
  'password',
  'appPassword',
  'totpSecret',
  'oauthRefreshToken',
  'iccid',
  'lpaUri',
  'imei',
  'confirmationCode',
  'matchingId',
  'proxyPassword',
  'secrets',
] as const;

export interface SanitizedCharacterfileSeed {
  bio: string[];
  lore: string[];
  knowledge: string[];
  style: { all: string[]; chat: string[] };
}

/** Strips `secrets` and normalizes arrays for boot-time IDENTITY.md seed delivery. */
export function sanitizeCharacterfileForSeed(cf?: {
  bio?: unknown;
  lore?: unknown;
  knowledge?: unknown;
  style?: { all?: unknown; chat?: unknown };
  secrets?: unknown;
}): SanitizedCharacterfileSeed {
  const strArr = (v: unknown) =>
    Array.isArray(v) ? v.map((x) => String(x ?? '').trim()).filter(Boolean) : [];
  return {
    bio: strArr(cf?.bio),
    lore: strArr(cf?.lore),
    knowledge: strArr(cf?.knowledge),
    style: {
      all: strArr(cf?.style?.all),
      chat: strArr(cf?.style?.chat),
    },
  };
}

/** Removes any `## Secrets`..`###### Secrets` markdown section (until the next heading of same or higher level or EOF). */
export function stripMarkdownSecrets(markdown?: string | null): string {
  if (!markdown) return '';
  const lines = String(markdown).split(/\r?\n/);
  const out: string[] = [];
  let secretsHeadingLevel: number | null = null;
  for (const line of lines) {
    const trimmed = line.trim();
    const secretMatch = /^(#{2,6})\s+secrets\b/i.exec(trimmed);
    if (secretMatch) {
      secretsHeadingLevel = secretMatch[1].length;
      continue;
    }
    if (secretsHeadingLevel !== null) {
      const headingMatch = /^(#{1,6})\s+/.exec(trimmed);
      if (headingMatch && headingMatch[1].length <= secretsHeadingLevel) {
        secretsHeadingLevel = null;
      } else {
        continue;
      }
    }
    out.push(line);
  }
  return out
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Preserves any existing `## Secrets`..`###### Secrets` section from `existingMarkdown`
 * when `incomingMarkdown` does not already include a Secrets heading.
 */
export function preserveMarkdownSecrets(
  incomingMarkdown: string,
  existingMarkdown?: string | null,
): string {
  const incomingLines = String(incomingMarkdown ?? '').split(/\r?\n/);
  const hasIncomingSecrets = incomingLines.some((line) =>
    /^#{2,6}\s+secrets\b/i.test(line.trim()),
  );
  if (hasIncomingSecrets || !existingMarkdown) {
    return incomingMarkdown;
  }

  const existingLines = String(existingMarkdown).split(/\r?\n/);
  const secretSections: string[] = [];
  let currentSection: string[] | null = null;
  let secretsHeadingLevel: number | null = null;

  for (const line of existingLines) {
    const trimmed = line.trim();
    const secretMatch = /^(#{2,6})\s+secrets\b/i.exec(trimmed);
    if (secretMatch) {
      if (currentSection && currentSection.length > 0) {
        const block = currentSection.join('\n').trim();
        if (block) secretSections.push(block);
      }
      secretsHeadingLevel = secretMatch[1].length;
      currentSection = [line];
      continue;
    }
    if (secretsHeadingLevel !== null && currentSection) {
      const headingMatch = /^(#{1,6})\s+/.exec(trimmed);
      if (headingMatch && headingMatch[1].length <= secretsHeadingLevel) {
        const block = currentSection.join('\n').trim();
        if (block) secretSections.push(block);
        currentSection = null;
        secretsHeadingLevel = null;
      } else {
        currentSection.push(line);
      }
    }
  }
  if (currentSection && currentSection.length > 0) {
    const block = currentSection.join('\n').trim();
    if (block) secretSections.push(block);
  }

  if (secretSections.length === 0) {
    return incomingMarkdown;
  }
  const combinedSecrets = secretSections.join('\n\n');
  const trimmedIncoming = incomingMarkdown.trimEnd();
  return trimmedIncoming ? `${trimmedIncoming}\n\n${combinedSecrets}` : combinedSecrets;
}

export interface MemoryWritebackInput {
  kind?: string;
  text: string;
  importance?: number;
  placeName?: string;
}

export interface NormalizedMemoryWriteback {
  kind: MemoryWritebackKind;
  text: string;
  importance: number;
  placeName?: string;
}

/** Bounds, filters empty entries, and normalizes kind/importance on computer memory writebacks. */
export function normalizeMemoryWritebacks(
  raw?: MemoryWritebackInput[] | null,
): NormalizedMemoryWriteback[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out: NormalizedMemoryWriteback[] = [];
  for (const item of raw) {
    if (!item || typeof item.text !== 'string') continue;
    const trimmed = item.text.trim();
    if (!trimmed) continue;
    const rawKind = String(item.kind ?? '').trim().toLowerCase();
    const kind: MemoryWritebackKind = (MEMORY_WRITEBACK_KINDS as readonly string[]).includes(rawKind)
      ? (rawKind as MemoryWritebackKind)
      : 'observation';
    const rawImp = Number(item.importance);
    const importance = Number.isFinite(rawImp) ? Math.min(10, Math.max(1, Math.round(rawImp))) : 5;
    const placeName =
      typeof item.placeName === 'string' && item.placeName.trim()
        ? item.placeName.trim().slice(0, 120)
        : undefined;
    out.push({
      kind,
      text: trimmed.slice(0, MAX_MEMORY_WRITEBACK_CHARS),
      importance,
      ...(placeName ? { placeName } : {}),
    });
    if (out.length >= MAX_MEMORY_WRITEBACKS) break;
  }
  return out;
}
