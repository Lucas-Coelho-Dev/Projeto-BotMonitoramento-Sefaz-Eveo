# 🚀 Bot PDV SEFAZ — Sistema Inteligente de Monitoramento e Alertabilidade

Sistema corporativo de monitoramento em tempo real da disponibilidade de serviços críticos de emissão fiscal (**SEFAZ NF-e / NFC-e**) e infraestrutura de servidores (**Eveo Cloud**), integrado com notificações dinâmicas via Discord.

---

## 📊 1. Visão Geral Executiva

### O Problema
Instabilidades e quedas na infraestrutura ou nos autorizadores estaduais da SEFAZ impedem a emissão de notas fiscais nas pontas de vendas (PDVs), gerando filas nos suportes, prejuízos financeiros e insatisfação dos clientes.

### A Solução
Um bot autônomo em **TypeScript (Node.js)** que realiza testes contínuos a cada 60 segundos, aplicando inteligência de **consenso ponderado** para eliminar alarmes falsos, e alertando as equipes certas no momento correto.

---

## 🏗️ 2. Arquitetura e Engenharia do Sistema

```mermaid
graph TD
    subgraph S1["Fontes de Dados (Tripla Verificação SEFAZ)"]
        A["Ping Direto HTTPS - Endpoints Estaduais"] -->|Peso 4.0| D["Mecanismo de Consenso"]
        B["Scraping Oficial Fazenda Nacional"] -->|Peso 2.0| D
        C["API Pública Webmania"] -->|Peso 1.0| D
    end

    subgraph S2["Núcleo de Processamento"]
        D --> E["Filtro Anti-Flapping / Debounce 3 Ciclos"]
        E --> F[("Banco SQLite - incident_log")]
    end

    subgraph S3["Notificação Inteligente (Discord)"]
        F --> G{"Horário Silencioso?"}
        G -->|Sim 22h-08h| H["Log em Silêncio / Sem Menção"]
        G -->|Não 08h-22h| I["Disparo com Menção de Cargos"]
        H --> J["Relatório Matinal às 09h"]
    end
```

---

## 🛡️ 3. Diferenciais Técnicos e Estabilidade

### A. Tripla Verificação com Consenso Ponderado
Para evitar falsos positivos por falhas temporárias de rede de terceiros, o status final é determinado por votos ponderados:
1. **Ping Direto HTTPS (Peso 4.0 — Peso Dominante):** Conecta diretamente aos endpoints WSDL dos Web Services estaduais (SP, RS, MG, PR, GO, etc.), verificando a disponibilidade real dos servidores.
2. **Fazenda Nacional (Peso 2.0):** Scraping do portal oficial do governo.
3. **Webmania (Peso 1.0):** API JSON de confirmação cruzada.

> **Regra de Decisão:** O Ping Direto sozinho (4.0) tem autoridade soberana. Se a Fazenda ou Webmania oscilarem mas o Ping Direto confirmar status saudável, o bot permanece em estado **ONLINE** sem alarmes falsos.

### B. Proteção Anti-Flapping (Debounce em 3 Ciclos)
Mudanças de estado (`ONLINE` → `INSTÁVEL` / `OFFLINE`) exigem **3 confirmações consecutivas** (3 minutos mantidos) antes de disparar alerta no canal. Flutuações de 1 ou 2 ciclos de rede são filtradas automaticamente.

---

## ⏰ 4. Ciclo de Relatórios e Modo Silencioso

* **Modo Silencioso (22:00 às 08:00):** O monitoramento e o registro no banco continuam 24h, porém **nenhuma menção sonora (@everyone ou cargos)** é emitida durante a madrugada para não gerar incômodo desnecessário à equipe fora do expediente.
* **Relatório Matinal (09:00):** Exibe um compilado visual de todas as instabilidades registradas durante a madrugada, com horário de início, horário de término e duração exata de cada evento.
* **Relatórios Periódicos (13:00 e 18:00):** Resumo geral de disponibilidade durante o dia.

---

## 💬 5. Comandos do Bot no Discord

| Comando | Descrição |
|---|---|
| `!status` | Exibe o status em tempo real de todas as aplicações e a latência (ping) do bot. |
| `!relatorio` | Emite o relatório de status atual + a lista completa de incidentes das últimas 24 horas. |
| `!dbstatus` | Exibe os dados brutos e técnicos salvos na tabela SQLite (para auditoria e debug). |

---

## 🗄️ 6. Persistência de Dados (SQLite)

O sistema utiliza o banco de dados nativo **SQLite** via `better-sqlite3`, garantindo zero dependência de servidores externos de banco de dados:

* **`monitor_status`**: Armazena o estado atual em tempo real. Garante que se o bot for reiniciado na nuvem, ele recupera o estado anterior sem reemitir alertas antigos.
* **`incident_log`**: Tabela de auditoria histórica de quedas e instabilidades, armazenando timestamps e duração em segundos.

---

## 🚀 7. Implantação e Execução (Oracle Cloud / Linux)

### Pré-requisitos
* Node.js v18 ou superior

### Variáveis de Ambiente (`.env`)
```env
DISCORD_TOKEN=seu_token_discord
CHANNEL_ID=id_do_canal

# Menções de Cargos no Discord (opcional)
ROLE_SUPORTE=
ROLE_RELACIONAMENTO=
ROLE_IMPLANTACAO=
ROLE_MARKETING=
```

### Comandos de Execução
```bash
# Instalação das dependências
npm install

# Compilação do TypeScript para JavaScript
npm run build

# Execução em Produção via PM2
pm2 start dist/bot.js --name "sefaz-discord-bot"
pm2 save
pm2 startup
```

---

## 🛡️ 8. Proteção de Armazenamento

O processo independente `StorageGuardian` verifica o volume principal a cada 5 minutos:

| Uso do volume | Comportamento |
|---:|---|
| Abaixo de 80% | Apenas monitora |
| 80% a 89,9% | Envia um aviso preventivo |
| 90% a 94,9% | Remove logs com mais de 7 dias, em lotes de 100 MB |
| 95% ou mais | Pode remover logs com mais de 24 horas até sair da faixa crítica |

A limpeza sempre ordena os arquivos do mais antigo para o mais novo, mede novamente o
volume depois de cada lote e para ao alcançar a meta de 85%. Somente arquivos de log em
`./logs` e `~/.pm2/logs` participam por padrão. Links simbólicos, bancos, `.env`, certificados,
código e arquivos modificados depois da varredura são preservados. O log mais novo de cada
pasta também nunca é removido, pois ele pode ainda estar aberto por um processo.

O deploy também instala e configura o `pm2-logrotate`, limitando cada log ativo a 50 MB,
mantendo 14 rotações compactadas. Para testar sem excluir arquivos:

```bash
STORAGE_DRY_RUN=true npm run storage:check
```

Os limites, a idade mínima e as pastas autorizadas podem ser ajustados pelas variáveis
`STORAGE_*` documentadas em `.env.example`.
