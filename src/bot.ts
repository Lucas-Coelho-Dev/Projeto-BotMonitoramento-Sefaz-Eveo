/**
 * bot.ts — Ponto de entrada do Bot PDV SEFAZ (TypeScript / discord.js v14)
 *
 * Ciclo de monitoramento:
 *   - Verifica todos os serviços a cada 60s
 *   - Alertas imediatos em caso de mudança de status
 *
 * Cron jobs automáticos (horário Brasília):
 *   - 09:00 — Relatório matinal de quedas noturnas
 *   - 13:00 — Relatório periódico
 *   - 18:00 — Relatório periódico
 *
 * Comandos:
 *   !status    — Status em tempo real
 *   !relatorio — Status + incidentes 24h
 *   !dbstatus  — Dados brutos do banco
 */

import {
  Client,
  GatewayIntentBits,
  TextChannel,
  EmbedBuilder,
  Colors,
  Message,
} from "discord.js";
import cron from "node-cron";
import { config } from "./config";
import { initDb, getIncidentsSince } from "./database";
import { Notifier } from "./notifier";
import { BaseMonitor, nowUtc, nowBrasilia, dbTimeToBrasilia } from "./monitors/BaseMonitor";
import { EveoMonitor } from "./monitors/EveoMonitor";
import { SefazMonitor } from "./monitors/SefazMonitor";
import { commands } from "./commands";
import logger from "./logger";

// ── Validação ─────────────────────────────────────────
if (!config.DISCORD_TOKEN) {
  logger.error("DISCORD_TOKEN não configurado!");
  process.exit(1);
}
if (!config.CHANNEL_ID) {
  logger.error("CHANNEL_ID não configurado!");
  process.exit(1);
}

// ── Cliente Discord ───────────────────────────────────
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

// ── Estado global ────────────────────────────────────
let monitors: BaseMonitor[] = [];
let startupReportSent = false;

/** Retorna os monitores ativos (usado pelos comandos). */
export function getMonitors(): BaseMonitor[] {
  return monitors;
}

/** Retorna o client do Discord (usado pelos comandos). */
export function getClient(): Client {
  return client;
}

// ── Inicialização ─────────────────────────────────────
client.once("ready", async () => {
  logger.info(`Bot conectado como ${client.user?.tag}`);

  initDb();

  const channel = client.channels.cache.get(config.CHANNEL_ID) as TextChannel;
  if (!channel) {
    logger.error("Canal não encontrado!");
    process.exit(1);
  }

  const notifier = new Notifier(channel);

  monitors = [
    new EveoMonitor(notifier),
    new SefazMonitor(notifier, "NFC-e", config.SEFAZ_NFCE_COMPONENTS),
    new SefazMonitor(notifier, "NF-e", config.SEFAZ_NFE_COMPONENTS),
  ];

  // ── Ciclo de monitoramento ────────────────────────
  // - Um monitor com erro não impede os outros (allSettled).
  // - Se um ciclo demorar mais que o intervalo (retries + timeouts podem passar
  //   de 60s), o próximo é pulado em vez de rodar em paralelo, o que
  //   bagunçaria a contagem do anti-flapping.
  let cycleRunning = false;
  const runChecks = async () => {
    if (cycleRunning) {
      logger.warn("Ciclo anterior ainda em andamento — pulando este ciclo.");
      return;
    }
    cycleRunning = true;
    try {
      const results = await Promise.allSettled(monitors.map((m) => m.check()));
      results.forEach((r, i) => {
        if (r.status === "rejected") {
          logger.error(`Falha no ciclo de ${monitors[i].displayName}: ${r.reason}`);
        }
      });

      if (!startupReportSent) {
        startupReportSent = true;
        await sendReport(channel, "🚀 Bot iniciado");
      }
    } catch (err) {
      logger.error(`Erro no ciclo de monitoramento: ${err}`);
    } finally {
      cycleRunning = false;
    }
  };

  // O intervalo é agendado antes do primeiro ciclo: se o primeiro falhar,
  // o monitoramento continua nos ciclos seguintes.
  setInterval(runChecks, config.CHECK_INTERVAL_MS);
  await runChecks();

  // 13:00 Brasília = 16:00 UTC
  cron.schedule("0 16 * * *", () => safely("Relatório 13h", () => sendReport(channel, "📅 Relatório 13h")), { timezone: "UTC" });
  // 18:00 Brasília = 21:00 UTC
  cron.schedule("0 21 * * *", () => safely("Relatório 18h", () => sendReport(channel, "📅 Relatório 18h")), { timezone: "UTC" });
  // 09:00 Brasília = 12:00 UTC — relatório matinal
  cron.schedule("0 12 * * *", () => safely("Relatório matinal", () => sendMorningReport(channel)), { timezone: "UTC" });
});

