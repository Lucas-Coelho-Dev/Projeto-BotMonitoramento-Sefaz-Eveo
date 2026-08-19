import axios from "axios";
import dotenv from "dotenv";
import {
  GuardianState,
  StorageCycleResult,
  StorageLevel,
  acquireGuardianLock,
  formatBytes,
  loadStorageGuardianConfig,
  readGuardianState,
  runStorageCycle,
  writeGuardianState,
} from "./storage/StorageGuardian";

dotenv.config();

const guardianConfig = loadStorageGuardianConfig();
const runOnce = process.argv.includes("--once");
let stopping = false;
let running = false;

function log(message: string): void {
  console.log(`${new Date().toISOString()} [StorageGuardian] ${message}`);
}

function shouldNotify(
  result: StorageCycleResult,
  state: GuardianState,
  nowMs: number
): boolean {
  if (result.levelAfter === "normal" && state.lastLevel !== "normal") return true;
  if (result.cleanup) {
    if (result.levelBefore !== state.lastLevel) return true;
    const last = state.lastNotificationAt ? Date.parse(state.lastNotificationAt) : 0;
    return nowMs - last >= guardianConfig.notificationCooldownMs;
  }
  return result.levelAfter === "warning" && state.lastLevel === "normal";
}

function levelLabel(level: StorageLevel): string {
  const labels: Record<StorageLevel, string> = {
    normal: "Normal",
    warning: "Atenção",
    cleanup: "Limpeza automática",
    critical: "Crítico",
  };
  return labels[level];
}

function buildDiscordMessage(result: StorageCycleResult): {
  content: string;
  roles: string[];
} {
  const percentBefore = result.before.usedPercent.toFixed(1);
  const percentAfter = result.after.usedPercent.toFixed(1);
  const supportRole = process.env.ROLE_SUPORTE?.trim();
  const critical = result.levelBefore === "critical";
  const roles = critical && supportRole ? [supportRole] : [];
  const mention = roles.length ? `<@&${roles[0]}>\n` : "";

  if (result.levelAfter === "normal" && !result.cleanup) {
    return {
      content: `${mention}✅ **Armazenamento normalizado**\nUso atual: **${percentAfter}%**.`,
      roles,
    };
  }

  if (!result.cleanup) {
    return {
      content:
        `⚠️ **Armazenamento em atenção**\n` +
        `Uso atual: **${percentAfter}%**. A limpeza automática começa em ` +
        `**${guardianConfig.cleanupPercent}%**.`,
      roles: [],
    };
  }

  const cleanup = result.cleanup;
  const status = cleanup.reachedTarget
    ? "A margem segura foi alcançada."
    : "A margem segura não foi alcançada; somente arquivos autorizados foram considerados.";
  const mode = cleanup.dryRun ? " (simulação, nenhum arquivo removido)" : "";

  return {
    content:
      `${mention}${critical ? "🚨" : "🧹"} **${levelLabel(result.levelBefore)} de armazenamento${mode}**\n` +
      `Uso antes: **${percentBefore}%**\n` +
      `Uso depois: **${percentAfter}%**\n` +
      `Logs removidos: **${cleanup.deletedFiles}**\n` +
      `Tamanho processado: **${formatBytes(cleanup.deletedBytes)}**\n` +
      `Espaço efetivamente recuperado: **${formatBytes(cleanup.freedBytes)}**\n` +
      `${status}\n` +
      `Banco, código, credenciais e certificado não participam da limpeza.`,
    roles,
  };
}

async function notifyDiscord(result: StorageCycleResult): Promise<void> {
  const token = process.env.DISCORD_TOKEN?.trim();
  const channelId = process.env.CHANNEL_ID?.trim();
  if (!token || !channelId) {
    log("Discord não configurado; evento registrado somente no console.");
    return;
  }

  const message = buildDiscordMessage(result);
  await axios.post(
    `https://discord.com/api/v10/channels/${channelId}/messages`,
    {
      content: message.content.slice(0, 2000),
      allowed_mentions: { parse: [], roles: message.roles },
    },
    {
      timeout: 15_000,
      headers: {
        Authorization: `Bot ${token}`,
        "Content-Type": "application/json",
      },
    }
  );
}

async function executeCycle(): Promise<void> {
  if (running || stopping) return;
  running = true;

  const releaseLock = await acquireGuardianLock(
    guardianConfig.lockFile,
    Math.max(guardianConfig.intervalMs * 6, 60 * 60 * 1000)
  );

  if (!releaseLock) {
    log("Outro processo de limpeza está ativo; ciclo ignorado.");
    running = false;
    return;
  }

  try {
    const state = await readGuardianState(guardianConfig.stateFile);
    const result = await runStorageCycle(guardianConfig);
    const cleanupText = result.cleanup
      ? ` | removidos=${result.cleanup.deletedFiles} | recuperado=${formatBytes(result.cleanup.freedBytes)}`
      : "";

    log(
      `uso=${result.before.usedPercent.toFixed(1)}% -> ${result.after.usedPercent.toFixed(1)}%` +
      ` | nível=${result.levelBefore}/${result.levelAfter}${cleanupText}`
    );

    const now = Date.now();
    let lastNotificationAt = state.lastNotificationAt;
    if (shouldNotify(result, state, now)) {
      try {
        await notifyDiscord(result);
        lastNotificationAt = new Date(now).toISOString();
      } catch (error) {
        log(`Falha ao avisar o Discord: ${String(error)}`);
      }
    }

    if (result.cleanup?.errors.length) {
      log(`A limpeza terminou com ${result.cleanup.errors.length} erro(s) de arquivo.`);
    }

    try {
      await writeGuardianState(guardianConfig.stateFile, {
        lastLevel: result.levelAfter,
        lastNotificationAt,
        lastUsedPercent: result.after.usedPercent,
      });
    } catch (error) {
      log(`Não foi possível persistir o estado do guardião: ${String(error)}`);
    }
  } finally {
    await releaseLock();
    running = false;
  }
}

async function main(): Promise<void> {
  log(
    `iniciado | volume=${guardianConfig.monitorPath} | aviso=${guardianConfig.warningPercent}%` +
    ` | limpeza=${guardianConfig.cleanupPercent}% | crítico=${guardianConfig.criticalPercent}%` +
    ` | meta=${guardianConfig.targetPercent}% | dry-run=${guardianConfig.dryRun}`
  );
  log(`diretórios autorizados: ${guardianConfig.allowedDirectories.join(", ")}`);

  if (runOnce) {
    await executeCycle();
    return;
  }

  let timer: NodeJS.Timeout | null = null;
  let resolveStop: (() => void) | null = null;
  const stopped = new Promise<void>((resolve) => {
    resolveStop = resolve;
  });
  const stop = () => {
    if (stopping) return;
    stopping = true;
    if (timer) clearInterval(timer);
    log("encerrando.");
    resolveStop?.();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);

  await executeCycle();
  if (stopping) return;

  timer = setInterval(() => {
    void executeCycle().catch((error) => log(`Falha no ciclo: ${String(error)}`));
  }, guardianConfig.intervalMs);
  await stopped;
}

main().catch((error) => {
  console.error(`${new Date().toISOString()} [StorageGuardian] Erro fatal:`, error);
  process.exitCode = 1;
});
