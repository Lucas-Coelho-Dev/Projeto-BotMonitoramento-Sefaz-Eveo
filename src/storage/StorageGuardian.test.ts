import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  CandidateFile,
  StorageGuardianConfig,
  collectEligibleFiles,
  deleteCandidateBatch,
  isEligibleLogFile,
  loadStorageGuardianConfig,
  selectOldestBatch,
} from "./StorageGuardian";

function testConfig(directory: string): StorageGuardianConfig {
  const parent = path.dirname(directory);
  return loadStorageGuardianConfig(
    {
      STORAGE_CLEANUP_DIRS: directory,
      STORAGE_MONITOR_PATH: directory,
    },
    parent,
    path.join(parent, "fake-home")
  );
}

test("aceita somente formatos de log e rejeita arquivos sensíveis", () => {
  assert.equal(isEligibleLogFile("bot-2026-08-19.log"), true);
  assert.equal(isEligibleLogFile("app-out.log.1"), true);
  assert.equal(isEligibleLogFile("app-out.log.gz"), true);
  assert.equal(isEligibleLogFile("monitor_status.db"), false);
  assert.equal(isEligibleLogFile(".env"), false);
  assert.equal(isEligibleLogFile("certificado.pfx"), false);
  assert.equal(isEligibleLogFile("certificado.log.pfx.gz"), false);
  assert.equal(isEligibleLogFile("bot.js"), false);
});

test("seleciona o lote do arquivo mais antigo para o mais novo", () => {
  const root = path.resolve("logs");
  const candidates: CandidateFile[] = [
    { filePath: path.join(root, "novo.log"), allowedRoot: root, size: 60, mtimeMs: 300 },
    { filePath: path.join(root, "antigo.log"), allowedRoot: root, size: 60, mtimeMs: 100 },
    { filePath: path.join(root, "meio.log"), allowedRoot: root, size: 60, mtimeMs: 200 },
  ];

  const selected = selectOldestBatch(candidates, 120);
  assert.deepEqual(selected.map((item) => path.basename(item.filePath)), ["antigo.log", "meio.log"]);
});

test("rejeita uma raiz ampla como diretório autorizado", () => {
  const cwd = path.resolve("workspace");
  assert.throws(
    () => loadStorageGuardianConfig(
      { STORAGE_CLEANUP_DIRS: path.parse(cwd).root },
      cwd,
      path.join(cwd, "home")
    ),
    /amplo demais/
  );
});

test("a varredura respeita idade, extensão e subdiretórios autorizados", async (t) => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "storage-guardian-test-"));
  t.after(() => fs.rm(temporary, { recursive: true, force: true }));

  const nested = path.join(temporary, "nested");
  await fs.mkdir(nested);
  const oldLog = path.join(temporary, "old.log");
  const nestedLog = path.join(nested, "nested.log.gz");
  const olderNestedLog = path.join(nested, "older-nested.log.gz");
  const recentLog = path.join(temporary, "recent.log");
  const database = path.join(temporary, "monitor.db");
  await Promise.all([
    fs.writeFile(oldLog, "old"),
    fs.writeFile(nestedLog, "nested"),
    fs.writeFile(olderNestedLog, "older nested"),
    fs.writeFile(recentLog, "recent"),
    fs.writeFile(database, "database"),
  ]);

  const now = Date.now();
  const tenDaysAgo = new Date(now - 10 * 24 * 60 * 60 * 1000);
  await fs.utimes(oldLog, tenDaysAgo, tenDaysAgo);
  await fs.utimes(nestedLog, tenDaysAgo, tenDaysAgo);
  const elevenDaysAgo = new Date(now - 11 * 24 * 60 * 60 * 1000);
  await fs.utimes(olderNestedLog, elevenDaysAgo, elevenDaysAgo);

  const scan = await collectEligibleFiles(testConfig(temporary), 7 * 24 * 60 * 60 * 1000, now);
  assert.deepEqual(
    scan.files.map((item) => path.basename(item.filePath)).sort(),
    ["old.log", "older-nested.log.gz"]
  );
});

test("não remove arquivo que foi alterado depois da varredura", async (t) => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "storage-guardian-test-"));
  t.after(() => fs.rm(temporary, { recursive: true, force: true }));

  const logFile = path.join(temporary, "old.log");
  const activeLog = path.join(temporary, "active.log");
  await fs.writeFile(logFile, "old");
  await fs.writeFile(activeLog, "active");
  const oldDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
  await fs.utimes(logFile, oldDate, oldDate);

  const scan = await collectEligibleFiles(testConfig(temporary), 7 * 24 * 60 * 60 * 1000);
  assert.equal(scan.files.length, 1);

  await fs.appendFile(logFile, "changed");
  const result = await deleteCandidateBatch(scan.files);
  assert.equal(result.deletedFiles, 0);
  assert.equal(result.skippedFiles, 1);
  assert.equal(await fs.readFile(logFile, "utf8"), "oldchanged");
});

test("modo de simulação informa seleção sem remover o arquivo", async (t) => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "storage-guardian-test-"));
  t.after(() => fs.rm(temporary, { recursive: true, force: true }));

  const logFile = path.join(temporary, "old.log");
  await fs.writeFile(logFile, "old");
  const stat = await fs.stat(logFile);
  const root = await fs.realpath(temporary);
  const candidate: CandidateFile = {
    filePath: await fs.realpath(logFile),
    allowedRoot: root,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
  };

  const result = await deleteCandidateBatch([candidate], true);
  assert.equal(result.deletedFiles, 1);
  assert.equal(await fs.readFile(logFile, "utf8"), "old");
});

test("remove apenas o lote mais antigo selecionado", async (t) => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "storage-guardian-test-"));
  t.after(() => fs.rm(temporary, { recursive: true, force: true }));

  const names = ["oldest.log", "middle.log", "newer.log", "active.log"];
  const now = Date.now();
  for (const [index, name] of names.entries()) {
    const file = path.join(temporary, name);
    await fs.writeFile(file, "x".repeat(10));
    const date = new Date(now - (10 - index) * 24 * 60 * 60 * 1000);
    await fs.utimes(file, date, date);
  }

  const scan = await collectEligibleFiles(
    testConfig(temporary),
    7 * 24 * 60 * 60 * 1000,
    now
  );
  const selected = selectOldestBatch(scan.files, 20);
  const result = await deleteCandidateBatch(selected);

  assert.equal(result.deletedFiles, 2);
  assert.equal(await fs.stat(path.join(temporary, "newer.log")).then(() => true), true);
  assert.equal(await fs.stat(path.join(temporary, "active.log")).then(() => true), true);
  await assert.rejects(fs.stat(path.join(temporary, "oldest.log")), { code: "ENOENT" });
  await assert.rejects(fs.stat(path.join(temporary, "middle.log")), { code: "ENOENT" });
});
