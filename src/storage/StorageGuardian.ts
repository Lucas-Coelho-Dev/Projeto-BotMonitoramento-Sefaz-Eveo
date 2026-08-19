import { createHash } from "crypto";
import { promises as fs } from "fs";
import os from "os";
import path from "path";

export type StorageLevel = "normal" | "warning" | "cleanup" | "critical";

export interface StorageGuardianConfig {
  monitorPath: string;
  allowedDirectories: string[];
  warningPercent: number;
  cleanupPercent: number;
  criticalPercent: number;
  targetPercent: number;
  intervalMs: number;
  batchBytes: number;
  maxBatchesPerRun: number;
  normalMinAgeMs: number;
  criticalMinAgeMs: number;
  notificationCooldownMs: number;
  stateFile: string;
  lockFile: string;
  dryRun: boolean;
}

export interface DiskUsage {
  totalBytes: number;
  availableBytes: number;
  usedBytes: number;
  usedPercent: number;
}

export interface CandidateFile {
  filePath: string;
  allowedRoot: string;
  size: number;
  mtimeMs: number;
}

export interface CandidateScan {
  files: CandidateFile[];
  skippedDirectories: string[];
  errors: string[];
}

export interface DeletedBatch {
  deletedFiles: number;
  deletedBytes: number;
  deletedPaths: string[];
  skippedFiles: number;
  errors: string[];
}

export interface CleanupResult {
  before: DiskUsage;
  after: DiskUsage;
  deletedFiles: number;
  deletedBytes: number;
  freedBytes: number;
  batches: number;
  reachedTarget: boolean;
  usedCriticalPolicy: boolean;
  dryRun: boolean;
  errors: string[];
}

export interface StorageCycleResult {
  levelBefore: StorageLevel;
  levelAfter: StorageLevel;
  before: DiskUsage;
  after: DiskUsage;
  cleanup: CleanupResult | null;
}

export interface GuardianState {
  lastLevel: StorageLevel;
  lastNotificationAt: string | null;
  lastUsedPercent: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const MB = 1024 * 1024;

function parseNumber(
  value: string | undefined,
  fallback: number,
  name: string
): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new Error(`${name} deve ser numérico.`);
  return parsed;
}