/** Executa uma tarefa agendada registrando o erro no log em vez de perdê-lo. */
async function safely(name: string, task: () => Promise<void>): Promise<void> {
  try {
    await task();
  } catch (err) {
    logger.error(`Falha em "${name}": ${err}`);
  }
}

// ── Relatório periódico ──────────────────────────────
async function sendReport(channel: TextChannel, trigger: string): Promise<void> {
  const embed = new EmbedBuilder()
    .setTitle(`📋 ${trigger}`)
    .setColor(Colors.Blue)
    .setTimestamp(nowUtc())
    .setFooter({ text: `${nowBrasilia()} (Brasília)` });

  for (const m of monitors) {
    embed.addFields({ name: m.displayName, value: m.statusField() });
  }

  await channel.send({ embeds: [embed] });
}

// ── Relatório matinal de quedas noturnas ─────────────
async function sendMorningReport(channel: TextChannel): Promise<void> {
  // 22:00 de ontem no horário de Brasília, convertido para UTC (formato do banco).
  // Não depende do fuso do servidor (a VM roda em UTC).
  const offsetH = config.TIMEZONE_OFFSET; // -3
  const brNow = new Date(Date.now() + offsetH * 3600_000);
  const since = new Date(Date.UTC(
    brNow.getUTCFullYear(), brNow.getUTCMonth(), brNow.getUTCDate() - 1,
    22 - offsetH, 0, 0
  ));
  const sinceIso = since.toISOString().replace("T", " ").substring(0, 19);

  const incidents = getIncidentsSince(sinceIso);

  const embed = new EmbedBuilder()
    .setTitle("🌅 Relatório Matinal — Quedas Noturnas")
    .setColor(incidents.length > 0 ? Colors.Gold : Colors.Green)
    .setTimestamp(nowUtc())
    .setDescription(
      "Resumo dos incidentes desde **22:00 de ontem** (horário de Brasília)."
    );

  if (incidents.length === 0) {
    embed.addFields({
      name: "Estabilidade",
      value: "✅ **Noite tranquila** — Nenhuma queda detectada.",
    });
  } else {
    for (const inc of incidents.slice(0, 8)) {
      const emoji = inc.status === "offline" ? "🔴" : "⚠️";
      const startStr = dbTimeToBrasilia(inc.started_at);
      const endStr = inc.ended_at ? dbTimeToBrasilia(inc.ended_at) : "Em andamento";

      let durationStr = "N/A";
      if (inc.duration_sec) {
        const min = Math.floor(inc.duration_sec / 60);
        durationStr = min < 60
          ? `${min} min`
          : `${Math.floor(min / 60)}h${min % 60 > 0 ? ` ${min % 60}m` : ""}`;
      }

      embed.addFields({
        name: `${emoji} ${inc.monitor_name} (${inc.status.toUpperCase()})`,
        value: `⏱️ \`${durationStr}\` (${startStr} → ${endStr}) • \`${inc.detail || "—"}\``,
      });
    }

    if (incidents.length > 8) {
      embed.setFooter({ text: `+ ${incidents.length - 8} incidentes não exibidos` });
    }
  }

  await channel.send({ embeds: [embed] });
}

// ── Dispatch de comandos ─────────────────────────────
client.on("messageCreate", async (msg: Message) => {
  if (msg.author.bot) return;
  if (!msg.content.startsWith("!")) return;

  const cmdName = msg.content.slice(1).trim().toLowerCase();
  const channel = msg.channel as TextChannel;

  const command = commands.get(cmdName);
  if (command) {
    try {
      await command.execute(msg, channel);
    } catch (err) {
      logger.error(`Erro no comando !${cmdName}: ${err}`);
      await channel.send(`❌ Erro ao executar \`!${cmdName}\`.`);
    }
  }
});

// ── Erros ─────────────────────────────────────────────
process.on("unhandledRejection", (reason) => logger.error(`unhandledRejection: ${reason}`));
process.on("uncaughtException", (err) => logger.error(`uncaughtException: ${err.stack ?? err}`));

// ── Login ─────────────────────────────────────────────
client.login(config.DISCORD_TOKEN);