function parsePositiveInteger(
  value: string | undefined,
  fallback: number,
  name: string
): number {
  const parsed = parseNumber(value, fallback, name);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} deve ser um inteiro positivo.`);
  }
  return parsed;
}

function expandHome(input: string, homeDirectory: string): string {
  if (input === "~") return homeDirectory;
  if (input.startsWith(`~${path.sep}`) || input.startsWith("~/") || input.startsWith("~\\")) {
    return path.join(homeDirectory, input.slice(2));
  }
  return input;
}

export function loadStorageGuardianConfig(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
  homeDirectory = os.homedir()
): StorageGuardianConfig {
  const warningPercent = parseNumber(env.STORAGE_WARNING_PERCENT, 80, "STORAGE_WARNING_PERCENT");
  const cleanupPercent = parseNumber(env.STORAGE_CLEANUP_PERCENT, 90, "STORAGE_CLEANUP_PERCENT");
  const criticalPercent = parseNumber(env.STORAGE_CRITICAL_PERCENT, 95, "STORAGE_CRITICAL_PERCENT");
  const targetPercent = parseNumber(env.STORAGE_TARGET_PERCENT, 85, "STORAGE_TARGET_PERCENT");
  const intervalMinutes = parseNumber(env.STORAGE_CHECK_INTERVAL_MINUTES, 5, "STORAGE_CHECK_INTERVAL_MINUTES");
  const batchMb = parseNumber(env.STORAGE_CLEANUP_BATCH_MB, 100, "STORAGE_CLEANUP_BATCH_MB");
  const normalMinAgeDays = parseNumber(env.STORAGE_NORMAL_MIN_AGE_DAYS, 7, "STORAGE_NORMAL_MIN_AGE_DAYS");
  const criticalMinAgeHours = parseNumber(env.STORAGE_CRITICAL_MIN_AGE_HOURS, 24, "STORAGE_CRITICAL_MIN_AGE_HOURS");
  const cooldownMinutes = parseNumber(env.STORAGE_NOTIFICATION_COOLDOWN_MINUTES, 60, "STORAGE_NOTIFICATION_COOLDOWN_MINUTES");
  const maxBatchesPerRun = parsePositiveInteger(
    env.STORAGE_MAX_BATCHES_PER_RUN,
    50,
    "STORAGE_MAX_BATCHES_PER_RUN"
  );

  if (!(0 < warningPercent && warningPercent < targetPercent && targetPercent < cleanupPercent && cleanupPercent < criticalPercent && criticalPercent <= 100)) {
    throw new Error(
      "Os limites devem obedecer: aviso < meta < limpeza < crítico <= 100."
    );
  }
  if (intervalMinutes <= 0 || batchMb <= 0 || normalMinAgeDays <= 0 || criticalMinAgeHours <= 0 || cooldownMinutes <= 0) {
    throw new Error("Intervalos, tamanhos e idades da limpeza devem ser positivos.");
  }
  if (batchMb > 1024) {
    throw new Error("STORAGE_CLEANUP_BATCH_MB não pode ultrapassar 1024 MB.");
  }
  if (maxBatchesPerRun > 100) {
    throw new Error("STORAGE_MAX_BATCHES_PER_RUN não pode ultrapassar 100.");
  }
  if (normalMinAgeDays < 1 || criticalMinAgeHours < 1) {
    throw new Error("A retenção mínima é de 1 dia no modo normal e 1 hora no crítico.");
  }
  if (criticalMinAgeHours * 60 * 60 * 1000 > normalMinAgeDays * DAY_MS) {
    throw new Error("A idade crítica não pode ser maior que a idade da limpeza normal.");
  }

  const configuredDirectories = env.STORAGE_CLEANUP_DIRS
    ?.split(",")
    .map((item) => item.trim())
    .filter(Boolean);

  const allowedDirectories = (configuredDirectories?.length
    ? configuredDirectories
    : [path.join(cwd, "logs"), path.join(homeDirectory, ".pm2", "logs")]
  ).map((item) => path.resolve(cwd, expandHome(item, homeDirectory)));

  const forbiddenCleanupRoots = new Set([
    path.resolve(cwd),
    path.resolve(homeDirectory),
    ...allowedDirectories.map((directory) => path.parse(directory).root),
  ]);
  for (const directory of allowedDirectories) {
    if (forbiddenCleanupRoots.has(directory)) {
      throw new Error(
        `Diretório amplo demais para limpeza automática: ${directory}`
      );
    }
  }

  const monitorPath = path.resolve(
    cwd,
    expandHome(env.STORAGE_MONITOR_PATH?.trim() || path.parse(cwd).root, homeDirectory)
  );

  return {
    monitorPath,
    allowedDirectories: Array.from(new Set(allowedDirectories)),
    warningPercent,
    cleanupPercent,
    criticalPercent,
    targetPercent,
    intervalMs: intervalMinutes * 60 * 1000,
    batchBytes: Math.round(batchMb * MB),
    maxBatchesPerRun,
    normalMinAgeMs: normalMinAgeDays * DAY_MS,
    criticalMinAgeMs: criticalMinAgeHours * 60 * 60 * 1000,
    notificationCooldownMs: cooldownMinutes * 60 * 1000,
    stateFile: path.resolve(cwd, ".runtime", "storage-guardian-state.json"),
    lockFile: path.join(
      os.tmpdir(),
      `bot-pdv-sefaz-storage-guardian-${createHash("sha256").update(cwd).digest("hex").slice(0, 12)}.lock`
    ),
    dryRun: env.STORAGE_DRY_RUN?.toLowerCase() === "true",
  };
}

export async function getDiskUsage(monitorPath: string): Promise<DiskUsage> {
  const stats = await fs.statfs(monitorPath);
  const totalBytes = stats.blocks * stats.bsize;
  const availableBytes = stats.bavail * stats.bsize;

  if (!Number.isFinite(totalBytes) || totalBytes <= 0) {
    throw new Error(`Não foi possível medir o volume de ${monitorPath}.`);
  }

  const usedBytes = Math.max(0, totalBytes - availableBytes);
  const usedPercent = Math.min(100, Math.max(0, (usedBytes / totalBytes) * 100));
  return { totalBytes, availableBytes, usedBytes, usedPercent };
}

export function storageLevel(usedPercent: number, config: StorageGuardianConfig): StorageLevel {
  if (usedPercent >= config.criticalPercent) return "critical";
  if (usedPercent >= config.cleanupPercent) return "cleanup";
  if (usedPercent >= config.warningPercent) return "warning";
  return "normal";
}

export function isEligibleLogFile(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return (
    lower.endsWith(".log") ||
    lower.endsWith(".log.gz") ||
    /\.log\.\d+(?:\.gz)?$/.test(lower)
  );
}

function isInsideAllowedRoot(allowedRoot: string, candidate: string): boolean {
  const relative = path.relative(allowedRoot, candidate);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

async function walkAllowedDirectory(
  allowedRoot: string,
  currentDirectory: string,
  cutoffMs: number,
  files: CandidateFile[],
  newestByDirectory: Map<string, CandidateFile>,
  errors: string[]
): Promise<void> {
  let entries;
  try {
    entries = await fs.readdir(currentDirectory, { withFileTypes: true });
  } catch (error) {
    errors.push(`Falha ao ler ${currentDirectory}: ${String(error)}`);
    return;
  }

  for (const entry of entries) {
    const entryPath = path.join(currentDirectory, entry.name);
    if (entry.isSymbolicLink()) continue;

    if (entry.isDirectory()) {
      await walkAllowedDirectory(
        allowedRoot,
        entryPath,
        cutoffMs,
        files,
        newestByDirectory,
        errors
      );
      continue;
    }

    if (!entry.isFile() || !isEligibleLogFile(entry.name)) continue;

    try {
      const stat = await fs.lstat(entryPath);
      if (!stat.isFile() || stat.isSymbolicLink()) continue;

      const realFile = await fs.realpath(entryPath);
      if (!isInsideAllowedRoot(allowedRoot, realFile)) continue;

      const candidate = {
        filePath: realFile,
        allowedRoot,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
      };
      const directory = path.dirname(realFile);
      const currentNewest = newestByDirectory.get(directory);
      if (!currentNewest || candidate.mtimeMs > currentNewest.mtimeMs) {
        newestByDirectory.set(directory, candidate);
      }

      if (stat.mtimeMs <= cutoffMs) files.push(candidate);
    } catch (error) {
      errors.push(`Falha ao inspecionar ${entryPath}: ${String(error)}`);
    }
  }
}

export async function collectEligibleFiles(
  config: StorageGuardianConfig,
  minAgeMs: number,
  nowMs = Date.now()
): Promise<CandidateScan> {
  const files: CandidateFile[] = [];
  const skippedDirectories: string[] = [];
  const errors: string[] = [];
  const newestByDirectory = new Map<string, CandidateFile>();
  const cutoffMs = nowMs - minAgeMs;
  const monitorStat = await fs.stat(config.monitorPath);

  for (const configuredDirectory of config.allowedDirectories) {
    try {
      const rootStat = await fs.lstat(configuredDirectory);
      if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
        skippedDirectories.push(configuredDirectory);
        continue;
      }
      if (rootStat.dev !== monitorStat.dev) {
        skippedDirectories.push(configuredDirectory);
        errors.push(
          `Diretório ignorado por estar em outro volume: ${configuredDirectory}`
        );
        continue;
      }

      const allowedRoot = await fs.realpath(configuredDirectory);
      await walkAllowedDirectory(
        allowedRoot,
        allowedRoot,
        cutoffMs,
        files,
        newestByDirectory,
        errors
      );
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") skippedDirectories.push(configuredDirectory);
      else errors.push(`Falha ao validar ${configuredDirectory}: ${String(error)}`);
    }
  }

  const uniqueFiles = Array.from(
    new Map(files.map((file) => [file.filePath, file])).values()
  );

  // Preserva sempre o log elegível mais novo de cada pasta. Normalmente ele é o
  // arquivo ainda aberto pelo bot ou pelo PM2, mesmo quando ficou horas sem escrita.
  const protectedPaths = new Set(
    Array.from(newestByDirectory.values()).map((file) => file.filePath)
  );
  const removableFiles = uniqueFiles.filter((file) => !protectedPaths.has(file.filePath));
  removableFiles.sort((a, b) => a.mtimeMs - b.mtimeMs || a.filePath.localeCompare(b.filePath));
  return { files: removableFiles, skippedDirectories, errors };
}

export function selectOldestBatch(
  candidates: CandidateFile[],
  maxBatchBytes: number
): CandidateFile[] {
  const sorted = candidates
    .slice()
    .sort((a, b) => a.mtimeMs - b.mtimeMs || a.filePath.localeCompare(b.filePath));
  const selected: CandidateFile[] = [];
  let selectedBytes = 0;

  for (const candidate of sorted) {
    if (selected.length > 0 && selectedBytes + candidate.size > maxBatchBytes) break;
    selected.push(candidate);
    selectedBytes += candidate.size;
    if (selectedBytes >= maxBatchBytes) break;
  }

  return selected;
}

export async function deleteCandidateBatch(
  candidates: CandidateFile[],
  dryRun = false
): Promise<DeletedBatch> {
  const result: DeletedBatch = {
    deletedFiles: 0,
    deletedBytes: 0,
    deletedPaths: [],
    skippedFiles: 0,
    errors: [],
  };

  for (const candidate of candidates) {
    try {
      const currentStat = await fs.lstat(candidate.filePath);
      if (
        !currentStat.isFile() ||
        currentStat.isSymbolicLink() ||
        Math.abs(currentStat.mtimeMs - candidate.mtimeMs) > 1
      ) {
        result.skippedFiles++;
        continue;
      }

      const realFile = await fs.realpath(candidate.filePath);
      if (!isInsideAllowedRoot(candidate.allowedRoot, realFile)) {
        result.skippedFiles++;
        continue;
      }

      if (!dryRun) await fs.unlink(realFile);
      result.deletedFiles++;
      result.deletedBytes += currentStat.size;
      result.deletedPaths.push(realFile);
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") result.skippedFiles++;
      else result.errors.push(`Falha ao remover ${candidate.filePath}: ${String(error)}`);
    }
  }

  return result;
}

export async function cleanStorage(
  config: StorageGuardianConfig,
  initialUsage: DiskUsage
): Promise<CleanupResult> {
  let usage = initialUsage;
  let deletedFiles = 0;
  let deletedBytes = 0;
  let batches = 0;
  let usedCriticalPolicy = false;
  const errors: string[] = [];
  const attempted = new Set<string>();

  while (
    usage.usedPercent > config.targetPercent &&
    batches < config.maxBatchesPerRun
  ) {
    const criticalPolicy = usage.usedPercent >= config.criticalPercent;
    usedCriticalPolicy ||= criticalPolicy;
    const minAgeMs = criticalPolicy ? config.criticalMinAgeMs : config.normalMinAgeMs;
    const scan = await collectEligibleFiles(config, minAgeMs);
    errors.push(...scan.errors);

    const remaining = scan.files.filter((file) => !attempted.has(file.filePath));
    const batch = selectOldestBatch(remaining, config.batchBytes);
    if (batch.length === 0) break;
    batch.forEach((file) => attempted.add(file.filePath));

    const deleted = await deleteCandidateBatch(batch, config.dryRun);
    errors.push(...deleted.errors);
    deletedFiles += deleted.deletedFiles;
    deletedBytes += deleted.deletedBytes;
    batches++;

    if (config.dryRun || deleted.deletedFiles === 0) break;
    usage = await getDiskUsage(config.monitorPath);
  }

  const after = config.dryRun ? initialUsage : usage;
  return {
    before: initialUsage,
    after,
    deletedFiles,
    deletedBytes,
    freedBytes: Math.max(0, after.availableBytes - initialUsage.availableBytes),
    batches,
    reachedTarget: after.usedPercent <= config.targetPercent,
    usedCriticalPolicy,
    dryRun: config.dryRun,
    errors,
  };
}

export async function runStorageCycle(
  config: StorageGuardianConfig
): Promise<StorageCycleResult> {
  const before = await getDiskUsage(config.monitorPath);
  const levelBefore = storageLevel(before.usedPercent, config);

  if (before.usedPercent < config.cleanupPercent) {
    return {
      levelBefore,
      levelAfter: levelBefore,
      before,
      after: before,
      cleanup: null,
    };
  }

  const cleanup = await cleanStorage(config, before);
  return {
    levelBefore,
    levelAfter: storageLevel(cleanup.after.usedPercent, config),
    before,
    after: cleanup.after,
    cleanup,
  };
}

export async function readGuardianState(stateFile: string): Promise<GuardianState> {
  try {
    const raw = await fs.readFile(stateFile, "utf8");
    const parsed = JSON.parse(raw) as Partial<GuardianState>;
    const validLevels: StorageLevel[] = ["normal", "warning", "cleanup", "critical"];
    return {
      lastLevel: validLevels.includes(parsed.lastLevel as StorageLevel)
        ? (parsed.lastLevel as StorageLevel)
        : "normal",
      lastNotificationAt:
        typeof parsed.lastNotificationAt === "string" &&
        Number.isFinite(Date.parse(parsed.lastNotificationAt))
          ? parsed.lastNotificationAt
          : null,
      lastUsedPercent: typeof parsed.lastUsedPercent === "number"
        ? parsed.lastUsedPercent
        : 0,
    };
  } catch {
    return { lastLevel: "normal", lastNotificationAt: null, lastUsedPercent: 0 };
  }
}

export async function writeGuardianState(
  stateFile: string,
  state: GuardianState
): Promise<void> {
  const directory = path.dirname(stateFile);
  const temporary = `${stateFile}.${process.pid}.tmp`;
  await fs.mkdir(directory, { recursive: true });
  try {
    await fs.writeFile(temporary, JSON.stringify(state, null, 2), "utf8");
    await fs.rename(temporary, stateFile);
  } finally {
    await fs.unlink(temporary).catch(() => undefined);
  }
}

export async function acquireGuardianLock(
  lockFile: string,
  staleAfterMs: number
): Promise<null | (() => Promise<void>)> {
  async function tryAcquire(): Promise<null | (() => Promise<void>)> {
    try {
      const handle = await fs.open(lockFile, "wx");
      return async () => {
        await handle.close().catch(() => undefined);
        await fs.unlink(lockFile).catch(() => undefined);
      };
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      return null;
    }
  }

  let release = await tryAcquire();
  if (release) return release;

  try {
    const stat = await fs.stat(lockFile);
    if (Date.now() - stat.mtimeMs <= staleAfterMs) return null;
    await fs.unlink(lockFile);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
  }

  release = await tryAcquire();
  return release;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = units[0];
  for (let index = 1; index < units.length && value >= 1024; index++) {
    value /= 1024;
    unit = units[index];
  }
  return `${value.toFixed(value >= 10 ? 1 : 2)} ${unit}`;
}
